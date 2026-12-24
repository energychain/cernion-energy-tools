# Netzanschluss-Lotse (Cernion-Chat)

The Netzanschluss-Lotse is the package `packages/netz-anschluss-begleiten/` (version 0.2.0). It has
no code of its own: the generic case engines evaluate its checklist, rules and handover triggers,
and the generic package turn (`src/package-turn/`) holds the conversation, with the texts and
facts from `conversation.yaml` and the case type (see `docs/packages/contract.md`). The sections
below describe the content of that package.

The Netzanschluss-Lotse is a Cernion-Chat product for clerks in the Netz-Kundenservice of a
Stadtwerk. A clerk talks through a customer's grid connection request (Netzanschlussbegehren). The
Lotse asks back, explains briefly and keeps an eye on missing data, contradictions, deadlines and
the order of steps. It supports; it does not decide about a connection, and it makes no binding
statements on costs or contracts.

## How it is reached

- Model id `cernion-netzanschluss-lotse` on the OpenAI-compatible facade (`POST /v1/chat/completions`).
  The facade checks the caller and the Cernion-Chat identity, resolves the model id through the
  package catalog and hands the turn to `packages.chat` (`src/package-turn/completion.js`). The
  governance assistant is not involved.
- In the main chat (`cernion-agent-mvp`), a tenant that enabled the package gets an offer below
  an answer when the input is graded as a grid connection request: "Als Fall bearbeiten" starts
  the Lotse case with that input (see "Offer in the main chat" in `docs/packages/contract.md`).
- With a gateway token, `GET /v1/models` lists the Lotse only for a tenant whose package
  assignment admits it and whose package setup enables it. The static catalog without a gateway
  token does not list it.

## Turn

`src/package-turn/turn.js`, one turn:

1. Load the case (tenant + employee + conversation) and the employee's expertise.
2. Search the Stadtwerk's knowledge bases (`knowledge-gateway.searchReadOnly`, access checked
   again by the gateway) for the message.
3. Understanding (`src/package-turn/understanding.js`, one structured model call, phase
   `package_understanding`): the facts the message states (the schema comes from the case type's
   `facts`), contradictions, a graded expertise assessment. Facts never include names, addresses
   or contact data – only whether they are present.
4. Deterministic: checklist, rules, handover, expertise level (generic case engines).
5. Answer (one model call, phase `package_answer`) in the style of the level. Below it a fixed
   status block: deadlines and sequence, handover with handover note, checklist, sources. That
   block is rendered by code, so it appears even if the model leaves it out or fails.

## Checklist

`casetypes/netzanschlussbegehren.yaml`. Items follow the registration form (VDE-AR-N 4100/4105,
Anhang E) and apply by project type (PV, storage, heat pump, wallbox, construction power, new
connection, power increase). A Stadtwerk adds items of its own via the setup's `extraChecklist`.

## Rules

`rules/*.yaml`. Every rule carries its legal basis and `review: 'entwurf'` until a specialist
signs it off; the answer then says "Regel noch nicht fachlich abgenommen".

| Rule                                  | Basis                       | What it says                                                                                                       |
| ------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `eeg_8_5_zeitplan`                    | § 8 Abs. 5 EEG 2023         | Schedule for processing without delay; ≤ 30 kW on an existing connection: one month, otherwise connection allowed  |
| `eeg_8_6_netzvertraeglichkeit`        | § 8 Abs. 6, Abs. 7 EEG 2023 | Result of the grid compatibility check within eight weeks after complete information; ≤ 30 kW from 2025: one month |
| `mastrv_5_registrierung`              | § 5 Abs. 5 MaStRV           | Registration in the Marktstammdatenregister within one month after commissioning                                   |
| `enwg_14a_steuerbar`                  | § 14a EnWG, BK6-22-300      | Wallbox, heat pump, grid-charging storage above 4.2 kW are controllable devices                                    |
| `reihenfolge_anmeldung_vor_betrieb`   | TAB, § 8 EEG 2023           | Register before commissioning                                                                                      |
| `reihenfolge_installateur`            | § 13 Abs. 2 NAV             | Work only by a registered installer                                                                                |
| `reihenfolge_unterlagen_vor_pruefung` | § 8 Abs. 6 EEG 2023         | The review period starts only with complete information                                                            |

Stadtwerk rules (the setup's `rules`) have a validity window. A rule whose cut-off date lies
between today and the planned commissioning is reported as a warning.

## Handover

`handover.yaml`. Fixed triggers on the structured facts: generation above 30 kW (or the
Stadtwerk's `params.handoverThresholdKw`), medium voltage, flexible connection contract, costs /
Baukostenzuschuss, operation without registration, contradicting Stadtwerk documents, complaint,
explicit wish. The handover note carries facts, open items, deadlines and contradictions – no
conversation text.

## Expertise

Generic expertise engine. Everyone starts as junior. Each substantive message is graded
(precision, completeness, judgement); a moving average with hysteresis sets junior /
fortgeschritten / experte. An explicit wish for more or fewer explanations wins. The level is
stored per tenant, package and employee; `GET /api/packages/me/netz-anschluss-begleiten` shows it
to the employee, `DELETE /api/packages/me/netz-anschluss-begleiten` resets it.

## Setup and isolation

- `GET|PUT /api/packages/setup/netz-anschluss-begleiten` – tenant administration only
  (`ROLE_TENANT_ADMIN`/`ROLE_ADMIN`), own tenant: `enabled`, `tenantName`, `knowledgeBaseIds`,
  `rules`, `extraChecklist`, `roles`, `params` – each only as far as the package's
  `tenantExtensions` allow. Stadtwerk documents (TAB supplement, forms, contract models such as
  flexible connection contracts) go into a knowledge base of the tenant; the setup names it.
- Cases and levels are keyed by tenant, package and the employee (and conversation). No action
  lists them for anyone else; the buyer sees the configuration only.
- Persistence: the packages service's PouchDB at `PACKAGES_DB_PATH` (default `./data/packages`).

## Limits

- Advisory only; no process action, no submission, no binding cost or contract statement.
- Rules are drafts until signed off. Stadtwerk content comes only from its knowledge bases.
