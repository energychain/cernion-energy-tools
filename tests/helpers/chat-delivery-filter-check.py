"""Synthetic Open WebUI contract check of the CET chat delivery filter; no network, no OWUI."""
import __future__
import asyncio
import importlib.util
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace

root = Path(__file__).resolve().parents[2]
pydantic = ModuleType("pydantic")


class BaseModel:
    pass


pydantic.BaseModel = BaseModel
pydantic.Field = lambda default=None, **kwargs: default
sys.modules["pydantic"] = pydantic
httpx = ModuleType("httpx")
httpx.RequestError = type("RequestError", (Exception,), {})
sys.modules["httpx"] = httpx


def module(name, **attrs):
    value = ModuleType(name)
    value.__dict__.update(attrs)
    sys.modules[name] = value
    return value


OWNER = "owui-alice"
DELIVERY = "dlv_" + "a" * 32


def chat(user_id=OWNER):
    return SimpleNamespace(
        id="chat-1",
        user_id=user_id,
        chat={
            "models": ["cernion.synthetic.cernion-governance-assistant"],
            "history": {
                "currentId": "a1",
                "messages": {
                    "u1": {"id": "u1", "role": "user", "content": "Frage", "timestamp": 1},
                    "a1": {"id": "a1", "role": "assistant", "content": "Antwort", "done": True, "timestamp": 2, "model": "m-cet"},
                },
            },
        },
    )


class Chats:
    store = {}
    written = []
    unread = []

    @classmethod
    async def get_chat_by_id(cls, chat_id):
        return cls.store.get(chat_id)

    @classmethod
    async def upsert_message_to_chat_by_id_and_message_id(cls, chat_id, message_id, message):
        cls.written.append((chat_id, message_id, message))
        cls.store[chat_id].chat["history"]["messages"][message_id] = message
        return cls.store[chat_id]

    @classmethod
    async def mark_chat_unread_by_id(cls, chat_id, user_id):
        cls.unread.append((chat_id, user_id))


class Users:
    @staticmethod
    async def get_user_by_id(user_id):
        return SimpleNamespace(id=user_id, email="alice@example.invalid" if user_id == OWNER else "bob@example.invalid")


emitted = []


class Sio:
    @staticmethod
    async def emit(event, data, room=None):
        emitted.append((event, data, room))


active = {"chat-busy"}


async def has_active_tasks(redis, chat_id):
    return chat_id in active


module("open_webui.models.chats", Chats=Chats)
module("open_webui.models.users", Users=Users)
module("open_webui.socket.main", sio=Sio)
module("open_webui.tasks", has_active_tasks=has_active_tasks)


async def check():
    spec = importlib.util.spec_from_file_location("cet_delivery", root / "integrations/open-webui/cet_chat_delivery.py")
    source = importlib.util.module_from_spec(spec)
    # Open WebUI's plugin loader exec() inherits postponed annotations.
    exec(compile(spec.loader.get_source("cet_delivery"), spec.origin, "exec", flags=__future__.annotations.compiler_flag), source.__dict__)
    delivery = source.Filter()
    app = SimpleNamespace(state=SimpleNamespace(redis=None))
    item = {"deliveryId": DELIVERY, "conversationId": "chat-1", "externalUserId": OWNER, "text": "Ergänzung zu meiner letzten Antwort: synthetisch."}

    # The owner's chat gets one assistant message after the latest answer, marked unread.
    Chats.store = {"chat-1": chat(), "chat-2": chat("owui-bob"), "chat-busy": chat()}
    outcome = await delivery.deliver(app, item)
    message_id = source.message_id_for(DELIVERY)
    assert outcome == {"outcome": "delivered", "messageId": message_id}, outcome
    (chat_id, written_id, message), = Chats.written
    assert (chat_id, written_id) == ("chat-1", message_id)
    assert message["role"] == "assistant" and message["parentId"] == "a1" and message["model"] == "m-cet"
    assert message["content"] == item["text"] and message["done"] is True
    assert Chats.unread == [("chat-1", OWNER)]
    assert emitted == [("events", {"chat_id": "chat-1", "message_id": message_id, "data": {"type": "chat:reload"}}, f"user:{OWNER}")]

    # A repeated claim (lost acknowledgement) writes no second copy.
    assert await delivery.deliver(app, item) == {"outcome": "delivered", "messageId": message_id}
    assert len(Chats.written) == 1

    # Another person's chat, an unknown chat and a mismatching e-mail are refused.
    assert await delivery.deliver(app, {**item, "conversationId": "chat-2"}) == {"outcome": "rejected", "reason": "not_owner"}
    assert await delivery.deliver(app, {**item, "conversationId": "missing"}) == {"outcome": "rejected", "reason": "chat_not_found"}
    by_mail = {**item, "conversationId": "chat-2", "externalUserId": None, "externalUserEmail": "ALICE@example.invalid"}
    assert await delivery.deliver(app, by_mail) == {"outcome": "rejected", "reason": "not_owner"}
    assert await delivery.deliver(app, {**item, "externalUserId": None}) == {"outcome": "rejected", "reason": "not_owner"}
    assert len(Chats.written) == 1

    # A running answer goes first; a malformed id is ignored without acknowledgement.
    assert await delivery.deliver(app, {**item, "deliveryId": "dlv_" + "b" * 32, "conversationId": "chat-busy"}) == {"outcome": "retry"}
    assert await delivery.deliver(app, {**item, "deliveryId": "../events"}) is None
    assert len(Chats.written) == 1

    # One poll round: claim per gateway token, acknowledge each outcome; tokens never in logs.
    requests = []

    async def cet(client, method, path, token, payload=None):
        requests.append((method, path, token, payload))
        if method == "GET":
            return {"items": [{**item, "deliveryId": "dlv_" + "c" * 32}]} if token == "ck_org_a" else {"items": []}
        return {}

    class Client:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

    httpx.AsyncClient = lambda **kwargs: Client()
    delivery.cet = cet
    delivery.valves.GATEWAY_TOKENS = "ck_org_a, ck_org_b"
    await delivery.poll(app)
    assert [(method, path, token) for method, path, token, _ in requests] == [
        ("GET", "/api/workbench/deliveries", "ck_org_a"),
        ("POST", "/api/workbench/deliveries/dlv_" + "c" * 32 + "/ack", "ck_org_a"),
        ("GET", "/api/workbench/deliveries", "ck_org_b"),
    ]
    assert requests[1][3]["outcome"] == "delivered"

    # The filter hooks pass the body through unchanged.
    body = {"messages": [{"role": "user", "content": "x"}]}
    assert delivery.inlet(body) is body and delivery.outlet(body) is body


asyncio.run(check())
