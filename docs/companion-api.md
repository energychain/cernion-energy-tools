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

| Endpoint                                                                                | Purpose                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/companion/screen/analyze`                                                    | `task`: `describe`, `locate` (`target`, optional `near`, `purpose: type`), `describe_point` (`point`), `next_step` (`goal`, `history`), `instruct` (`instruction`, `history`, `blockOpen`; kinds incl. `block_start`, `block_end`, `block_next`), `verify` (`expectation`), `capture_state` (`knownStates`). Body carries `image` (base64), `mimeType`, `screen` {width, height}. |
| `POST /api/companion/blocks`                                                            | Save a building block (Baustein) of one connection (`connectionKey`): `name`, `description`, `start` and `end` state, `steps` with `action`, `target` description and optional recorded `hint`. Typed values as `text` or `variable`. A state is referenced by `id` or given new as `name`, `features`, `description`.                                                            |
| `GET /api/companion/blocks?connectionKey=…`, `GET/DELETE /api/companion/blocks/:id`     | List, read, delete blocks of the tenant.                                                                                                                                                                                                                                                                                                                                          |
| `POST /api/companion/blocks/compare`                                                    | Compare two recordings of a block (`baseId`, `candidateId`): start/end state same or not, and per step `stable`, `unsharp` (with reasons `description`, `position`, `typed`, `key`, `direction`), `missing` or `added`.                                                                                                                                                           |
| `POST /api/companion/blocks/:id/activate`                                               | Make this version the active one; the other versions of the name stay inactive.                                                                                                                                                                                                                                                                                                   |
| `GET /api/companion/states?connectionKey=…`, `DELETE /api/companion/states/:id`         | States of one connection. A state still used by a block cannot be deleted (409 `STATE_IN_USE`).                                                                                                                                                                                                                                                                                   |
| `POST /api/companion/blocks/:id/return-path`                                            | Mark (`enabled: true`) or unmark a block as return path (Rückweg) that works from any screen; applies to all versions of the name.                                                                                                                                                                                                                                                |
| `POST /api/companion/states/:id/merge`                                                  | Merge a duplicate state into `into` (same connection): blocks that start or end in it use `into`, the duplicate is deleted.                                                                                                                                                                                                                                                       |
| `POST /api/companion/states/:id/variants`                                               | Remember a further way the state looks (`features`), confirmed by the user; at most 3, newest kept. `capture_state` then recognises the state by them too.                                                                                                                                                                                                                        |
| `POST /api/companion/states/:id/variants/forget`                                        | Forget one variant (`features`) or, without body, all of them.                                                                                                                                                                                                                                                                                                                    |
| `POST /api/companion/flows`                                                             | Save a flow (Ablauf) of one connection: `name`, `description`, `blocks` (block names in order). Same name replaces the flow; the answer lists `gaps`, `inputs` and `automatable`.                                                                                                                                                                                                 |
| `GET /api/companion/flows?connectionKey=…`, `GET/DELETE /api/companion/flows/:id`       | List, read (with the steps of the active block versions), delete flows; deleting removes the run log too.                                                                                                                                                                                                                                                                         |
| `POST /api/companion/flows/:id/runs`                                                    | Start a run, `mode` `manual` or `auto`. `auto` needs an approval for the current block versions (409 `FLOW_NOT_APPROVED`) and returns the recorded `pauses`.                                                                                                                                                                                                                      |
| `POST /api/companion/flows/:id/runs/:runId/finish`, `GET /api/companion/flows/:id/runs` | Finish a run with `status`, per-block `results` and, for manual runs, `pauses` per step and `allConfirmed`; run log newest first, without input values.                                                                                                                                                                                                                           |
| `POST /api/companion/sessions/:sessionId/steps`                                         | Journal entry: `proposed`, `confirmed`, `rejected`, `executed`, `user_took_over`, `failed`, `note`.                                                                                                                                                                                                                                                                               |
| `GET /api/companion/sessions/:sessionId/steps`                                          | Journal of one session.                                                                                                                                                                                                                                                                                                                                                           |
| `GET /api/companion/jobs/next?connectionKey=…`                                          | Claim the oldest job a case queued for this connection (leased for 30 minutes); `{ job: null }` when none waits. The job carries the flow and the input `values` the case named.                                                                                                                                                                                                  |
| `POST /api/companion/jobs/:jobId/files`                                                 | Hand a file of the job (`name`, `contentBase64`) into its case: stored like a file-channel original and attached as a readable case document; a refused file is answered with `accepted: false` and `reason`.                                                                                                                                                                     |
| `POST /api/companion/jobs/:jobId/finish`                                                | Finish a job, `status` `done` or `failed` (`note` without values). The values are dropped and the case chat gets the outcome.                                                                                                                                                                                                                                                     |

`instruct` classifies a chat message as `instruction`, `goal` or `question`. For an instruction it returns
exactly the named `steps` as target descriptions without points; the companion locates each target right
before proposing it. If one step is unusable, `rejected` lists it and no step is returned. `verify`
answers `matches` and `observed`, e.g. after typing into a field. A `scroll` step may carry `until` (the
element to scroll to); `locate` with `purpose: scroll` returns a point inside the scrollable content,
`describe_point` with `purpose: scroll` describes the scrolled area instead of the entry under it. A `type` step with `replace: true`
(the default) replaces the field's content.

### Building blocks and states

A building block (Baustein) is a recorded sequence of steps between two states of one connection
(`connectionKey`, e.g. host and RemoteApp). The user marks start and end, with the button or in the
chat (`instruct` returns `block_start` or `block_end`, optionally with `title` and `note`). At both
marks the companion calls `capture_state`: the model describes the view (application, page or mask,
active tab, open dialogs) with up to eight permanent features. Values, list contents and status or
message texts are not part of a state. If the view matches one of the `knownStates`, `matchId`
names it, so the same state is reused. A new state with the name of an existing one in the same
connection is reused as well; names are compared without case, quote marks and punctuation.

Blocks fit together through their states: the end state of one block is the start state of the
next. `block_next` (or the companion's "Nächster Baustein" button) ends the recorded block and
begins the next one at the same moment, so one captured state links both. Before running a block the companion checks the start state with `capture_state` and asks
the user if it does not match. After the last step it checks the end state. Every step is still
located on the current screen and confirmed by the user. Neither states nor blocks store
screenshots or typed values; a typed value is literal text the user entered while recording or a
variable that is asked for at replay.

A state can look different from one time to the next (a main page with or without its task
list, a page right after a reload). When a state is not recognised but the user confirms it, the
companion looks once more (the page may only have finished loading) and otherwise keeps the
features seen now as a variant of the state (`POST /api/companion/states/:id/variants`, at most
three, features only). `knownStates` entries carry them as `variants`; the model treats a view
that fits one of them as that state. Merging a duplicate state keeps its features as a variant of
the target. A variant remembered by mistake is forgotten with `…/variants/forget`.

Points are screen pixels of the submitted image, origin top left. `next_step` returns at most one
action: `click`, `double_click`, `right_click`, `type`, `key` (allowlisted keys and Ctrl/Alt/Shift
chords), `scroll`, `wait` or `none`.

### Flows (Abläufe)

A flow names blocks of one connection in a fixed order; every run uses the active version of each
block. When it is saved, the answer lists gaps (a block ends in another state than the next one
starts in) and the inputs, i.e. the variables of all blocks. The companion asks for every input
once at the start of a run; the values stay in the browser for that run and are never sent to the
flow endpoints or stored. (A job from a case carries its values; see "Jobs from a case".)

A flow must run once by hand: every step is confirmed with "Übernehmen". The companion measures,
per step, how long the proposal was shown before the user confirmed it, including a long look
before the first step of the next block. If that run completes, every block reaches its end state
and no step was taken over, the flow is approved for exactly these block versions and the pauses
are kept (at most 10 minutes each). An automatic run then confirms each step after its pause. Any
deviation (target not found or ambiguous, state not recognised, the user stepping in) hands the
rest of the run back to manual confirmation. A new active version of a block, or another block
order, needs a manual run again.

### Jobs from a case

A case conversation may start an approved flow on its own (`src/workbench-companion-turn.js`):
when the person's request needs what a flow fetches (e.g. the documents of a market location),
CET queues a job without asking and says so in its answer. Only flows that already run
automatically are offered; the model chooses by meaning, and every input value must be a
reference of the case (deterministic check). The same flow with the same values is not queued
twice for a case within an hour. The job belongs to the person of the case conversation: only a companion
whose CET token is issued for that same person (`userId` = the CET person the Open WebUI user is
mapped to) gets it. Asking for work marks that person's companion as connected to the system; when
it did not ask within the last two minutes, the answer says the flow waits for the companion. The
connected companion of that system claims the job while it is visible and idle, runs the flow automatically with these values, hands the files the run
saved to the intake drive over into the case and finishes the job. The case chat (Open WebUI)
then gets a message naming the flow and the files; a job nobody claims within a day expires and
the chat hears that too. Here the input values are sent by CET, from the case; they stay on the
job only until it is finished and never reach the run log. `COMPANION_CASE_JOBS=off` switches
the case side off.

### Origin and skipped blocks

Many flows begin with the same blocks (start the browser, open the application, reach the main
page). A flow may name a `finish` return path that runs after its last block and restores such an
origin, e.g. the main page; the view reports it as `finish` with its `end` state. At the start of a
run of such a flow, the companion looks once whether the screen already shows the origin; then it
begins with the first later block that starts there and skips the blocks before it (result
`skipped`). Only the declared origin counts: states hold no data, so a look-alike screen elsewhere
must not skip work. A manual run with blocks skipped at the start still approves the flow; the
skipped blocks keep the pauses of the previous approval of the same block versions (otherwise 0,
i.e. confirmed by hand when they are needed later).

### Return paths (Rückwege)

A block marked `fromAnywhere` is a return path, e.g. back to the main page by reloading the
application. Its steps must not depend on the screen it starts from. The companion does not check
its start state; it first checks whether the end state is already on screen and skips it then.
Otherwise it runs the steps and checks the end state, repeating the steps up to three rounds (for
applications that close one mask at a time). A second round hands the rest of an automatic run
back to manual confirmation.

In a flow, a gap is bridged where a return path ends in the next block's start state: `gaps`
names the `bridge`, and `blocks` contains the return path at that position with `bridge: true`,
so it is timed and approved like the other blocks. A flow may name a preparation (`prepare`, a return path): it runs before the first block and
brings any screen to that block's start state, e.g. the desktop. The view reports `prepare`
(`returnPath`, `leadsToStart`) and lists the preparation first in `blocks` with `prepare: true`.
A step whose recorded pause is 0 (it did not come up in the manual run, e.g. because the
preparation was not needed then) is not confirmed automatically later.

When a run gets stuck (a state not recognised,
a target not found, the user stops at a prompt), the companion offers a return path to the start
state of the latest block at or before the stuck one and runs the flow from there again (at most
twice per run, always confirmed by hand; such a run does not approve the flow).

### Application knowledge (Anwendungswissen)

The person can tell the companion what they know about an application, e.g. in the retrospective
after exploring: `POST /api/companion/knowledge` with `connectionKey`, `text` (at most 300
characters) and `scope` (`kind` `app`, `path` with a menu `path`, `view` with a `view` title, or
`field` with `view` and `field`). A hint may carry a `rule` the companion applies itself:
`search_field` (`view`, `field`, `idKinds`: this field takes these kinds of identifier),
`no_search` (`view`, `idKinds`: do not search this view by them) or `siblings` (`labels` on one
menu level). `GET /api/companion/knowledge?connectionKey=…` lists the hints newest first,
`DELETE /api/companion/knowledge/:id` deletes one.

Hints describe the application and never relax a safety rule (colours, deny list, dialogs). They
carry no values: a hint with six digits in a row is refused (422 `KNOWLEDGE_HAS_VALUE`). The same
text for the same scope is stored once. The companion sends the hints that fit the current screen
as `notes` (at most eight) with `screen/analyze`; the prompt states them after the task, and what
the screenshot shows wins. For the retrospective,
`GET /api/companion-memory/observations/:id/image` returns one recorded screenshot, only to the
person whose companion recorded it.

## Vision provider

Screenshots go through `src/llm-client.js` (`describeImage`): quota, tracing and retries apply.
`LLM_VISION_PROVIDER=openai-compat` with `LLM_VISION_BASE_URL`, `LLM_VISION_API_KEY` and
`LLM_VISION_MODEL` routes all image reading to an OpenAI-compatible vision model, for example an
EU-hosted one, while text stays with `LLM_PROVIDER`. `COMPANION_VISION_COORDINATES` states whether
that model answers in pixels (`pixel`, e.g. Qwen2.5-VL) or 0–1000 (`norm1000`, e.g. Qwen3-VL).
`LLM_VISION_TIMEOUT_MS` raises the HTTP timeout for image reading only; a full `describe` of a busy
screen can take 30–60 s, while `locate` usually answers in about 2 s.

### Versions instead of editing

Blocks are not edited. A block is changed by recording it again, normally along the chain from a
fixed start such as the desktop. Saving under a name that already exists in the connection adds a
new version; the active version stays active and the response names it as `previousId`.
`blocks/compare` then shows where the two recordings differ, which is where the block is
imprecise: steps are aligned by action and recorded position; whether two different target
descriptions mean the same element is judged by the language model (`judged: false` if that was
not possible; such steps count as unsharp). The user chooses the active version with
`blocks/:id/activate`. Deleting the active version makes the newest remaining one active.
