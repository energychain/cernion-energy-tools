'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ServiceBroker } = require('moleculer');
const activation = require('../src/model-activation');

const ENV_A = { LLM_PROVIDER: 'gemini', LLM_MODEL: 'model-a' };
const ENV_B = { LLM_PROVIDER: 'gemini', LLM_MODEL: 'model-b' };
const fpA = activation.fingerprint(activation.modelConfig(ENV_A));
const passedGate = { pass: true, baselineCompared: true, cases: 12 };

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

  test('an approval needs the active fingerprint, a passed baseline run with enough cases and a reason', () => {
    const ok = { fingerprint: fpA, gate: passedGate, reason: 'Referenzlauf bestanden' };
    expect(activation.approvalProblems(ok, ENV_A)).toEqual([]);
    expect(activation.approvalProblems(ok, ENV_B)).toHaveLength(1);
    expect(
      activation.approvalProblems({ ...ok, gate: { ...passedGate, pass: false } }, ENV_A)
    ).toHaveLength(1);
    expect(
      activation.approvalProblems(
        { ...ok, gate: { ...passedGate, baselineCompared: false } },
        ENV_A
      )
    ).toHaveLength(1);
    expect(
      activation.approvalProblems({ ...ok, gate: { ...passedGate, cases: 2 } }, ENV_A)
    ).toHaveLength(1);
    expect(activation.approvalProblems({ ...ok, reason: 'ok' }, ENV_A)).toHaveLength(1);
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

  test('only a platform administrator approves, and the approval is kept', async () => {
    const params = { fingerprint: fpA, gate: passedGate, reason: 'Referenzlauf bestanden' };
    await expect(
      broker.call('model-activation.approve', params, { meta: meta(['ROLE_TENANT_ADMIN']) })
    ).rejects.toMatchObject({ code: 403 });
    const result = await broker.call('model-activation.approve', params, {
      meta: meta(['ROLE_ADMIN']),
    });
    expect(result).toMatchObject({ approved: true, fingerprint: fpA });
    expect(result.approval).toMatchObject({
      approvedBy: 'admin-1',
      reason: 'Referenzlauf bestanden',
    });
    await expect(
      broker.call(
        'model-activation.approve',
        { ...params, gate: { ...passedGate, pass: false } },
        { meta: meta(['ROLE_ADMIN']) }
      )
    ).rejects.toMatchObject({ code: 422, type: 'MODEL_APPROVAL_INVALID' });
  });
});
