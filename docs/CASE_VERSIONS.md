# Versions per case

Each case keeps the versions that shaped its turns in `caseState.versions` (RFP AI-002,
FR-ROU-007). A new entry is added at the turn in which any of them changes; `versionsAt(state,
turn)` returns the entry in force at a turn.

| Field | Meaning |
|---|---|
| `since` | Turn from which the entry applies. |
| `caseState` | Schema version of the case state. |
| `instructions` | Digest of the instruction set (case update, answer rules, review, authority, artefact prompts). |
| `taxonomy` | Version and source hash of the signal catalog used for routing. |
| `provider`, `model`, `phaseModels` | Configured model provider and models. |
| `trainingExclusion` | How the provider's exclusion from training is ensured (SEC-006). |
| `modelActivation` | Whether the model configuration had a reference gate approval (AI-006). |
| `orgModel` | Version of the organisation model that routed the case, or `nicht verwendet`. |
| `release` | Build fingerprint `cet-<version>-<commit>`. |

## Reconstruction

The release fingerprint names the commit. The prompts, rules and taxonomy of that commit are in
the repository history, and the `instructions` digest confirms that the prompts there are the
ones used. The organisation model version is read with
`GET /api/org-model/versions/:version`; versions are immutable.

## History

Later changes never replace earlier entries. Beyond 50 entries the first entry stays, and only
the middle is shortened; `omittedAfter` on the first entry counts the entries left out.
