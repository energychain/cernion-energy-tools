# CET Companion API

The CET Companion is a supervised assistant next to an application window the user shares in the
browser. The companion client (separate repository) opens the RDP session (desktop or RemoteApp),
shows it to the user and talks to CET through this API. CET adds no connector per application:
whatever the window shows is read from screenshots.

## Safety model

- The user watches the session and can act at any time. User input always wins.
- CET only proposes. The client executes a step after the user confirms it in the chat
  ("Übernehmen"). Exploring menus works the same way, one confirmed click at a time.
- Steps that type, press Enter or Delete, or that the model does not rate as read-only carry
  `caution: true`. The rating is a hint only; confirmation is required for every step.
- CET never asks for passwords and never stores typed text or screenshots.

## Endpoints

All endpoints need an authenticated caller and `COMPANION_ENABLED=true`; data is tenant-scoped.

| Endpoint                                                                | Purpose                                                                                                                                                                    |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/companion/screen/analyze`                                    | `task`: `describe`, `locate` (`target`), `describe_point` (`point`), `next_step` (`goal`, `history`). Body carries `image` (base64), `mimeType`, `screen` {width, height}. |
| `POST /api/companion/routines`                                          | Save a demonstrated routine: steps with `action` and a `target` description. Typed values as `text` or `variable`.                                                         |
| `GET /api/companion/routines`, `GET/DELETE /api/companion/routines/:id` | List, read, delete routines of the tenant.                                                                                                                                 |
| `POST /api/companion/sessions/:sessionId/steps`                         | Journal entry: `proposed`, `confirmed`, `rejected`, `executed`, `user_took_over`, `failed`, `note`.                                                                        |
| `GET /api/companion/sessions/:sessionId/steps`                          | Journal of one session.                                                                                                                                                    |

Points are screen pixels of the submitted image, origin top left. `next_step` returns at most one
action: `click`, `double_click`, `right_click`, `type`, `key` (allowlisted keys and Ctrl/Alt/Shift
chords), `scroll`, `wait` or `none`.

## Vision provider

Screenshots go through `src/llm-client.js` (`describeImage`): quota, tracing and retries apply.
`LLM_VISION_PROVIDER=openai-compat` with `LLM_VISION_BASE_URL`, `LLM_VISION_API_KEY` and
`LLM_VISION_MODEL` routes all image reading to an OpenAI-compatible vision model, for example an
EU-hosted one, while text stays with `LLM_PROVIDER`. `COMPANION_VISION_COORDINATES` states whether
that model answers in pixels (`pixel`, e.g. Qwen2.5-VL) or 0–1000 (`norm1000`, e.g. Qwen3-VL).
`LLM_VISION_TIMEOUT_MS` raises the HTTP timeout for image reading only; a full `describe` of a busy
screen can take 30–60 s, while `locate` usually answers in about 2 s.
