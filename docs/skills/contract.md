# Skills: delivery contract (SKILL.md profile, REST API, registry)

Status: v1 contract for epic #172 (issue #173). This document is the specification the separate
**Skill Builder** implements. CET validates every delivery against it.

A **skill** is a topic playbook: how a subject is actually worked on in practice (procedure,
rules with their source, responsibilities, typical errors, escalation). Skills complement the
regulatory knowledge CET already reaches (Willi-Mako and other MCP sources) with procedural
knowledge. CET uses skills **automatically** in chat when they fit; nobody switches them on.

## 1. Division of labour

| Skill Builder (separate repository)                                     | CET                                                                        |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| extracts procedures from documents, presentations, BPMN/Visio/Excel/PPT | accepts only finished SKILL.md deliveries over REST                        |
| sanitizes (no personal data, no customer names, no credentials)         | re-checks for credentials as a safety net, rejects on a hit, never repairs |
| runs the professional review and approval                               | **has no approval step**; a delivery is in effect immediately              |
| converts every input to Markdown free text                              | stores, versions, indexes and uses skills in chat                          |

Skills are **advisory**: they shape an answer, they never start a process.

## 2. Skill format (Agent Skills standard)

CET follows the [Agent Skills specification](https://agentskills.io/specification) as closely as
possible, so a SKILL.md delivered to CET also works unchanged in other agents. A skill is a
directory `<name>/` with a `SKILL.md` file: YAML frontmatter between `---` lines, then Markdown.

```markdown
---
name: example-missing-meter-reading
description: >-
  Guides the clarification of a missing meter reading for a billing period: which sources to
  check, which deadlines apply and when to estimate. Use when a reading for a billing or
  settlement period is missing, implausible or disputed.
license: Proprietary. See LICENSE.txt
metadata:
  version: '3'
  cet-domains: 'abrechnung,mako'
  cet-valid-from: '2026-12-01'
  cet-language: 'de'
---

## Goal

…
```

### 2.1 Frontmatter fields

| Field           | Required   | Rule                                                                                                                                                                                                               |
| --------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name`          | yes        | 1–64 characters, only `a-z`, `0-9` and `-`; no leading, trailing or doubled hyphen; equal to the directory name and to the `:name` of the delivery URL                                                             |
| `description`   | yes        | 1–1024 characters, not blank. Says **what the skill does and when it applies**, from the view of the person asking (see 2.4). It is the main signal for selecting the skill in chat                                |
| `license`       | no         | short text, at most 500 characters                                                                                                                                                                                 |
| `compatibility` | no         | at most 500 characters; stored, ignored by CET                                                                                                                                                                     |
| `allowed-tools` | no         | stored, ignored by CET (CET never executes skill code)                                                                                                                                                             |
| `metadata`      | yes in CET | map from string to **string** (numbers and dates must be quoted). Keys 1–64 characters `[a-z0-9][a-z0-9._-]*`, values at most 1024 characters. The `cet-` prefix is reserved for the keys below; others are stored |

Any other top-level field is rejected (`SKILL_FRONTMATTER_INVALID`), as by the reference
validator `skills-ref validate`.

`metadata` keys read by CET:

| Key              | Required | Rule                                                                                                                                                                                                                                                                                                    |
| ---------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`        | yes      | positive integer as a string (`'1'`, `'2'`, …), strictly increasing per skill                                                                                                                                                                                                                           |
| `cet-domains`    | no       | comma-separated Domain Pack ids as the packs announce them (`pack` field of `src/micro-agents/packs/*.json`: `mako`, `abrechnung`, `netzbetrieb`, `asset`, `wissen`, …). A pack's file name (`marktkommunikation`) is accepted and mapped to its id. Unknown ids are accepted and reported as a warning |
| `cet-valid-from` | no       | ISO date `YYYY-MM-DD`: the date of the professional basis. CET uses it to flag a skill that is older than a regulatory change it knows about                                                                                                                                                            |
| `cet-language`   | no       | `de` (default) or another language tag such as `en`                                                                                                                                                                                                                                                     |
| `cet-overrides`  | no       | tenant skills only: the `name` of a global skill this skill replaces inside the tenant. The global skill does not need to exist at delivery time                                                                                                                                                        |

Any other `cet-*` key is rejected, so a typo does not go unnoticed.

**Scope and tenant are not part of the file.** They come from the delivery URL (section 3).
The same SKILL.md can therefore be delivered globally or to a tenant without changes.

**YAML quoting.** A value that contains `: ` (colon and space), starts with a special character
(`*`, `&`, `!`, `{`, `[`, `#`, `>`, `|`, `@`, `` ` ``) or looks like a number or date must be
quoted or written as a folded block. Write `description` as `>-` block, as in the example above:
a description such as `Klärt einen fehlenden Zählerstand: Quellen, Fristen` is invalid YAML
unquoted and is rejected with `SKILL_FRONTMATTER_INVALID` (seen in the live check of #176).

### 2.2 Body

- Markdown without a fixed structure, UTF-8, line breaks LF (CRLF is normalized).
- Recommended by the standard: under 500 lines, about 5000 tokens. CET stores at most
  **64 KB** for the whole SKILL.md; a body over 500 lines is accepted with a warning.
- Recommended sections: _Goal_, _Starting point / trigger_, _Procedure_, _Deadlines and rules_
  (each with its source), _Responsibilities_ (roles, never persons), _Typical errors and
  escalation_, _Sources_.
- Long material (deadline tables, detailed process descriptions) belongs in reference files and
  is linked from the body with a relative path, e.g. `[deadlines](references/deadlines.md)`.
  CET loads a reference file only when it is needed.

### 2.3 Additional files

| Path                    | v1                                                                                                                   |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `references/<file>.md`  | allowed: file name `[a-z0-9][a-z0-9._-]{0,63}.md`, one level only, at most 20 files, each ≤ 64 KB, together ≤ 512 KB |
| `scripts/…`, `assets/…` | rejected (`SKILL_UNSUPPORTED_FILE`); CET executes no skill code                                                      |
| anything else           | rejected (`SKILL_UNSUPPORTED_FILE`)                                                                                  |

### 2.4 Writing a good `description`

The description decides whether CET picks the skill. CET selects candidates by meaning
(embeddings of the description and, if given, the Domain Packs); it does **not** match signal
words. Guidelines for the builder:

- Name the situation from the asker's view and the outcome: _"Guides the clarification of a
  missing meter reading … Use when a reading … is missing, implausible or disputed."_
- Name the objects involved (meter, market location, invoice, grid connection request, …).
- Avoid internal document titles, file numbers and abbreviations without explanation.
- One skill, one topic. Split a skill whose description needs "and also …".

## 3. Delivery API

All endpoints live under `/api` and use the normal CET authentication (`Authorization: Bearer`).

| Method and path                              | Purpose                                               | Who                                                                      |
| -------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------ |
| `PUT /api/skills/global/:name`               | create a global skill or deliver a new version        | full-access token with `ROLE_ADMIN` (audited support issuance)           |
| `PUT /api/skills/tenants/:tenantId/:name`    | create a tenant skill or deliver a new version        | `ROLE_ADMIN`, or `ROLE_TENANT_ADMIN` of exactly that tenant; full-access |
| `DELETE /api/skills/global/:name`            | retire a global skill                                 | as for `PUT`                                                             |
| `DELETE /api/skills/tenants/:tenantId/:name` | retire a tenant skill                                 | as for `PUT`                                                             |
| `DELETE /api/skills/tenants/:tenantId`       | remove all skills of a tenant at once (offboarding)   | `ROLE_ADMIN`                                                             |
| `GET /api/skills/audit`                      | audit trail of deliveries, retirements and purges     | `ROLE_ADMIN`                                                             |
| `GET /api/skills`                            | list the skills visible to the caller                 | every authenticated tenant principal                                     |
| `GET /api/skills/global/:name`               | read a global skill (current version, or `?version=`) | every authenticated tenant principal                                     |
| `GET /api/skills/tenants/:tenantId/:name`    | read a tenant skill                                   | principals of that tenant; `ROLE_ADMIN`                                  |

Visibility: a tenant principal sees all global skills and the skills of its own tenant, never
those of another tenant. A foreign or unknown tenant skill answers `404`.

On a customer instance (section 5), the builder uses a token issued **by that instance**; there
is no cross-instance write path. On api.cernion.de, global skills delivered here are the
STROMDAO Skill Registry.

### 3.1 Request body of `PUT`

`Content-Type: application/json`:

```json
{
  "skill": "---\nname: example-missing-meter-reading\ndescription: …\nmetadata:\n  version: '3'\n---\n\n## Goal\n…",
  "references": {
    "references/deadlines.md": "# Deadlines\n…"
  },
  "contentHash": "sha256:…",
  "builder": { "release": "builder-1.4.0", "approvalRef": "opaque-id-from-the-builder" }
}
```

- `skill` (required): the full SKILL.md text.
- `references` (optional): path → Markdown text, rules as in 2.3.
- `contentHash` (optional): if sent, CET compares it with its own hash (3.2); a mismatch is
  rejected (`SKILL_HASH_MISMATCH`).
- `builder` (optional): provenance for the audit trail, each value at most 200 characters, no
  secrets. Not shown in chat.

JSON instead of an archive is deliberate: skills are Markdown only, and JSON rules out path
traversal and archive bombs by construction.

### 3.2 Content hash

`contentHash = "sha256:" + hex(SHA-256(canonical))`, where `canonical` is the UTF-8 encoding of

```text
SKILL.md\0<skill text>\0
references/<a>.md\0<text>\0
references/<b>.md\0<text>\0
```

with LF line breaks, reference paths sorted by code point, every entry terminated by `\0`.

### 3.3 Versions and idempotency

| Delivery                                        | Result                                                      |
| ----------------------------------------------- | ----------------------------------------------------------- |
| new `name`                                      | `201`, version stored and in effect                         |
| `version` higher than every stored version      | `201`, new version in effect, the previous stays in history |
| same `version`, same `contentHash`              | `200`, `unchanged: true`, nothing written                   |
| same `version`, different `contentHash`         | `409 SKILL_VERSION_CONFLICT`                                |
| `version` lower than the highest stored version | `409 SKILL_VERSION_OUTDATED`                                |
| new higher `version` of a retired skill         | `201`, the skill is in effect again                         |

Response of `PUT`:

```json
{
  "id": "global/example-missing-meter-reading",
  "scope": "global",
  "tenantId": null,
  "name": "example-missing-meter-reading",
  "version": 3,
  "contentHash": "sha256:…",
  "status": "active",
  "unchanged": false,
  "supersededVersion": 2,
  "warnings": [{ "code": "SKILL_UNKNOWN_DOMAIN", "message": "…" }]
}
```

### 3.4 Retiring and deleting

- `DELETE` sets the skill (all versions) to `retired`. It is no longer used in chat at once.
- Retired skills are removed physically after `SKILLS_RETIRED_RETENTION_DAYS` (default 90).
- When a tenant is offboarded, `DELETE /api/skills/tenants/:tenantId` removes all its skills
  **at once**, from the store and the search index.
- Every delivery and every retirement writes an audit entry: actor, time, scope, name, version,
  `contentHash`, superseded version, builder provenance.

### 3.5 Errors

All errors are JSON with `code` and a message the builder can show in its approval UI. The
message never repeats a detected credential.

| HTTP | Code                        | Cause                                                          |
| ---- | --------------------------- | -------------------------------------------------------------- |
| 400  | `SKILL_REQUEST_INVALID`     | body is not the object of 3.1                                  |
| 401  | —                           | no or invalid token                                            |
| 403  | `SKILL_FORBIDDEN`           | role or tenant does not allow this delivery                    |
| 404  | `SKILL_NOT_FOUND`           | unknown, foreign or retired-and-purged skill                   |
| 409  | `SKILL_VERSION_CONFLICT`    | same version, different content                                |
| 409  | `SKILL_VERSION_OUTDATED`    | version lower than the stored one                              |
| 413  | `SKILL_TOO_LARGE`           | a size limit of 2.2 or 2.3 is exceeded                         |
| 422  | `SKILL_FRONTMATTER_INVALID` | frontmatter missing, not YAML, or a field breaks a rule of 2.1 |
| 422  | `SKILL_NAME_MISMATCH`       | `name` differs from the URL                                    |
| 422  | `SKILL_UNSUPPORTED_FILE`    | a file outside `references/*.md`                               |
| 422  | `SKILL_SECRET_DETECTED`     | the text contains something that looks like a credential       |
| 422  | `SKILL_HASH_MISMATCH`       | the sent `contentHash` differs from the computed one           |

## 4. How CET uses a skill in chat

`src/workbench-skills.js`, called by every content turn alongside the knowledge sources:

- **Selection, per turn:** the skill index proposes the best five candidates by meaning of the
  question and the understood concern (description; a matching Domain Pack adds a small boost).
  A clearly best candidate (score ≥ `WORKBENCH_SKILL_DIRECT_SCORE`, default 0.82, and
  `WORKBENCH_SKILL_DIRECT_MARGIN`, default 0.1, ahead of the next) is loaded directly. Otherwise
  the fast model (phase `skill_selection`) sees name and description of the candidates above
  `WORKBENCH_SKILL_MIN_SCORE` (default 0.65; with lexical ranking all hits) and picks none, one
  or a few (at most 3). No signal words.
- **Use:** every `##` section and every reference file (within 8,000 characters) becomes a
  citable evidence passage titled `Skill <name> v<version>` with the section as its title. Skills
  count as company knowledge (a delivered procedure, like the company's own method): they back
  procedural statements such as steps, deadlines and escalation, never a fact of the case. The
  passages are read whole, so the answer review and the authority gate see what the answer
  cites. The answer model also gets name, origin, version and section list of each skill with
  rules: give the fitting steps, deadlines, responsibilities and escalation concretely when the
  person asks how to proceed, without naming the skill in the text; a newer conflicting rule is
  named instead of followed silently.
- **Staying active:** the chosen skills are stored in the case state (`activeSkills`) and stay
  while the subject continues (a follow-up of the same case) or while the search still finds
  them; a retired skill drops out at once.
- **Precedence:** tenant skill > instance-global skill > registry skill; `cet-overrides`
  replaces a global skill inside the tenant.
- **Attribution:** skills are named once, at the end of the answer: CET appends
  `Genutzter Skill: <name> v<version> (<origin>)` (or `Genutzte Skills: …`) for every used skill.
  The answer text does not name skills; an identifier of this turn's skills left in the text is
  replaced by "der hinterlegten Vorgehensbeschreibung", a parenthesis that only cites it goes.
- **Rule conflicts:** if a skill contradicts current regulatory knowledge, the answer says so
  instead of silently following the outdated rule.
- **Activation** = a skill newly chosen in a conversation and used for the answer; announced as
  `skills.activated` once per conversation and skill. The turn's sources list `skills` with its
  status and timing.
- `WORKBENCH_SKILLS=off` switches the step off.

## 5. STROMDAO Skill Registry (premium)

api.cernion.de runs the registry role (`SKILLS_ROLE=registry`) of the same code base. Licensed
customer instances get the registry's global skills **hybrid**: the catalog (name, description,
metadata) is synchronised; the body is fetched when a skill is activated and then cached. Chat
questions never leave the customer instance. The licence is all or nothing.

### 5.1 Licence token

A licence is a CET token issued on the registry instance with the extra scope
`skills-registry` (`read-only` scope suffices). A valid token gets the complete catalog;
revoking the token ends the licence. Tenants of the registry instance itself (api.cernion.de)
need no licence: they use its global skills directly. A licence is only for customers running
their own CET instance. Issue one per customer instance with the local CLI, e.g.

```bash
npm run token:create -- --support --tenant <licensee> --user svc:skills-licence \
  --name "Skill licence <customer>" --scope read-only --scopes skills-registry
```

The read-only token may post activation counts (`POST /api/registry/activations`); this is the
only write it can reach. Without `SKILLS_ROLE=registry` and a signing key every registry endpoint
answers `404`. `GET /api/registry/activations/summary` (`ROLE_ADMIN`) sums the reported counts
per skill and version.

### 5.2 Registry endpoints

| Method and path                              | Purpose                                        |
| -------------------------------------------- | ---------------------------------------------- |
| `GET /api/registry/catalog[?since=<cursor>]` | full catalog, or the changes since a cursor    |
| `GET /api/registry/skills/:name/:version`    | body and reference files of one version        |
| `POST /api/registry/activations`             | daily activation counts of a customer instance |

Catalog response:

```json
{
  "cursor": "opaque",
  "complete": true,
  "skills": [
    {
      "name": "example-missing-meter-reading",
      "version": 3,
      "status": "active",
      "description": "…",
      "license": "…",
      "metadata": { "version": "3", "cet-domains": "abrechnung" },
      "headerHash": "sha256:…",
      "contentHash": "sha256:…",
      "keyId": "reg-2026-12",
      "signature": "base64…",
      "updatedAt": "2026-12-12T10:00:00.000Z"
    }
  ]
}
```

A full response (`complete: true`) replaces the local catalog; a skill missing from it, or
listed with `status: "retired"`, is removed on the customer instance.

### 5.3 Signature

The registry signs every version with Ed25519. The signed message is the UTF-8 string

```text
cet-skill-v1\n<name>\n<version>\n<headerHash>\n<contentHash>
```

- `headerHash = "sha256:" + hex(SHA-256(canonical JSON))` of the object
  `{ name, description, license, compatibility, metadata }` (absent fields omitted, keys sorted
  at every level, no whitespace). The customer instance recomputes it from the catalog entry and
  verifies the signature **before** storing the entry.
- After fetching a body, the customer instance recomputes `contentHash` (3.2) and `headerHash`
  from the parsed frontmatter; both must match the signed values.
- `keyId` selects the public key (`SKILLS_REGISTRY_PUBLIC_KEYS`), so keys can be rotated.

### 5.4 Activation report

`POST /api/registry/activations`, once a day, buffered while the registry is unreachable:

```json
{
  "instanceId": "9f1c…-random-uuid",
  "reports": [
    {
      "day": "2026-12-12",
      "name": "example-missing-meter-reading",
      "version": 3,
      "activations": 17,
      "tenants": 2
    }
  ]
}
```

- Only registry skills are reported; instance-global and tenant skills never.
- No question text, no tenant id or name; `tenants` is a count.
- `instanceId` is a random UUID created once per instance; no host names.
- Idempotent per `(instanceId, day, name, version)`: a resent report replaces the earlier one.

### 5.5 Customer instance

`services/skill-registry-client.service.js` runs when `SKILLS_REGISTRY_URL` and
`SKILLS_REGISTRY_TOKEN` are set:

- **Catalog sync** at start and every `SKILLS_REGISTRY_SYNC_HOURS`: every entry is checked
  (header hash recomputed from its fields, Ed25519 signature with `SKILLS_REGISTRY_PUBLIC_KEYS`)
  before it enters the skill store as a `registry` skill; a failing entry is skipped and listed in
  the status. A complete catalog removes registry skills it no longer lists.
- **Body on activation:** the search index holds only name and description of registry skills.
  When the chat uses one, its body is fetched, its content and header hash are checked against
  the signed values, and it is cached until the version changes.
- **Offline:** cached bodies stay usable for `SKILLS_REGISTRY_GRACE_DAYS` after the last
  successful sync; afterwards registry skills are not used until the registry answers again.
- **Licence end:** when the registry refuses the token (401/403) for longer than the grace
  period, the registry catalog and every cached body are removed. Instance-global and tenant
  skills are not touched.
- **Activation counts:** a registry skill newly used in a conversation is counted once per
  conversation; distinct tenants are counted through hashes. Changed day counts are sent hourly
  and buffered while the registry is unreachable.
- `GET /api/skills/registry/status` and `POST /api/skills/registry/sync` (`ROLE_ADMIN`).
- Requests to the registry: catalog, body by name and version, activation counts. Nothing else,
  in particular no question text and no tenant id.

### 5.6 Configuration

| Variable                                       | Instance | Meaning                                               |
| ---------------------------------------------- | -------- | ----------------------------------------------------- |
| `SKILLS_ROLE=registry`                         | registry | switches the registry endpoints on                    |
| `SKILLS_REGISTRY_SIGNING_KEY`, `…_KEY_ID`      | registry | Ed25519 private key (PEM file path) and its id        |
| `SKILLS_REGISTRY_URL`, `SKILLS_REGISTRY_TOKEN` | customer | registry base URL and licence token                   |
| `SKILLS_REGISTRY_PUBLIC_KEYS`                  | customer | JSON map `keyId → PEM public key`                     |
| `SKILLS_REGISTRY_SYNC_HOURS`                   | customer | catalog sync interval, default 6                      |
| `SKILLS_REGISTRY_GRACE_DAYS`                   | customer | how long cached bodies stay usable offline, default 7 |

Without registry configuration a customer instance simply has no registry skills.

## 6. Search index and operation without Qdrant

The skill store (PouchDB) is the source of truth. The search index (`services/skill-index.service.js`)
follows it through `skills.changed` and can be rebuilt from it at any time. The best available
level answers:

| Level     | Condition                                              | Ranking                                                |
| --------- | ------------------------------------------------------ | ------------------------------------------------------ |
| `qdrant`  | `SKILLS_QDRANT_URL` or `QDRANT_HOST` set and reachable | vectors of the description and of every `##` section   |
| `memory`  | embeddings available (`src/llm-client.js`)             | cosine over the description vectors, in process memory |
| `lexical` | no embeddings, or `SKILLS_INDEX_EMBEDDINGS=off`        | BM25 over name and description                         |

- **CET runs without Qdrant.** The in-process levels are always kept, so a Qdrant outage falls
  back at once; the index resyncs Qdrant from the store once it is reachable again.
- The tenant filter is built by CET from the caller's tenant, in Qdrant and in memory; a caller
  cannot pass a filter. A matching Domain Pack (`cet-domains`) adds a small score boost, never a
  gate.
- Vectors are cached per embedding model and text (`SKILLS_INDEX_DB_PATH`), so a restart does
  not embed again. A Qdrant collection with another vector size or model is recreated.
- `GET /api/skills/index/status` shows the active level; `POST /api/skills/index/rebuild`
  rebuilds from the store (both `ROLE_ADMIN`).

| Variable                   | Meaning                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| `SKILLS_QDRANT_URL`        | Qdrant base URL; unset = the instance Qdrant from `QDRANT_HOST` (host:port or URL), or none |
| `SKILLS_QDRANT_API_KEY`    | optional API key; unset = `QDRANT_API_KEY`                                                  |
| `SKILLS_QDRANT_COLLECTION` | collection name, default `cet_skills_v1`                                                    |
| `SKILLS_INDEX_EMBEDDINGS`  | `auto` (default) or `off` for lexical ranking only                                          |
| `SKILLS_INDEX_DB_PATH`     | vector cache, default `./data/skills-index`                                                 |

Without any skill configuration CET behaves as before.

## 7. Evaluation

`tests/fixtures/skills/selection-eval.json` holds a synthetic catalog (global, registry and tenant
skills, one override) and labelled questions, including unrelated ones.
`tests/skill-selection-eval.test.js` fails the build below the documented thresholds (lexical
and in-memory level: hit@3 ≥ 0.75, no foreign tenant skill, lexical: no candidate for an
unrelated question). `scripts/eval-skill-selection.js --env <.env>` measures the configured
embedding provider and reports hit@1/@3, the top scores of related and unrelated questions and
the gap to the second candidate, the basis for `WORKBENCH_SKILL_MIN_SCORE` and
`WORKBENCH_SKILL_DIRECT_SCORE`; rerun it after changing the embedding model.

Measured on 2026-12-12 with the configured provider: hit@1 0.93, hit@3 1.0, no leaks; top score
of related questions 0.69–0.88 (median 0.80), of unrelated questions 0.56–0.61; gap of a correct
first candidate to the second 0.06–0.21 (median 0.13).

## 8. Examples

Synthetic examples live in [`examples/`](examples/): a global skill and a tenant skill that
overrides it. They contain no real procedures. `tests/skills-contract.test.js` validates them
against this contract.
