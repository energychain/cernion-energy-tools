# Packages and the platform contract

A package configures CET for one task (for example accompanying a grid connection request). It is
data, not code. Generic engines evaluate it; the platform stays one build for every tenant.

## Layout

```
packages/<id>/
  package.yaml          manifest: version, contract major, engines, params, tenant extensions,
                        scope, grounding sources, review
  casetypes/*.yaml      case types: types, facts, derived values, checklist items, handover note facts
  conversation.yaml     texts of the chat turn (task packages with a modelId only)
  rules/*.yaml          deadline, hint and sequence rules with basis, sources and review state
  handover.yaml         roles (default names) and handover triggers
  triggers/*.yaml       typical inputs a case starts with, and what the first answer covers
  tests/*.yaml          deterministic test cases: facts in, checklist/findings/handover out
```

Schemas: `src/case-packages/schemas/`. Loader and checks: `src/case-packages/contract.js`.

## Conditions

Items, rules and triggers use declarative conditions (`src/case-engines/conditions.js`):
`known`, `isTrue`, `isFalse`, `nonEmpty`, `isDate`, `all`, `any`, `not`, `eq`, `ne`, `gt`, `gte`,
`lt`, `lte`, `includes`, `includesAny`, `dateGte`, `dateLte`, `some`, `finding`. Numbers may refer
to a package parameter (`{ param: name }`). Texts use `{{path}}` placeholders.

## Tenant extensions

A package declares what a tenant may add: checklist items, dated rules, role names and the
parameters marked `tenantOverride`. Tenant content never flows back into a package.

## Keeping packages intact

- Contract major version (`CONTRACT_VERSION`, `SUPPORTED_MAJORS`); a package names its major.
- `npm run check:package-contract` and `tests/case-packages/packages.test.js` validate every package
  and run its test cases on every change.
- Engines live in the domain-free core: no subject terms in `src/case-engines/` and
  `src/case-packages/`.

Planned next (not built): package import into the skill registry, model id → package resolution for
any package, language-model replays of conversation cases before deploy.

## Base packages and `extends`

A package has `kind: task` (default) or `kind: base`. A base package carries what the task packages
of one family share: params, grounding sources, setup requirements, scope exclusions and role labels
(`handover.yaml` with `roles` and no triggers). It has no case types, rules, triggers, tests or
model id.

A task package names its base as `extends: <id>` or `extends: <id>@<major>`. The base must be in
the catalog already, belong to the same family and contract major, and must not extend anything
itself. Before the cross checks run, the base is merged in; the task package wins on every conflict:

| Part                                                   | Merge                                                    |
| ------------------------------------------------------ | -------------------------------------------------------- |
| `params`                                               | base, then task (same name: task)                        |
| `grounding`                                            | union by id (same id: task); rules may cite base sources |
| `setup.requires`, `setup.recommends`, `scope.excludes` | union                                                    |
| `scope.includes`                                       | task only                                                |
| `handover.roles`                                       | base, then task                                          |

## Catalog and import

The catalog (`src/case-packages/catalog.js`) holds the built-in packages (`packages/`, plus
directories in `CET_PACKAGES_DIRS`) and imported packages. Base packages load first.

- `GET /api/packages/catalog`, `GET /api/packages/catalog/:id`: catalog and one package (tenant or
  platform administration).
- `POST /api/packages/import` with `{ files: { "package.yaml": "…", "casetypes/x.yaml": "…" } }`
  (platform administration): only contract files (`package.yaml`, `handover.yaml`, `README.md`,
  YAML in `casetypes/`, `rules/`, `triggers/`, `tests/`), at most 64 files, 256 KiB each, 1 MiB in
  all. The package passes the whole contract check or nothing is stored. A version is immutable:
  the same content again is a no-op, other content under the same version is refused (409).
- A model id belongs to one package id; the newest version answers.

## Distribution through the registry

An instance with the registry role (`SKILLS_ROLE=registry`) lists its package versions at
`GET /api/registry/packages` and serves the file map of one version at
`GET /api/registry/packages/:id/:version`, under the same licence as skills. Each entry carries the
content hash (sha256 over the sorted file map) and an Ed25519 signature over
`cet-package-v1\n<id>\n<version>\n<contentHash>`, a message distinct from the skill signature.

A customer instance lists the verified entries at `GET /api/skills/registry/packages` and imports
one version with `POST /api/skills/registry/packages/import` `{ id, version }`: hash and signature
are checked, then the file map goes through the same import as above. A base package is imported
before the task packages that extend it.

## Model ids and assignment

A chat model id resolves to a package (`src/package-models.js`): the task package that declares it
as `modelId`. Such a package must carry a conversation (below), and every one of them answers
through the same generic package turn (`src/package-turn-adapters.js`); there is no per-package
code. `/v1/models` for a gateway token lists a package's model id when

- the tenant's assignment names the package, or the tenant has no assignment yet, and
- the tenant's setup for the package is enabled (`packages.setupEnabled`).

`PUT|DELETE /api/packages/assignments/:tenantId` (platform administration) set or remove the
assignment; `GET /api/packages/assignment` shows a tenant administration its own. A chat request
for a model the assignment excludes is refused (403 `model_not_enabled`). Without the packages
service, the built-in catalog answers, no tenant has an assignment and no setup is enabled, so no
package model is offered.

## Conversation

A task package with a `modelId` has a `conversation.yaml` (schema
`src/case-packages/schemas/conversation.schema.json`), and the other way round; a base package has
none. It names the case type the conversation fills and holds every text of the turn:

- `understanding` – the instruction for the structured understanding call and the text for a
  changed value (`{{label}}`, `{{from}}`, `{{to}}`, `{{unit}}`);
- `answer` – answer rules, one style per level (`junior`, `fortgeschritten`, `experte`), the
  header (`{{today}}`, `{{tenant}}`) and the intros;
- `status` – the labels of the status block the code renders below every answer.

The facts the understanding may fill come from the case type's `facts`: name → `type` (`number`,
`boolean`, `date`, `enum` with `values`, `types` for the list of case-type-specific project
types), optional `description` and `change: { label, unit }` for values whose change is reported.
The contract check requires the case type to exist and to declare facts.

One turn (`src/package-turn/turn.js`): load case and expertise → search the tenant's knowledge
bases → understanding (phase `package_understanding`) → checklist, rules, handover, expertise
through the case runtime → answer (phase `package_answer`) → deterministic status block. A failing
answer call still returns the status block.

## Tenant setup

`GET|PUT /api/packages/setup/:packageId` (tenant administration, own tenant only) holds the
tenant's setup of a package: `enabled`, `tenantName`, `knowledgeBaseIds`, and – only as far as the
manifest's `tenantExtensions` allow – `rules` (dated, `appliesTo` must name the package's case
types), `extraChecklist`, `roles` (known roles only) and `params` (only parameters with
`tenantOverride`, same type, positive and at most 1e6). Anything else is refused (422
`PACKAGE_SETUP_INVALID`, `src/case-packages/setup.js`).

The chat (`packages.chat`) refuses a package the assignment excludes (403
`PACKAGE_NOT_ASSIGNED`) or the setup does not enable (403 `PACKAGE_NOT_ENABLED`). Cases are
stored per tenant, package, user and conversation, expertise per tenant, package and user;
`GET|DELETE /api/packages/me/:packageId` shows a user their own level or resets it. The setup
holds no conversation content.

## Offer in the main chat (Mitdenken)

The triggers of a package (`triggers/*.yaml`) also serve the main chat. `packages.triggers`
lists the triggers of the chat packages a tenant may use (assignment admits it, setup enabled).
With such candidates, the central understanding of a main chat turn grades every one of them
(`triggerMatches`: score 0..1 from the trigger's `description`, plus a short verbatim basis) in
the same model call; without candidates schema and prompt are unchanged. The best candidate at or
above `PACKAGE_TRIGGER_THRESHOLD` (default 0.7) is offered below the answer, once per conversation
and trigger: continue the input as a case of the package. Only the explicit answer
"Als Fall bearbeiten" accepts it; the package turn (`packages.chatFor`, local services only, same
assignment and setup checks) then starts the case with the input the offer was made on, and the
conversation continues under the package's model id (`src/workbench-package-suggestion.js`).
