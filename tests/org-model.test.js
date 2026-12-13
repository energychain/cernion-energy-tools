'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ServiceBroker } = require('moleculer');
const { normalizeModel, resolve, gaps, ignoredFields } = require('../src/org-model');

const MODEL = {
  assignments: [
    {
      id: 'mdm-main',
      processFamily: 'Messwertprüfung',
      function: 'Messdatenmanagement',
      kind: 'main',
      rights: ['responsible', 'execute', 'evidence'],
      escalation: 'Leitung Netzwirtschaft',
      allowedActions: ['Ersatzwert anfordern'],
    },
    {
      id: 'mdm-deputy',
      processFamily: 'Messwertprüfung',
      function: 'Netzbilanzierung',
      kind: 'deputy',
    },
    {
      id: 'it-competence',
      processFamily: 'Messwertprüfung',
      competence: 'Importadapter',
      function: 'IT-Betrieb',
      kind: 'competence',
      rights: ['consult'],
      provider: 'external_service',
    },
    {
      id: 'mdm-msb',
      processFamily: 'Messwertprüfung',
      marketRole: 'MSB',
      function: 'Messstellenbetrieb',
      kind: 'main',
      escalation: 'Leitung Messwesen',
      validFrom: '2027-01-01',
    },
  ],
  absences: [{ function: 'Messdatenmanagement', from: '2026-12-20', to: '2027-01-05' }],
};

describe('organisation model logic', () => {
  const model = normalizeModel(MODEL);

  it('keeps main responsibility, deputies and competence apart, with rights and provider', () => {
    const found = resolve(
      model,
      { processFamily: 'messwertprüfung', competence: 'Importadapter' },
      '2026-12-01'
    );
    expect(found.primary).toMatchObject({ function: 'Messdatenmanagement', absent: false });
    expect(found.primary.rights).toEqual(['responsible', 'execute', 'evidence']);
    expect(found.acting).toMatchObject({ function: 'Messdatenmanagement', as: 'main' });
    expect(found.deputies.map((row) => row.function)).toEqual(['Netzbilanzierung']);
    expect(found.competences).toEqual([
      expect.objectContaining({
        function: 'IT-Betrieb',
        provider: 'external_service',
        rights: ['consult'],
      }),
    ]);
    expect(found.escalation).toBe('Leitung Netzwirtschaft');
    expect(found.gaps).toEqual([]);
  });

  it('hands over to the deputy during an absence and follows validity periods', () => {
    const absent = resolve(model, { processFamily: 'Messwertprüfung' }, '2026-12-24');
    expect(absent.primary.absent).toBe(true);
    expect(absent.acting).toMatchObject({ function: 'Netzbilanzierung', as: 'deputy' });
    const msbBefore = resolve(
      model,
      { processFamily: 'Messwertprüfung', marketRole: 'MSB' },
      '2026-12-01'
    );
    expect(msbBefore.primary.function).toBe('Messdatenmanagement');
    const msbAfter = resolve(
      model,
      { processFamily: 'Messwertprüfung', marketRole: 'MSB' },
      '2027-02-01'
    );
    expect(msbAfter.primary.function).toBe('Messstellenbetrieb');
  });

  it('names gaps instead of inventing a responsibility', () => {
    const found = resolve(model, { processFamily: 'Abschlagsänderung' }, '2026-12-01');
    expect(found.primary).toBeNull();
    expect(found.gaps).toEqual(['owner_gap', 'deputy_gap', 'escalation_gap']);
    const report = gaps(
      normalizeModel({
        assignments: [{ processFamily: 'Abrechnung', function: 'Abrechnung', kind: 'deputy' }],
      })
    );
    expect(report.totals).toMatchObject({ scopes: 1, ownerGaps: 1 });
  });

  it('keeps the access role of a function and rejects a malformed one (FR-GAT-003)', () => {
    const model = normalizeModel({
      assignments: [
        { processFamily: 'P', function: 'F', kind: 'main', accessRole: 'ROLE_FACHFREIGABE' },
      ],
    });
    expect(resolve(model, { processFamily: 'P' }).primary.accessRole).toBe('ROLE_FACHFREIGABE');
    expect(() =>
      normalizeModel({ assignments: [{ processFamily: 'P', function: 'F', accessRole: 'admin' }] })
    ).toThrow(/accessRole/);
  });

  it('keeps a tenant escalation policy and rejects a malformed one (FR-GAT-002)', () => {
    const model = normalizeModel({
      assignments: [{ processFamily: 'P', function: 'F', kind: 'main' }],
      escalationPolicy: { role: 'ROLE_TENANT_ADMIN', maxLevels: 1 },
    });
    expect(resolve(model, { processFamily: 'P' }).escalationPolicy).toEqual({
      role: 'ROLE_TENANT_ADMIN',
      maxLevels: 1,
    });
    expect(() => normalizeModel({ escalationPolicy: { role: 'admin' } })).toThrow(/escalation/);
    expect(() => normalizeModel({ escalationPolicy: { maxLevels: 11 } })).toThrow(/maxLevels/);
  });

  it('rejects invalid models', () => {
    expect(() => normalizeModel({ assignments: [{ processFamily: 'X' }] })).toThrow(
      'function fehlt'
    );
    expect(() =>
      normalizeModel({ assignments: [{ processFamily: 'X', function: 'Y', rights: ['own'] }] })
    ).toThrow('rights unbekannt');
    expect(() =>
      normalizeModel({
        assignments: [
          { processFamily: 'X', function: 'Y', validFrom: '2027-01-02', validTo: '2027-01-01' },
        ],
      })
    ).toThrow('liegt nach');
  });
});

describe('org-model service', () => {
  let broker;
  let dir;
  const hitlItems = [];
  const meta = (roles = ['ROLE_TENANT_ADMIN'], tenantId = 'tenant-a') => ({
    apiToken: { id: 'actor-a', tenantId, roles, sensitivityFlags: [] },
  });
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-org-model-'));
    process.env.ORG_MODEL_DB_PATH = path.join(dir, 'org');
    broker = new ServiceBroker({ logger: false, transporter: null });
    broker.createService(require('../services/org-model.service'));
    // Stub of the HITL service: governance items in memory (synthetic).
    broker.createService({
      name: 'hitl',
      actions: {
        list(ctx) {
          return { items: hitlItems.filter((item) => item.kind === ctx.params.kind) };
        },
        create(ctx) {
          const item = { id: `item-${hitlItems.length + 1}`, status: 'pending', ...ctx.params };
          hitlItems.push(item);
          return { success: true, item };
        },
      },
    });
    await broker.start();
  });
  afterAll(async () => {
    await broker.stop();
    delete process.env.ORG_MODEL_DB_PATH;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('versions every save, rolls back as a new version and answers per point in time', async () => {
    const call = (action, params, m = meta()) =>
      broker.call(`org-model.${action}`, params, { meta: m });
    expect((await call('resolve', { processFamily: 'Messwertprüfung' })).gaps).toContain(
      'owner_gap'
    );
    await expect(
      call('save', { model: MODEL, reason: 'x' }, meta(['ROLE_USER']))
    ).rejects.toMatchObject({ code: 403 });
    const first = await call('save', { model: MODEL, reason: 'Erstes Modell' });
    expect(first).toMatchObject({ version: 1, counts: { assignments: 4, absences: 1 } });
    const afterFirst = new Date().toISOString();
    await new Promise((done) => setTimeout(done, 5));
    const second = await call('save', { model: { assignments: [] }, reason: 'Reorganisation' });
    expect(second.version).toBe(2);
    expect((await call('resolve', { processFamily: 'Messwertprüfung' })).gaps).toContain(
      'owner_gap'
    );
    const past = await call('resolve', { processFamily: 'Messwertprüfung', at: afterFirst });
    expect(past).toMatchObject({ version: 1, primary: { function: 'Messdatenmanagement' } });
    const restored = await call('rollback', { version: 1, reason: 'Reorganisation verschoben' });
    expect(restored).toMatchObject({ version: 3, basedOn: 1 });
    expect((await call('current', {})).model.assignments).toHaveLength(4);
    expect((await call('versions', {})).versions.map((row) => row.reason)).toEqual([
      'Erstes Modell',
      'Reorganisation',
      'Reorganisation verschoben',
    ]);
    expect((await call('current', {}, meta(['ROLE_USER'], 'tenant-b'))).version).toBe(0);
    const required = await call('gates', {
      processFamily: 'Messwertprüfung',
      signals: { externalCommunication: true },
    });
    expect(required.gates).toEqual([
      expect.objectContaining({
        kind: 'external_communication',
        escalation: 'Leitung Netzwirtschaft',
      }),
    ]);
    await expect(call('save', { model: MODEL, reason: ' ' })).rejects.toMatchObject({ code: 422 });
  });

  it('leaves person data such as handling times out and reports the attempt (FR-ROU-006)', async () => {
    const m = meta(['ROLE_TENANT_ADMIN'], 'tenant-e');
    const reported = jest
      .spyOn(require('../src/security-events'), 'recordGovernanceEvent')
      .mockReturnValue(null);
    const withPersonTimes = {
      ...MODEL,
      handlingTimes: { 'person-1': 42 },
      assignments: MODEL.assignments.map((row, index) =>
        index ? row : { ...row, capacity: 3, avgHandlingMinutesPerPerson: 17 }
      ),
    };
    const saved = await broker.call(
      'org-model.save',
      { model: withPersonTimes, reason: 'Import mit Zusatzfeldern' },
      { meta: m }
    );
    expect(saved.ignoredFields).toEqual([
      'handlingTimes',
      'assignments.avgHandlingMinutesPerPerson',
    ]);
    const current = await broker.call('org-model.current', {}, { meta: m });
    expect(JSON.stringify(current.model)).not.toMatch(/handling/iu);
    expect(current.model.assignments[0].capacity).toBe(3);
    const clean = await broker.call(
      'org-model.save',
      { model: MODEL, reason: 'Sauber' },
      { meta: m }
    );
    expect(clean.ignoredFields).toBeUndefined();
    expect(reported).toHaveBeenCalledTimes(1);
    reported.mockRestore();
    expect(ignoredFields({ absences: [{ function: 'X', from: '2026-01-01', rating: 2 }] })).toEqual(
      ['absences.rating']
    );
  });

  it('each required gate of a case gets its own human review, once (FR-GAT-001)', async () => {
    const m = meta(['ROLE_TENANT_ADMIN'], 'tenant-d');
    const call = (action, params) => broker.call(`org-model.${action}`, params, { meta: m });
    await call('save', { model: MODEL, reason: 'Modell v1' });
    const params = {
      processFamily: 'Messwertprüfung',
      signals: { externalCommunication: true },
      caseId: 'case-syn-1',
      openReviews: true,
    };
    const first = await call('gates', params);
    expect(first.released).toBe(false);
    expect(first.gates[0].review).toMatchObject({ status: 'pending', role: 'ROLE_PROCESS_OWNER' });
    expect(hitlItems[0]).toMatchObject({
      kind: 'review-gate',
      governance: true,
      payload: {
        caseId: 'case-syn-1',
        gate: 'external_communication',
        ruleVersion: 'org-model v1',
      },
    });
    await call('gates', params);
    expect(hitlItems).toHaveLength(1);
    hitlItems[0].status = 'approved';
    expect((await call('gates', { ...params, openReviews: false })).released).toBe(true);
  });

  it('a draft version stays out of routing until a manager releases it (FR-ORG-001)', async () => {
    const m = meta(['ROLE_TENANT_ADMIN'], 'tenant-c');
    const call = (action, params, mm = m) =>
      broker.call(`org-model.${action}`, params, { meta: mm });
    const released = await call('save', { model: MODEL, reason: 'Modell v1' });
    expect(released.release).toMatchObject({ status: 'released', releasedBy: 'actor-a' });
    const draft = await call('save', {
      model: { assignments: [] },
      reason: 'Entwurf Reorganisation',
      draft: true,
    });
    expect(draft.release.status).toBe('draft');
    // The draft is not in force: routing and the current model still use v1.
    expect((await call('current', {})).version).toBe(1);
    expect((await call('resolve', { processFamily: 'Messwertprüfung' })).version).toBe(1);
    await expect(
      call('release', { version: 2, reason: 'ok' }, meta(['ROLE_USER'], 'tenant-c'))
    ).rejects.toMatchObject({ code: 403 });
    const done = await call('release', { version: 2, reason: 'Fachlich abgenommen' });
    expect(done.release).toMatchObject({ status: 'released', reason: 'Fachlich abgenommen' });
    expect((await call('current', {})).version).toBe(2);
    await expect(call('release', { version: 2, reason: 'nochmal' })).rejects.toMatchObject({
      code: 409,
    });
    expect((await call('versions', {})).versions.map((row) => row.release.status)).toEqual([
      'released',
      'released',
    ]);
  });
});
