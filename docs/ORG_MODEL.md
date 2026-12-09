# Organisation model

The organisation model says which function handles which process family and case type. It is
kept per tenant and versioned. It names functions (roles, teams, units), never persons, so no
performance profile can be derived from it.

## Content

Each assignment carries:

| Field | Meaning |
|---|---|
| `processFamily` | Process family or process card (required). |
| `marketRole`, `caseType`, `competence` | Optional scope. An empty field applies to every value; the most specific entry wins. |
| `function` | The responsible function (required). |
| `kind` | `main` (main responsibility), `deputy` (deputy) or `competence` (additional handling competence), kept apart. |
| `rights` | Any of `responsible`, `execute`, `consult`, `inform` (RACI), `gate` (gate right), `decide` (decision right), `evidence` (evidence responsibility). |
| `escalation` | Escalation path (a function). |
| `allowedActions` | Actions this function may take in the scope. |
| `provider` | `line`, or an external role: `external_service`, `vendor_support`, `training`, `backlog_reduction`, `quality_assurance`. |
| `validFrom`, `validTo` | Validity period; a reorganisation is a new period, the old one stays. |
| `accessRole` | Optional access role holding the function (`ROLE_NAME`). A decision the model gives this function (right `decide`) goes to this role as a governance item, and only this role can resolve it; without it, `CET_DECISION_ROLE` decides. |

`absences` hold periods in which a function is unavailable (`function`, `from`, `to`, `reason`).
During an absence the first available deputy acts.

`escalationPolicy` (optional, per tenant) sets how overdue governance items escalate:
`role` (form `ROLE_NAME`) is the role an item escalates to, and `maxLevels` (0–10, default 2) how
many times. Routing triage and decision escalation take both from the model. A tenant without a
policy falls back to `CET_GATE_ESCALATION_ROLE`; without either, an overdue item expires. An
escalation never approves.

## Versions

Every save (`PUT /api/org-model` with `model` and `reason`) creates a new, immutable version with
author, time and reason. `GET /api/org-model` exports the current version; the same JSON imports
it again. `POST /api/org-model/rollback` with `version` and `reason` restores an earlier version as
a new version, so the history keeps every step. `GET /api/org-model/versions` lists the history.

Saving and rollback require `ROLE_TENANT_ADMIN`, `ROLE_ADMIN` or `ROLE_UTILITY_HQ`.

## Questions

- `POST /api/org-model/resolve` with `processFamily` (and optionally `marketRole`, `caseType`,
  `competence`, `at`) returns the main function, who acts (main or deputy during an absence), the
  deputies, additional competences, the escalation path, allowed actions and the gaps:
  `owner_gap`, `ambiguous_owner`, `deputy_gap`, `escalation_gap`, `nobody_available`. With `at` the
  answer uses the version in force then and the periods valid then.
- `GET /api/org-model/gaps` aggregates gaps per scope and functions that carry main
  responsibility for more scopes than `ORG_MODEL_OVERLOAD_SCOPES` (default 12).

A missing responsibility is always reported as a gap and never filled by CET.

## Review gates

`gates` in the model configures the review gates. Each kind can be switched off
(`enabled: false`) and carries `responsibleRole`, `requiredEvidence`, `allowedDecisions` (any of
`approve`, `reject`, `request_info`, `defer`, `redirect`), `deadlineHours` and `escalation`.
Kinds: `low_confidence` (with `threshold`, default 0.6; an unnamed responsibility triggers it as
well), `contradictory_evidence`, `sensitive_data`, `productive_change`, `external_communication`,
`financial`, `legal`, `regulatory`, `contractual`. A kind the model does not name is on, with
default evidence and deadline.

`POST /api/org-model/gates` with the case scope and `signals` (`confidence`, `ownerGap`,
`contradictions`, `sensitive`, `productiveChange`, `externalCommunication`, `relevance`) returns
the gates the case must pass. Each comes with reason, responsible role (the configured one, else
the function holding the `gate` right in the scope; otherwise `roleGap`), required evidence,
allowed decisions, due date and escalation. Every gate requires an approval; a high model
confidence never replaces it.
