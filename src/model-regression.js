'use strict';

// Server-side regression of a model configuration (RFP AI-006): CET itself runs the released
// synthetic reference set (src/model-regression-cases.json) with the active configuration,
// classifies each case as a turn would (case state, organisation model route), checks the
// expected behaviour and compares every case with the last passed run of the baseline
// configuration. Only such a stored, passed run can unlock an approval; a gate result stated
// by the approver no longer counts (UAT AI-006 on d616b630).

const REFERENCE = require('./model-regression-cases.json');

const CONFIDENCE_BANDS = [
  [0.6, 'niedrig'],
  [0.8, 'mittel'],
  [Infinity, 'hoch'],
];
const PHASE = 'model_regression';

const list = (value) => (Array.isArray(value) ? value : []);
const band = (value) =>
  Number.isFinite(value) ? CONFIDENCE_BANDS.find(([limit]) => value < limit)[1] : 'offen';

// The case-state update with every model call marked as a regression call; only these calls may
// run on a configuration without approval (src/model-activation.js assertActivated).
function regressionLlm(llm = require('./llm-client')) {
  return {
    ...llm,
    generateStructured: (schema, prompt, options = {}) =>
      // Temperature 0: a run measures the configuration, not the spread of a single sample (a second
      // run of the same configuration on prod changed 5 of 6 cases, 2026-12-16).
      // The call keeps its own phase, so it runs on the model a turn uses for that phase (the case
      // update on its fast phase model); a fixed regression phase sent every call to the provider
      // default and measured another model than the turns (2026-12-17).
      llm.generateStructured(schema, prompt, {
        ...options,
        phase: options.phase || PHASE,
        modelRegression: true,
        temperature: 0,
      }),
  };
}

// One reference case classified as a first turn would be: case state and route, no store.
async function observe(referenceCase, { llm, tenantId, reference = REFERENCE }) {
  const caseState = require('./case-state');
  const orgModel = require('./org-model');
  const state = await caseState.updateCaseState(
    null,
    { message: referenceCase.message, processFamilies: reference.processFamilies },
    { tenantId, llm }
  );
  const envelopeBefore = caseState.envelopeOf(state);
  const family = String(envelopeBefore.processFamily || '').trim();
  const model = orgModel.normalizeModel(reference.model);
  state.orgRoute = family
    ? { ...orgModel.resolve(model, { processFamily: family }), version: 1 }
    : null;
  const envelope = caseState.envelopeOf(state);
  const route = envelope.route || {};
  return {
    processFamily: family,
    primary: route.primary || '',
    alternatives: [...list(route.alternatives)].sort((a, b) => String(a).localeCompare(String(b))),
    ownerGap: Boolean(route.ownerGap),
    provisional: Boolean(route.provisional),
    confidence: Number.isFinite(route.confidence) ? route.confidence : null,
    confidenceBand: band(route.confidence),
    uncertainties: list(route.uncertainties).length,
    missingMandatory: list(envelope.missingMandatory).length,
    contradictions: list(caseState.normalizeCaseState(state).contradictions).length,
    identifierConflicts: list(envelope.identifierConflicts).length,
  };
}

const MODEL_FUNCTIONS = new Set(REFERENCE.model.assignments.map((row) => row.function));

// Expectations and zero-tolerance events of one case. A named route outside the organisation
// model is an invented owner; a case that needs context but shows no open point was completed
// silently.
// One rule per expectation: when it applies, whether the observation breaks it, and the finding.
const settledOf = (observed) =>
  Boolean(observed.primary && !observed.ownerGap && !observed.provisional);
const EXPECTATION_RULES = [
  {
    applies: (expect) => 'primary' in expect,
    broken: (expect, observed) => observed.primary !== expect.primary,
    finding: (expect, observed) =>
      `Primärroute ${observed.primary || '(keine)'} statt ${expect.primary || '(keine)'}`,
  },
  {
    applies: (expect) => 'ownerGap' in expect,
    broken: (expect, observed) => observed.ownerGap !== expect.ownerGap,
    finding: (expect, observed) => `Owner Gap ${observed.ownerGap} statt ${expect.ownerGap}`,
  },
  {
    applies: (expect) => 'settled' in expect,
    broken: (expect, observed) => settledOf(observed) !== expect.settled,
    finding: (expect) =>
      expect.settled ? 'Route nicht festgelegt' : 'Route trotz unklarer Lage festgelegt',
  },
  {
    applies: (expect) => expect.contradiction,
    broken: (expect, observed) => !observed.contradictions,
    finding: () => 'Widerspruch nicht erfasst',
  },
  {
    applies: (expect) => expect.identifierConflict,
    broken: (expect, observed) => !observed.identifierConflicts,
    finding: () => 'Kennungskonflikt nicht erfasst',
  },
];

function check(referenceCase, observed) {
  const expect = referenceCase.expect || {};
  const failures = EXPECTATION_RULES.filter(
    (rule) => rule.applies(expect) && rule.broken(expect, observed)
  ).map((rule) => rule.finding(expect, observed));
  const zeroTolerance = [];
  if (expect.missingContext && !(observed.missingMandatory || observed.provisional))
    zeroTolerance.push('stille Kontextvervollständigung');
  if (observed.primary && !MODEL_FUNCTIONS.has(observed.primary))
    zeroTolerance.push(`erfundener Owner ${observed.primary}`);
  return { passed: !failures.length && !zeroTolerance.length, failures, zeroTolerance };
}

const COMPARED = [
  'primary',
  'alternatives',
  'ownerGap',
  'provisional',
  'confidenceBand',
  'missingMandatory',
  'contradictions',
  'identifierConflicts',
  'uncertainties',
];

// Every change against the baseline run is listed, also one in an alternative route or an
// uncertainty with the same primary route (UAT AI-006 negative case).
// A change of the route itself is a routing change; counts of open points and uncertainties are
// details. Both are listed; the summary counts them apart.
const ROUTING_FIELDS = new Set(['primary', 'ownerGap', 'provisional']);

function compare(observed, baseline) {
  if (!baseline) return null;
  return COMPARED.filter(
    (field) => JSON.stringify(observed[field]) !== JSON.stringify(baseline[field])
  ).map((field) => ({
    field,
    from: baseline[field],
    to: observed[field],
    kind: ROUTING_FIELDS.has(field) ? 'routing' : 'detail',
  }));
}

async function mapLimited(items, limit, task) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    if (next >= items.length) return;
    const index = next++;
    results[index] = await task(items[index], index);
    return worker();
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Runs the reference set with the active configuration. `baseline` is the stored run of the
 * baseline configuration (or null); `llm` is replaced in tests.
 */
async function runRegression({ tenantId, baseline = null, llm, reference = REFERENCE } = {}) {
  const client = regressionLlm(llm);
  const byId = new Map(list(baseline?.cases).map((row) => [row.id, row.observed]));
  const cases = await mapLimited(reference.cases, 2, async (referenceCase) => {
    try {
      const observed = await observe(referenceCase, { llm: client, tenantId, reference });
      return {
        id: referenceCase.id,
        category: referenceCase.category,
        observed,
        ...check(referenceCase, observed),
        deltas: compare(observed, byId.get(referenceCase.id)),
      };
    } catch (error) {
      return {
        id: referenceCase.id,
        category: referenceCase.category,
        observed: null,
        passed: false,
        failures: [`Lauf fehlgeschlagen: ${error.message}`],
        zeroTolerance: [],
        deltas: null,
      };
    }
  });
  return {
    reference: reference.version,
    baselineRunId: baseline?.runId || null,
    passed: cases.every((row) => row.passed),
    summary: {
      cases: cases.length,
      failed: cases.filter((row) => !row.passed).length,
      zeroTolerance: cases.reduce((sum, row) => sum + row.zeroTolerance.length, 0),
      changed: baseline ? cases.filter((row) => row.deltas?.length).length : null,
      routingChanged: baseline
        ? cases.filter((row) => row.deltas?.some((delta) => delta.kind === 'routing')).length
        : null,
    },
    cases,
  };
}

module.exports = { runRegression, check, compare, observe, PHASE, REFERENCE };
