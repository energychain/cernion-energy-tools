"""
title: CET Chat Delivery
version: 1.0.0
requirements: httpx
CET delivers messages into a person's own chat without waiting for their next turn (Mitdenken E1),
for example the addendum of its background reflection. Enable globally; the filter changes no
request. A background loop claims pending messages from CET with each organisation's gateway
token, checks that the chat belongs to the named person, appends an assistant message, marks
the chat unread, asks the person's browser to reload it and acknowledges the outcome.
Tested against Open WebUI 0.12.5.
"""
import asyncio
import logging
import re
import time
import uuid
from urllib.parse import urlsplit

import httpx
from pydantic import BaseModel, Field

log = logging.getLogger("cet_chat_delivery")

DELIVERY_ID = re.compile(r"dlv_[a-f0-9]{32}")
NAMESPACE = uuid.UUID("6f1c3e2a-5b7d-4c1e-9a0f-2d8e4b6c1a37")
MAX_TEXT = 4000
STATE_FILTER = "cet_chat_delivery_filter"
STATE_TASK = "cet_chat_delivery_task"


def message_id_for(delivery_id):
    # Stable per delivery: a repeated claim after a lost acknowledgement finds its own message.
    return str(uuid.uuid5(NAMESPACE, delivery_id))


def latest_answer_id(history):
    messages = history.get("messages") or {}
    done = [m for m in messages.values() if isinstance(m, dict) and m.get("role") == "assistant" and m.get("done") is not False]
    if done:
        return max(done, key=lambda m: m.get("timestamp", 0)).get("id")
    return history.get("currentId")


def reason(error):
    return str(error) if isinstance(error, PermissionError) else type(error).__name__


async def owns(chat, item):
    """The chat belongs to exactly the person CET named (Open WebUI user id, else e-mail)."""
    from open_webui.models.users import Users

    user_id = item.get("externalUserId")
    email = item.get("externalUserEmail")
    if user_id:
        return chat.user_id == user_id
    if not email:
        return False
    user = await Users.get_user_by_id(chat.user_id)
    return bool(user and str(getattr(user, "email", "")).lower() == str(email).lower())


async def notify(chat_id, owner_id, message_id):
    """Marks the chat unread and asks the owner's open browser sessions to reload it."""
    from open_webui.models.chats import Chats

    mark_unread = getattr(Chats, "mark_chat_unread_by_id", None)
    try:
        if mark_unread is not None:
            await mark_unread(chat_id, owner_id)
        from open_webui.socket.main import sio

        await sio.emit(
            "events",
            {"chat_id": chat_id, "message_id": message_id, "data": {"type": "chat:reload"}},
            room=f"user:{owner_id}",
        )
    except Exception as error:
        log.warning("CET chat delivery notification failed: %s", type(error).__name__)


def fields(item):
    """deliveryId (None: malformed, no acknowledgement), chat id and text (None: unusable)."""
    if not isinstance(item, dict):
        return None, None, None
    delivery_id = item.get("deliveryId")
    if not (isinstance(delivery_id, str) and DELIVERY_ID.fullmatch(delivery_id)):
        return None, None, None
    chat_id = item.get("conversationId")
    text = item.get("text")
    chat_ok = isinstance(chat_id, str) and 0 < len(chat_id) <= 256
    text_ok = isinstance(text, str) and 0 < len(text) <= MAX_TEXT
    return delivery_id, chat_id if chat_ok else None, text if text_ok else None


def answer_message(chat, history, message_id, text):
    """An assistant message after the latest answer, under the model of that answer."""
    parent_id = latest_answer_id(history)
    parent = (history.get("messages") or {}).get(parent_id) or {}
    models = (chat.chat or {}).get("models") or []
    return {
        "id": message_id,
        "parentId": parent_id,
        "childrenIds": [],
        "role": "assistant",
        "content": text,
        "model": parent.get("model") or (models[0] if models else ""),
        "done": True,
        "timestamp": int(time.time()),
    }


class Filter:
    class Valves(BaseModel):
        ENABLED: bool = Field(default=True)
        CET_URL: str = Field(default="http://cet:3000")
        GATEWAY_TOKENS: str = Field(default="", description="Comma-separated Open WebUI gateway tokens, one per organisation")
        POLL_SECONDS: int = Field(default=15, gt=0)
        TIMEOUT_SECONDS: int = Field(default=20, gt=0)
        priority: int = Field(default=0)

    def __init__(self):
        self.valves = self.Valves()
        self._bootstrap()

    # ---- filter hooks: unchanged pass-through, they only make sure the loop runs ----
    def inlet(self, body, __request__=None):
        self.ensure_loop(getattr(__request__, "app", None))
        return body

    def outlet(self, body, __request__=None):
        return self.inlet(body, __request__)

    def _bootstrap(self):
        # Functions load lazily inside the running app; start right away where possible.
        try:
            asyncio.get_running_loop()
            from open_webui.main import app
        except Exception:
            return
        self.ensure_loop(app)

    def ensure_loop(self, app):
        if app is None:
            return
        # Hot reload keeps one loop but hands it the newest valves.
        setattr(app.state, STATE_FILTER, self)
        task = getattr(app.state, STATE_TASK, None)
        if task is not None and not task.done():
            return
        try:
            setattr(app.state, STATE_TASK, asyncio.get_running_loop().create_task(Filter.run(app)))
        except RuntimeError:
            pass

    @staticmethod
    async def run(app):
        while True:
            active = getattr(app.state, STATE_FILTER, None)
            pause = 15
            try:
                if active is not None:
                    pause = active.valves.POLL_SECONDS
                    if active.valves.ENABLED:
                        await active.poll(app)
            except asyncio.CancelledError:
                raise
            except Exception as error:
                # Never log tokens, texts or response bodies.
                log.warning("CET chat delivery round failed: %s", type(error).__name__)
            await asyncio.sleep(pause)

    def tokens(self):
        return [token.strip() for token in (self.valves.GATEWAY_TOKENS or "").split(",") if token.strip()]

    def target(self):
        target = self.valves.CET_URL.rstrip("/")
        if urlsplit(target).scheme not in ("http", "https"):
            raise ValueError("invalid CET_URL")
        return target

    async def cet(self, client, method, path, token, payload=None):
        response = await client.request(
            method,
            self.target() + path,
            headers={"Authorization": "Bearer " + token},
            json=payload,
        )
        if response.status_code >= 400:
            raise PermissionError(f"CET answered {response.status_code}")
        return response.json()

    async def poll(self, app):
        async with httpx.AsyncClient(timeout=self.valves.TIMEOUT_SECONDS, follow_redirects=False) as client:
            for token in self.tokens():
                try:
                    claim = await self.cet(client, "GET", "/api/workbench/deliveries", token)
                except (httpx.RequestError, PermissionError, ValueError) as error:
                    log.warning("CET chat delivery claim failed: %s", reason(error))
                    continue
                for item in (claim or {}).get("items") or []:
                    await self.handle(app, client, token, item)

    async def handle(self, app, client, token, item):
        try:
            outcome = await self.deliver(app, item)
        except Exception as error:
            log.warning("CET chat delivery write failed: %s", type(error).__name__)
            outcome = {"outcome": "retry"}
        if outcome is None:
            return
        try:
            await self.cet(client, "POST", f"/api/workbench/deliveries/{item['deliveryId']}/ack", token, outcome)
        except (httpx.RequestError, PermissionError) as error:
            # The lease expires and the stable message id prevents a second copy.
            log.warning("CET chat delivery ack failed: %s", reason(error))

    async def deliver(self, app, item):
        """Writes one message; returns the acknowledgement or None for a malformed item."""
        from open_webui.models.chats import Chats

        delivery_id, chat_id, text = fields(item)
        if delivery_id is None:
            return None
        if chat_id is None or text is None:
            return {"outcome": "rejected", "reason": "chat_not_found"}

        chat = await Chats.get_chat_by_id(chat_id)
        if chat is None:
            return {"outcome": "rejected", "reason": "chat_not_found"}
        if not await owns(chat, item):
            return {"outcome": "rejected", "reason": "not_owner"}

        message_id = message_id_for(delivery_id)
        history = (chat.chat or {}).get("history") or {}
        if message_id in (history.get("messages") or {}):
            return {"outcome": "delivered", "messageId": message_id}
        if await self.busy(app, chat_id):
            return {"outcome": "retry"}

        message = answer_message(chat, history, message_id, text)
        saved = await Chats.upsert_message_to_chat_by_id_and_message_id(chat_id, message_id, message)
        if saved is None:
            return {"outcome": "retry"}
        await notify(chat_id, chat.user_id, message_id)
        return {"outcome": "delivered", "messageId": message_id}

    async def busy(self, app, chat_id):
        # A running answer in this chat goes first; the message follows in a later round.
        try:
            from open_webui.tasks import has_active_tasks

            return bool(await has_active_tasks(getattr(app.state, "redis", None), chat_id))
        except Exception:
            return False
