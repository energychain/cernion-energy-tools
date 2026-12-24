# CET v1.0.0 release contract

`config/release/v1.contract.json` is the one machine-readable source for what release 1.0.0 is.
`npm run check:release-contract` checks it, and `release:check` runs that check.

## What the contract fixes

- **Product.** The product is the Evidence-Readiness and Klärfall core: one guided,
  evidence-based process for operational exception cases. It is not a general chatbot or agent
  platform. The primary process has eight steps: understand the input, structure the case,
  record evidence, name the blocker, set one next action with role and review day, steer the
  backlog, close only with evidence, reopen with a reason. The contract also lists the non-goals
  and the value ladder. The value ladder carries no prices. `product.commercial` is `false`
  throughout, and the schema enforces this.
- **Result format.** `config/release/evidence-readiness-result.v1.schema.json` defines the
  visible result of one case. It holds:
  - an anonymous reference, purpose and state;
  - present, missing and contradicting evidence;
  - the blocker and one next action with readable role and review day (proposed or named);
  - aging, meeting decisions and assumptions;
  - closure criteria with their evidence status;
  - an internal Continue/Pivot/Park/Kill recommendation, history and audit digest;
  - a commercial boundary with no legal advice, no process approval, no production or impact
    promise, and `price`/`offer` null.

  Unknown fields are refused, so nothing internal can slip into an export.

- **Claim ladder.** The levels are `code_merged` → `deployed` → `conversation_replay_verified` →
  `repeated_internal_use` → `external_test_confirmed` → `commercial_confirmation`. Each
  capability records the level it reached and evidence for every level up to it. An automated
  change can assert at most `repeated_internal_use`. Higher levels need a recorded human
  confirmation.
- **Console↔CET contract.** This part is shared with the tenant console:
  - Product roles. The console shows only the product role. The internal `ROLE_*` set is
    resolved on the server.
  - Versioned entitlements.
  - The CET endpoints the console may call. An `available` endpoint must be declared by its
    service. A `planned` endpoint must not be declared yet.
  - The operation state machine. Activation (`active_verified`) is reachable only through
    `readback` and `isolation_verified`. A lost response is `outcome_unknown`; it is read back
    with the same idempotency key, never treated as "not executed".
  - The four visible modes.
- **Compatibility.** Within major version 1 every change is additive.
  `config/release/v1.contract.lock.json` records the last published capabilities, roles,
  entitlements, endpoints (method and path), states and modes. Removing or moving any of them
  fails the check.
- **Acceptance.** Each criterion names an npm script or a manual gate. A criterion marked
  `passed` needs evidence.

## Commands

```bash
npm run check:release-contract                      # schema, claims, routes, states, prices, lock
node scripts/check-release-contract.js --release    # also: version 1.0.0 and all criteria passed
node scripts/check-release-contract.js --digest     # SHA-256 of the file bytes, pinned by the console
node scripts/check-release-contract.js --write-lock # after an intended additive change
```

## Sync with the tenant console

The console keeps a byte-identical copy of the contract and pins its digest. Its contract test
fails when the copy, the pin or the CET source differ. The console never edits its copy: a
change starts here, and the console takes the new file and digest.

## Release rule

The version bump to 1.0.0 is the last change. `--release` must pass first: package version
1.0.0 and every acceptance criterion `passed` with evidence.

## Evidence-Readiness result of a case

`GET /api/workbench/cases/:caseId/evidence-readiness` returns `{ result, markdown }` for a case
the caller may see. The `mode` parameter takes `synthetic` or `internal_test`; any other value
falls back to `internal_test`. `src/evidence-readiness.js` builds the result only from the
stored case file and checks it against the schema before returning it. The result contains:

- **State.** Lifecycle, last secured step and target state.
- **Evidence.** Present items with origin and reliability, missing items, and contradictions.
  Missing items are readiness gaps plus every closure criterion without evidence.
- **Blocker.** The blocker class with a readable label.
- **Next action.** The primary next action with a readable function name. A review day is marked
  `proposed` (by blocker class) or `named` (by a person). It is never shown as a deadline.
- **Aging.** Open and idle days, and whether the review day is overdue.
- **Meetings.** Decisions and open assumptions.
- **Closure.** Readiness for closure, which requires every criterion to be backed by evidence.
- **History and audit.** Lifecycle history with reasons, the case state digest and the turn.
- **Internal recommendation.** One value, for the team that runs a readiness check:
  - `kill` when there is neither a task nor evidence;
  - `pivot` when the evidence contradicts itself or no responsibility is named;
  - `park` when the case is closed, or waits outside the team without an overdue review day;
  - `continue` otherwise.
- **Commercial boundary.** Fixed: no legal advice, no approval, no promise, price and offer null.

The result never contains internal role ids, tenant ids or case ids. A `ROLE_*` id becomes the
label of the most specific product role in the contract. Tenant and case appear only as
pseudonymous references.

## Release gates (state of the release candidate)

The contract records each gate's result with its evidence:

- **passed:**
  - CET unit and integration tests, TDD matrix, OpenAPI audit, generated files, security audit and the release contract (all through `release:check` in Maintenance CI);
  - the Evidence-Readiness export and the synthetic scenarios A and B (`tests/v1-e2e-scenarios.test.js`);
  - the tenant console check (`npm run check`, `npm test`, contract sync against CET main, `npm run readiness:v1` with all 14 items backed).
- **open:**
  - `conversation_uat`: it needs a deployed release;
  - `sonar_zero_findings`: CET main and every v1 pull request in both repositories have 0 open findings, but the console's main-branch analysis does not run in SonarCloud yet.

The new console capabilities (entitlement activation, drift view, guided onboarding) are recorded at the level `code_merged`. The Evidence-Readiness export is also at `code_merged`, not deployed. `node scripts/check-release-contract.js --release` therefore still fails: version 1.0.0 and the two open gates. The 1.0.0 bump follows only once both are passed.
