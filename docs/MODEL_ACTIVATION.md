# Model activation

A change of the model configuration must not change the routing behaviour unnoticed (RFP AI-006).
The configuration is the provider, the model and the phase models (`LLM_PROVIDER`, `LLM_MODEL` or
`WORKBENCH_LLM_MODEL`, `LLM_PHASE_MODELS`). It is identified by a fingerprint.

## Flow

1. Change the configuration and restart. On start CET logs a warning and emits the governance
   event `model_activation_unapproved` when the configuration has no approval.
2. A platform administrator (`ROLE_ADMIN` or `ROLE_UTILITY_HQ`) starts the server-side regression
   run: `POST /api/model-activation/runs`. CET runs the released synthetic reference set
   (`src/model-regression-cases.json`: clear routing, low confidence, owner gap, missing context,
   contradictory evidence, correlation miss) with the active configuration, classifies each case as
   a first turn would (case state, organisation model route) and checks its expectations and the
   zero-tolerance events (invented owner, silently completed context). Each case is compared with
   the last passed run of the baseline configuration; every change is listed, also one in an
   alternative route only. The run is stored (`GET /api/model-activation/runs`,
   `GET /api/model-activation/runs/:runId`). In strict mode only these marked regression calls
   may run on the unapproved configuration.
3. If the run passed, the administrator approves it: `POST /api/model-activation/approve` with
   `fingerprint` (from `GET /api/model-activation`), `runId` (the stored run) and `reason`. CET
   refuses an approval for another fingerprint, an unknown or failed run, a run of another
   configuration, or one with fewer than `CET_MODEL_ACTIVATION_MIN_CASES` cases (default 5). A gate
   result stated in the request is no longer accepted.
4. If the run fails, return to the baseline: `GET /api/model-activation` names the last approved
   configuration (`baseline.config`).

## Effect

- Every case's version stamp carries `modelActivation`: `approved`, `unapproved`, or `unknown`
  before the approvals are loaded.
- With `CET_MODEL_ACTIVATION_STRICT=true` no model call runs on an unapproved configuration
  (`MODEL_NOT_APPROVED`). This is the intended setting for production data.
- Approvals are kept with fingerprint, configuration, the cited run, reason, approver and time;
  earlier approvals stay.
