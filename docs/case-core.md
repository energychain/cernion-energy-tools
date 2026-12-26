# Case core and closure gate

Every case (`CaseState`, `src/case-state.js`) carries a small steering core next to evidence,
claims and next actions. The rules live in `src/case-core.js`; the model proposes values in the
regular case update, the code decides what is kept.

## Core fields (`state.core`)

| Field               | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lastSecuredStep`   | `{step, evidenceIds, turn}` – the last step that is proven by evidence of the case. Without evidence it is not taken (violation `unsecured_step`). Sent, ordered or announced is not secured.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `targetState`       | The state in which the case is done, in one sentence.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `blockerClass`      | `keiner`, `angabe_fehlt`, `rueckmeldung_extern`, `rueckmeldung_intern`, `entscheidung_offen`, `datenfehler`, `systemfehler`, `kapazitaet`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `primaryNextAction` | `{action, ownerRole, reviewDay, derived}` – exactly one next action. An explicit one stays until a new one replaces it; without one it is derived from the first open next action (`derived: true`). `reviewDay` is an ISO date. Without a named or documented date, an open case gets a proposed one (`reviewDayProposed: true`): 1 day for `systemfehler`, 2 for `datenfehler`, 5 for `kapazitaet`, 7 for `rueckmeldung_extern`, otherwise 3. It stays until the action changes or a date is named; the answer presents it as a proposed review, never as a deadline, and the turn that makes the proposal appends "Wiedervorlage vorgeschlagen: <day> für „<action>“ (<role>) …". A closed case gets none. |

Changes of the secured step and of the blocker class are recorded in `state.lifecycle.history`.

## Closure gate

- `state.closureEvidence` assigns evidence ids to each closure criterion (`closureCriteria`).
  Evidence collected in earlier turns is kept.
- A case is closed only when the person reports or asks for it (`lifecycleRequest.kind: close`)
  **and** every closure criterion has evidence. Otherwise the case stays open and the answer says
  which criterion lacks evidence (`closureBlocked: no_criteria | missing_evidence`). Dispatch, a
  created ticket or a promise is no closure evidence.
- A closed case is reopened only with a reason (`lifecycleRequest.kind: reopen`), state
  `reopened`.
- The background reflection never closes or reopens a case.

## Meetings as input

When the person passes on minutes, notes or a summary of a meeting about the case, the
understanding reads it as a meeting (`meeting.applicable`, a reading of the whole input, no signal
words; `src/case-meeting.js`):

- the minutes become evidence of the case; a meeting without them as evidence is not kept
  (violation `unsourced_meeting`);
- decisions recorded there go into the case's decisions (taken only with the minutes as evidence,
  suggestions stay proposed), assumptions become open hypotheses;
- `state.meetings` keeps title, day, decisions (with decision ids), assumptions, responsible role
  and next session (day and topic), the last ten;
- the next session fills the review day and the responsible role the owner of the primary next
  action where those are empty; without a primary next action the topic of the next session
  becomes it;
- the answer ends with "Besprechung „…“ im Fall festgehalten: …". A reflection of the same turn
  replaces the entry instead of adding a second one.

`lifecycle.state` is `open`, `closed` or `reopened`. The core is part of the case view
(`GET /api/workbench/cases/:caseId/state` → `core`) and of the model prompt state. States written
before this change get the defaults on read; there is no version bump.

## Backlog and aging

`GET /api/workbench/backlog` (management roles, like the pilot metrics) lists, from the stored
cases (`src/case-backlog.js`):

- per case: age and idle days, lifecycle state, blocker class and its family (`wartet auf Angabe`,
  `wartet auf Rückmeldung`, `wartet auf Entscheidung`, `Störung`, `Kapazität`, `kein Hemmnis`), the
  primary next action, the review day (that of the primary next action, else the earliest control
  day of an open next action) and how many days it is overdue;
- a summary: cases per lifecycle state, waiting, overdue reviews, cases without review day, blocker
  families and age bands;
- open cases per responsible role (owner role of the primary next action, else the case's route).

`role` narrows to one role, `includeClosed=true` also lists closed cases. Overdue reviews come
first, then the longest idle. In the chat the understanding signal `processQualityQuestion` (the
aggregated question over the cases) answers the same view, with the open cases per role, as
evidence; it has no own signal because the understanding schema is at the provider's size limit; other roles hear that it exists but not
the figures. Cases and roles only, never persons.

## Internal proof: invoicing a consulting mandate

`tests/klaerfall-proof-invoicing.test.js` takes one internal process through the core: invoicing
a consulting mandate from the time sheet over the invoice to the payment, with invented values.
Each turn is the case update the understanding would propose; the code decides. Outcome stages:

| Stage | Input                                    | Expected outcome                                                                        |
| ----- | ---------------------------------------- | --------------------------------------------------------------------------------------- |
| 1     | Time sheet created                       | secured step, waits for external feedback, next action with owner role and review day   |
| 2     | Minutes: client accepts, invoice decided | meeting kept (1 decision, 1 assumption, owner, next session), next session = review day |
| 3     | Invoice sent, "damit ist das erledigt"   | stays open: no evidence for "Zahlungseingang verbucht"; sending is no secured step      |
| 4     | Payment booked, closure asked            | closed, every closure criterion has evidence                                            |
| 5     | Charge-back                              | reopened with its reason; history closed → reopened                                     |

The proof found one gap that is fixed: an update without a primary next action dropped the one in
force together with its review day. It now stays until a new one replaces it.

The proof checks the rules on given updates. Whether the understanding proposes these updates
from the person's own wording is shown only in a chat replay against a test tenant after
deployment.
