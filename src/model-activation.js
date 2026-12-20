'use strict';

// Model activation (RFP AI-006): a change of the model configuration (provider, model, phase
// models) must not change the routing behaviour unnoticed. Each configuration is identified by a
// fingerprint; it counts as activated only after an approval that cites a passed server-side
// regression run against the released reference cases (src/model-regression.js). The
// case version stamp records whether a case ran on an approved configuration, and with
// CET_MODEL_ACTIVATION_STRICT=true a configuration without approval makes no model call at all.
// The last approved configuration stays named as the baseline to return to.

const crypto = require('node:crypto');
const { MoleculerError } = require('moleculer').Errors;

// The model each phase actually runs on: the code defaults of src/llm-phases.js with the
// LLM_PHASE_MODELS overrides applied. A change of a default in code is a model change too and
// needs its own approval (user decision 2026-12-17); before, only the override string counted.
function effectivePhases(env = process.env) {
  const phases = require('./llm-phases');
  const provider = (env.LLM_PROVIDER || 'gemini').trim().toLowerCase();
  const named = String(env.LLM_PHASE_MODELS || '')
    .split(',')
    .map((entry) => entry.split('=')[0].trim())
    .filter(Boolean);
  const names = [...new Set([...Object.keys(phases.DEFAULTS[provider] || {}), ...named])].sort(
    (a, b) => a.localeCompare(b)
  );
  return Object.fromEntries(
    names.map((name) => {
      const { model = '', thinking = '' } = phases.phaseSettings(name, env);
      return [name, `${model || ''}:${thinking || ''}`];
    })
  );
}

function modelConfig(env = process.env) {
  return {
    provider: (env.LLM_PROVIDER || 'gemini').trim().toLowerCase(),
    model: (env.WORKBENCH_LLM_MODEL || env.LLM_MODEL || env.GEMINI_MODEL || '').trim(),
    phaseModels: (env.LLM_PHASE_MODELS || '').trim(),
    phases: effectivePhases(env),
  };
}

function fingerprint(config) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([config.provider, config.model, config.phaseModels, config.phases]))
    .digest('hex')
    .slice(0, 16);
}

// The approvals known to this process; null until the activation service has loaded them.
let approvals = null;

function setApprovals(list) {
  approvals = Array.isArray(list)
    ? list.toSorted((a, b) => String(a.approvedAt).localeCompare(String(b.approvedAt)))
    : null;
}

function status(env = process.env) {
  const config = modelConfig(env);
  const current = fingerprint(config);
  const approval = approvals?.findLast((row) => row.fingerprint === current) || null;
  return {
    fingerprint: current,
    config,
    loaded: approvals !== null,
    approved: Boolean(approval),
    approval,
    // The configuration to return to when a new one fails its gate run.
    baseline: approvals?.findLast((row) => row.fingerprint !== current) || approval || null,
  };
}

// The stamp value for a case: approved, unapproved, or unknown before the approvals are loaded.
function activationState(env = process.env) {
  const current = status(env);
  if (!current.loaded) return 'unknown';
  return current.approved ? 'approved' : 'unapproved';
}

const minCases = (env = process.env) =>
  Math.max(1, Number(env.CET_MODEL_ACTIVATION_MIN_CASES) || 5);

// Why an approval request is not acceptable; empty when it is. The run is the stored server-side
// regression run the request cites (src/model-regression.js), never a result the approver states.
function approvalProblems({ fingerprint: requested, run, reason }, env = process.env) {
  const problems = [];
  const current = status(env).fingerprint;
  if (requested !== current)
    problems.push(
      `Fingerabdruck ${requested || '(leer)'} ist nicht die aktive Konfiguration ${current}.`
    );
  if (!run) problems.push('Der genannte Regressionslauf ist nicht gespeichert.');
  else {
    if (run.fingerprint !== current)
      problems.push(`Der Regressionslauf gilt für die Konfiguration ${run.fingerprint}.`);
    if (run.passed !== true) problems.push('Der Regressionslauf ist nicht bestanden.');
    const cases = Number(run.summary?.cases);
    if (!Number.isFinite(cases) || cases < minCases(env))
      problems.push(`Der Regressionslauf umfasst weniger als ${minCases(env)} Referenzfälle.`);
  }
  if (String(reason || '').trim().length < 10) problems.push('Die Begründung fehlt.');
  return problems;
}

const truthy = (value) => ['1', 'true', 'on', 'yes'].includes(String(value || '').toLowerCase());

// Strict mode: no model call with a configuration that has no approval. Before the approvals are
// loaded (start-up, tests) nothing is refused.
function assertActivated(env = process.env, { regression = false } = {}) {
  if (!truthy(env.CET_MODEL_ACTIVATION_STRICT) || regression) return;
  const current = status(env);
  if (!current.loaded || current.approved) return;
  throw new MoleculerError(
    'The model configuration has no approval from a passed regression run.',
    403,
    'MODEL_NOT_APPROVED',
    { fingerprint: current.fingerprint, baseline: current.baseline?.config || null }
  );
}

// Error rates per case class (RFP AI-005) over the stored regression runs: the population is the
// runs (optionally of one configuration), the metric is the share of runs in which a reference
// case did not meet its expected behaviour, and every failed run is named, so each figure traces
// back to its stored run, the reference case and the failure it recorded.
function errorRates(runs, { fingerprint: only } = {}) {
  const population = (Array.isArray(runs) ? runs : []).filter(
    (run) => run?.type === 'model_regression_run' && (!only || run.fingerprint === only)
  );
  // ISO timestamps order by code point; the explicit compare states that.
  const times = population
    .map((run) => run.at)
    .filter(Boolean)
    .sort((a, b) => (a < b ? -1 : Number(a > b)));
  const classes = new Map();
  for (const run of population)
    for (const item of Array.isArray(run.cases) ? run.cases : []) {
      const row = classes.get(item.id) || {
        caseId: item.id,
        category: item.category || item.id,
        runs: 0,
        failed: 0,
        zeroTolerance: 0,
        failures: {},
        failedRuns: [],
      };
      row.runs += 1;
      if (item.passed !== true) {
        row.failed += 1;
        row.failedRuns.push(run.runId);
        for (const reason of item.failures || [])
          row.failures[reason] = (row.failures[reason] || 0) + 1;
      }
      row.zeroTolerance += (item.zeroTolerance || []).length;
      classes.set(item.id, row);
    }
  const rows = [...classes.values()].map((row) => ({
    ...row,
    errorRate: row.runs ? Math.round((1000 * row.failed) / row.runs) / 1000 : null,
  }));
  return {
    metric:
      'Fehlerrate je Fallklasse = Läufe, in denen der Referenzfall sein erwartetes Verhalten verfehlt, geteilt durch alle Läufe dieses Falls',
    population: {
      runs: population.length,
      caseExecutions: rows.reduce((sum, row) => sum + row.runs, 0),
      fingerprints: [...new Set(population.map((run) => run.fingerprint))],
      references: [...new Set(population.map((run) => run.reference).filter(Boolean))],
      from: times[0] || null,
      to: times.at(-1) || null,
    },
    classes: rows,
  };
}

module.exports = {
  activationState,
  approvalProblems,
  assertActivated,
  errorRates,
  fingerprint,
  modelConfig,
  setApprovals,
  status,
};
