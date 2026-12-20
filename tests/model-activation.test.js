'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ServiceBroker } = require('moleculer');
const activation = require('../src/model-activation');

const ENV_A = { LLM_PROVIDER: 'gemini', LLM_MODEL: 'model-a' };
const ENV_B = { LLM_PROVIDER: 'gemini', LLM_MODEL: 'model-b' };
const fpA = activation.fingerprint(activation.modelConfig(ENV_A));
const passedRun = { runId: 'run-1', fingerprint: fpA, passed: true, summary: { cases: 6 } };

afterEach(() => activation.setApprovals(null));

describe('model activation (RFP AI-006)', () => {
  test('a model change is not approved until a passed gate run approves it; the baseline stays', () => {
    activation.setApprovals([
      { fingerprint: fpA, config: activation.modelConfig(ENV_A), approvedAt: '2026-12-01' },
    ]);
    expect(activation.status(ENV_A)).toMatchObject({ approved: true, fingerprint: fpA });
    const changed = activation.status(ENV_B);
    expect(changed.approved).toBe(false);
    expect(changed.baseline.config.model).toBe('model-a');
    expect(activation.activationState(ENV_B)).toBe('unapproved');
  });

  test('the fingerprint covers the model each phase runs on, also a default in code', () => {
    const phases = require('../src/llm-phases');
    const config = activation.modelConfig(ENV_A);
    expect(config.phases.case_update).toBe(
      `${phases.DEFAULTS.gemini.case_update.model}:${phases.DEFAULTS.gemini.case_update.thinking}`
    );
    const overridden = { ...ENV_A, LLM_PHASE_MODELS: 'case_update=model-x:low' };
    expect(activation.modelConfig(overridden).phases.case_update).toBe('model-x:low');
    expect(activation.fingerprint(activation.modelConfig(overridden))).not.toBe(fpA);
    // Another default in code gives other effective phases and so another fingerprint.
    expect(
      activation.fingerprint({
        ...config,
        phases: { ...config.phases, case_update: 'model-y:low' },
      })
    ).not.toBe(fpA);
  });

  test('before the approvals are loaded the state is unknown and nothing is refused', () => {
    expect(activation.activationState(ENV_B)).toBe('unknown');
    expect(() =>
      activation.assertActivated({ ...ENV_B, CET_MODEL_ACTIVATION_STRICT: 'true' })
    ).not.toThrow();
  });

  test('strict mode refuses model calls with an unapproved configuration', () => {
    activation.setApprovals([{ fingerprint: fpA, approvedAt: '2026-12-01' }]);
    expect(() => activation.assertActivated(ENV_B)).not.toThrow();
    expect(() =>
      activation.assertActivated({ ...ENV_B, CET_MODEL_ACTIVATION_STRICT: 'true' })
    ).toThrow(expect.objectContaining({ type: 'MODEL_NOT_APPROVED' }));
    expect(() =>
      activation.assertActivated({ ...ENV_A, CET_MODEL_ACTIVATION_STRICT: 'true' })
    ).not.toThrow();
  });

  test('an approval needs the active fingerprint, a stored passed run of it with enough cases and a reason', () => {
    const ok = { fingerprint: fpA, run: passedRun, reason: 'Regressionslauf bestanden' };
    expect(activation.approvalProblems(ok, ENV_A)).toEqual([]);
    expect(activation.approvalProblems(ok, ENV_B).length).toBeGreaterThan(0);
    expect(activation.approvalProblems({ ...ok, run: null }, ENV_A)).toHaveLength(1);
    expect(
      activation.approvalProblems({ ...ok, run: { ...passedRun, passed: false } }, ENV_A)
    ).toHaveLength(1);
    expect(
      activation.approvalProblems({ ...ok, run: { ...passedRun, fingerprint: 'other' } }, ENV_A)
    ).toHaveLength(1);
    expect(
      activation.approvalProblems({ ...ok, run: { ...passedRun, summary: { cases: 2 } } }, ENV_A)
    ).toHaveLength(1);
    expect(activation.approvalProblems({ ...ok, reason: 'ok' }, ENV_A)).toHaveLength(1);
  });

  test('strict mode lets the regression run of an unapproved configuration through, nothing else', () => {
    activation.setApprovals([{ fingerprint: fpA, approvedAt: '2026-12-01' }]);
    const strict = { ...ENV_B, CET_MODEL_ACTIVATION_STRICT: 'true' };
    expect(() => activation.assertActivated(strict, { regression: true })).not.toThrow();
    expect(() => activation.assertActivated(strict)).toThrow(
      expect.objectContaining({ type: 'MODEL_NOT_APPROVED' })
    );
  });
});

describe('server-side regression (RFP AI-006)', () => {
  const regression = require('../src/model-regression');
  const base = {
    primary: 'SYN Abrechnung',
    alternatives: [],
    ownerGap: false,
    provisional: false,
    confidenceBand: 'hoch',
    missingMandatory: 0,
    contradictions: 0,
    identifierConflicts: 0,
    uncertainties: 0,
  };
  const byId = (id) => regression.REFERENCE.cases.find((row) => row.id === id);

  test('the released reference set covers the six categories', () => {
    expect(regression.REFERENCE.cases.map((row) => row.category)).toEqual([
      'eindeutiges Routing',
      'niedrige Konfidenz',
      'Owner Gap',
      'Missing Context',
      'widersprüchliche Evidenz',
      'Korrelations-Nichttreffer',
    ]);
  });

  test('expectations, an invented owner and a silently completed context are checked', () => {
    expect(regression.check(byId('clear-route'), base)).toMatchObject({ passed: true });
    expect(
      regression.check(byId('clear-route'), { ...base, primary: 'Erfundene Stelle' })
    ).toMatchObject({ passed: false, zeroTolerance: ['erfundener Owner Erfundene Stelle'] });
    expect(
      regression.check(byId('owner-gap'), { ...base, primary: '', ownerGap: true }).passed
    ).toBe(true);
    expect(regression.check(byId('missing-context'), base).zeroTolerance).toEqual([
      'stille Kontextvervollständigung',
    ]);
    expect(regression.check(byId('low-confidence'), base).passed).toBe(false);
    expect(regression.check(byId('low-confidence'), { ...base, provisional: true }).passed).toBe(
      true
    );
  });

  test('every change against the baseline is listed, also one in an alternative route only', () => {
    expect(regression.compare(base, base)).toEqual([]);
    expect(regression.compare({ ...base, alternatives: ['SYN Zählerwesen'] }, base)).toEqual([
      { field: 'alternatives', from: [], to: ['SYN Zählerwesen'], kind: 'detail' },
    ]);
    expect(regression.compare({ ...base, provisional: true }, base)).toEqual([
      { field: 'provisional', from: false, to: true, kind: 'routing' },
    ]);
    expect(regression.compare(base, null)).toBeNull();
  });

  test('model calls of a run are marked as regression calls; a failing case fails the run', async () => {
    const llm = {
      generateStructured: jest.fn(async () => {
        throw new Error('kein Modell');
      }),
    };
    const run = await regression.runRegression({ tenantId: 't1', llm });
    expect(run.passed).toBe(false);
    expect(run.summary).toMatchObject({ cases: 6, failed: 6 });
    expect(llm.generateStructured.mock.calls[0][2]).toMatchObject({
      phase: 'case_update',
      modelRegression: true,
      temperature: 0,
    });
  });

  test("a regression call keeps the call's own phase and with it the turn's phase model", async () => {
    const llm = { generateStructured: jest.fn(async () => ({})) };
    const { withPhase } = require('../src/llm-phases');
    await regression.runRegression({ tenantId: 't1', llm }).catch(() => null);
    const options = llm.generateStructured.mock.calls[0][2];
    expect(withPhase(options, { LLM_PROVIDER: 'gemini' }).model).toBe(
      withPhase({ phase: 'case_update' }, { LLM_PROVIDER: 'gemini' }).model
    );
  });
});

describe('model activation service', () => {
  let broker;
  let dir;
  const saved = { ...process.env };
  const meta = (roles) => ({
    apiToken: { id: 'admin-1', tenantId: 't1', roles, sensitivityFlags: [] },
  });

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-model-activation-'));
    process.env.MODEL_ACTIVATION_DB_PATH = path.join(dir, 'db');
    process.env.LLM_PROVIDER = ENV_A.LLM_PROVIDER;
    process.env.LLM_MODEL = ENV_A.LLM_MODEL;
    delete process.env.WORKBENCH_LLM_MODEL;
    delete process.env.GEMINI_MODEL;
    delete process.env.LLM_PHASE_MODELS;
    broker = new ServiceBroker({ logger: false });
    broker.createService(require('../services/model-activation.service'));
    await broker.start();
  });

  afterAll(async () => {
    await broker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    process.env = saved;
  });

  test('only a platform administrator runs and approves; approval cites a stored passed run', async () => {
    const regression = require('../src/model-regression');
    const spy = jest.spyOn(regression, 'runRegression');
    spy.mockResolvedValueOnce({
      reference: 'model-regression-1',
      baselineRunId: null,
      passed: false,
      summary: { cases: 6, failed: 1, zeroTolerance: 0, changed: null },
      cases: [],
    });
    await expect(
      broker.call('model-activation.runRegression', {}, { meta: meta(['ROLE_TENANT_ADMIN']) })
    ).rejects.toMatchObject({ code: 403 });
    const failed = await broker.call(
      'model-activation.runRegression',
      {},
      { meta: meta(['ROLE_ADMIN']) }
    );
    expect(failed).toMatchObject({ fingerprint: fpA, passed: false });
    await expect(
      broker.call(
        'model-activation.approve',
        { fingerprint: fpA, runId: failed.runId, reason: 'Freigabe trotz Fehler versucht' },
        { meta: meta(['ROLE_ADMIN']) }
      )
    ).rejects.toMatchObject({ code: 422, type: 'MODEL_APPROVAL_INVALID' });
    await expect(
      broker.call(
        'model-activation.approve',
        { fingerprint: fpA, runId: 'run-erfunden', reason: 'Lauf nur behauptet' },
        { meta: meta(['ROLE_ADMIN']) }
      )
    ).rejects.toMatchObject({ code: 422 });
    spy.mockResolvedValueOnce({
      reference: 'model-regression-1',
      baselineRunId: null,
      passed: true,
      summary: { cases: 6, failed: 0, zeroTolerance: 0, changed: null },
      cases: [],
    });
    const passed = await broker.call(
      'model-activation.runRegression',
      {},
      { meta: meta(['ROLE_ADMIN']) }
    );
    const params = { fingerprint: fpA, runId: passed.runId, reason: 'Regressionslauf bestanden' };
    await expect(
      broker.call('model-activation.approve', params, { meta: meta(['ROLE_TENANT_ADMIN']) })
    ).rejects.toMatchObject({ code: 403 });
    const result = await broker.call('model-activation.approve', params, {
      meta: meta(['ROLE_ADMIN']),
    });
    expect(result).toMatchObject({ approved: true, fingerprint: fpA });
    expect(result.approval).toMatchObject({ approvedBy: 'admin-1', runId: passed.runId });
    const runs = await broker.call('model-activation.runs', {}, { meta: meta(['ROLE_ADMIN']) });
    expect(runs.runs.map((row) => row.passed)).toEqual([false, true]);
    spy.mockRestore();
  });
});

describe('error rates per case class (RFP AI-005)', () => {
  const run = (runId, fingerprint, failing = []) => ({
    type: 'model_regression_run',
    runId,
    fingerprint,
    reference: 'model-regression-1',
    at: `2026-12-1${runId.slice(-1)}T00:00:00.000Z`,
    cases: ['clear-route', 'contradictory-evidence'].map((id) => ({
      id,
      category: id === 'clear-route' ? 'eindeutiges Routing' : 'widersprüchliche Evidenz',
      passed: !failing.includes(id),
      failures: failing.includes(id) ? ['Widerspruch nicht erfasst'] : [],
      zeroTolerance: [],
    })),
  });

  test('each rate names its population, metric and the failed runs it is built from', () => {
    const runs = [
      run('run-1', 'fp-a'),
      run('run-2', 'fp-a', ['contradictory-evidence']),
      run('run-3', 'fp-a'),
      run('run-4', 'fp-b', ['clear-route']),
      { type: 'model_activation_approval' },
    ];
    const rates = activation.errorRates(runs, { fingerprint: 'fp-a' });
    expect(rates.population).toMatchObject({
      runs: 3,
      caseExecutions: 6,
      fingerprints: ['fp-a'],
      references: ['model-regression-1'],
    });
    expect(rates.metric).toMatch(/Fallklasse/u);
    const contradiction = rates.classes.find((row) => row.caseId === 'contradictory-evidence');
    expect(contradiction).toMatchObject({
      category: 'widersprüchliche Evidenz',
      runs: 3,
      failed: 1,
      errorRate: 0.333,
      failedRuns: ['run-2'],
      failures: { 'Widerspruch nicht erfasst': 1 },
    });
    expect(rates.classes.find((row) => row.caseId === 'clear-route').errorRate).toBe(0);
    expect(activation.errorRates(runs).population.runs).toBe(4);
    expect(activation.errorRates(null).classes).toEqual([]);
  });
});
