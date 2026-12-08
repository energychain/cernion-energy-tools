# Model activation

A change of the model configuration must not change the routing behaviour unnoticed (RFP AI-006).
The configuration is the provider, the model and the phase models (`LLM_PROVIDER`, `LLM_MODEL` or
`WORKBENCH_LLM_MODEL`, `LLM_PHASE_MODELS`). It is identified by a fingerprint.

## Flow

1. Change the configuration and restart. On start CET logs a warning and emits the governance
   event `model_activation_unapproved` when the configuration has no approval.
2. Run the reference gate against the released reference cases, with the baseline of the last
   approved configuration:
   `node scripts/rfp-reference-gate.js --cases <cases.json> --out <dir> --baseline <result.json>`.
   The result's `gate` holds `pass`, `regressions`, `baselineCompared`, `cases` and `runId`.
   The cases cover routing and safety behaviour, not only reachability.
3. If the run passes, a platform administrator (`ROLE_ADMIN` or `ROLE_UTILITY_HQ`) approves it:
   `POST /api/model-activation/approve` with `fingerprint` (from `GET /api/model-activation`),
   `gate` (the run's `gate` object) and `reason`. CET refuses an approval for another fingerprint,
   a failed run, a run without a baseline, or one with fewer than
   `CET_MODEL_ACTIVATION_MIN_CASES` cases (default 5).
4. If the run fails, return to the baseline: `GET /api/model-activation` names the last approved
   configuration (`baseline.config`).

## Effect

- Every case's version stamp carries `modelActivation`: `approved`, `unapproved`, or `unknown`
  before the approvals are loaded.
- With `CET_MODEL_ACTIVATION_STRICT=true` no model call runs on an unapproved configuration
  (`MODEL_NOT_APPROVED`). This is the intended setting for production data.
- Approvals are kept with fingerprint, configuration, gate summary, reason, approver and time;
  earlier approvals stay.
