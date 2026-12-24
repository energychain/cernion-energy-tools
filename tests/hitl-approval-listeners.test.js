'use strict';

// HITL decisions arrive as emitted events. Moleculer 0.15 hands every event handler a Context, so
// these tests emit real events on a real broker and check that the decision takes effect, and that
// it takes effect only on the item that was requested, by the approving role, in its tenant.

jest.mock('../src/project-skill-validation', () => ({
  ...jest.requireActual('../src/project-skill-validation'),
  validateProjectSkill: jest.fn(async () => ({
    checks: [{ kind: 'automatic', passed: true }],
  })),
}));

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ServiceBroker } = require('moleculer');
const Hitl = require('../services/hitl.service');
const Nova = require('../services/nova.service');
const DatasourceCache = require('../services/datasource-cache.service');
const learning = require('../src/project-skill-learning');
const { projectSkills, save } = require('../src/project-skill-store');
const { createCaseBroker } = require('./helpers/case-linking-broker');

const person = (userId, roles = ['ROLE_ALPHA'], tenantId = 'tenant-a') => ({
  tenantId,
  authUser: { userId, tenantId, roles },
});
const admin = (tenantId = 'tenant-a') => person('admin-1', ['ROLE_TENANT_ADMIN'], tenantId);
const pause = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value || Date.now() > end) return value;
    await pause(20);
  }
}

describe('project skill approval on a real broker', () => {
  let app;
  let journal;

  const contextFor = (meta) => ({
    broker: app.broker,
    meta,
    params: {},
    call: (name, params, options = {}) =>
      app.broker.call(name, params, { ...options, meta: { ...meta, ...options.meta } }),
  });
  const owner = () => contextFor(person('creator-1'));
  const skillRow = async (skillId = 'sample') =>
    (await projectSkills(owner(), 'p1')).find((row) => row.skillId === skillId);
  const waitingSkill = (skillId = 'sample', tenantId = 'tenant-a') => ({
    skillId,
    title: 'Zeitraumsumme',
    intent: 'Zeitraumsumme',
    tenantId,
    projectId: 'p1',
    program: 'export default async function skill(){}',
    lifecycle: 'awaiting_approval',
    usage: { count: 0, corrections: 0 },
    validation: { checks: [{ kind: 'automatic', passed: true }] },
  });
  // A check as CET leaves it after automatic validation: waiting, with its approval item.
  async function requested(skillId = 'sample') {
    const ctx = owner();
    await save(ctx, waitingSkill(skillId), 'decided', 'automatic_validation_passed');
    const itemId = await learning.requestApproval(app.workbench, ctx, waitingSkill(skillId));
    expect(itemId).toEqual(expect.any(String));
    return itemId;
  }
  const resolved = (itemId, overrides = {}) => ({
    eventId: 'e1',
    itemId,
    tenantId: 'tenant-a',
    kind: 'project-skill-approval',
    status: 'approved',
    resolvedBy: 'admin-1',
    resolverRoles: ['ROLE_TENANT_ADMIN'],
    payload: { skillId: 'sample', projectId: 'p1' },
    ...overrides,
  });

  beforeEach(async () => {
    app = await createCaseBroker();
    journal = [];
    app.broker.createService({
      ...Hitl,
      settings: { ...Hitl.settings, dbPath: path.join(app.dir, 'hitl') },
    });
    app.broker.createService({
      name: 'project-file',
      actions: {
        get: (ctx) => {
          const tenantId = ctx.meta.authUser?.tenantId;
          if (ctx.params.projectId !== 'p1' || tenantId !== 'tenant-a')
            throw new Error('Project invisible');
          return { tenantId, projectId: 'p1', lifecycle: 'ready' };
        },
        ingestMutation: (ctx) => ctx.params.work(),
      },
    });
    app.broker.createService({
      name: 'project-manifest',
      actions: { get: () => ({ version: 1, timeRanges: [], entities: [] }) },
    });
    app.broker.createService({
      name: 'journal',
      actions: {
        append: (ctx) => {
          journal.push(ctx.params);
          return ctx.params;
        },
      },
    });
    await app.broker.start();
  });
  afterEach(async () => {
    await learning.stop(app.workbench);
    await app.cleanup();
  });

  test('the approving role approving the requested item activates the check', async () => {
    const itemId = await requested();
    expect(await skillRow()).toMatchObject({ lifecycle: 'awaiting_approval', hitlItemId: itemId });

    await app.call('hitl.approve', { id: itemId, comment: 'fachlich geprüft' }, admin());
    expect(await until(async () => (await skillRow()).lifecycle === 'active')).toBe(true);
    expect(await skillRow()).toMatchObject({ approvedBy: 'admin-1', reason: 'approved' });
    expect(journal.at(-1)).toMatchObject({ kind: 'decided' });
  });

  test('a rejection of the requested item retires the check', async () => {
    const itemId = await requested();
    await app.call('hitl.reject', { id: itemId, comment: 'nicht belastbar' }, admin());
    expect(await until(async () => (await skillRow()).lifecycle === 'retired')).toBe(true);
    expect((await skillRow()).reason).toBe('approval_rejected');
  });

  test('another role, another item or another tenant does not decide', async () => {
    const itemId = await requested();

    // HITL itself refuses the requested governance item to a person without the approving role.
    await expect(
      app.call('hitl.approve', { id: itemId, comment: 'ok' }, person('actor-b'))
    ).rejects.toMatchObject({ type: 'HITL_RESOLVER_ROLE_REQUIRED' });

    // A self-made item of the same kind naming the check, approved through the API, changes nothing.
    const { item } = await app.call(
      'hitl.create',
      { kind: 'project-skill-approval', payload: { skillId: 'sample', projectId: 'p1' } },
      person('actor-b')
    );
    await app.call('hitl.approve', { id: item.id, comment: 'ok' }, person('actor-b'));

    // Resolutions that name another role, another item or another tenant change nothing either.
    for (const forged of [
      { resolverRoles: ['ROLE_ALPHA'] },
      { resolverRoles: ['ROLE_ALPHA', 'full-access'] },
      { resolverRoles: undefined },
      { itemId: item.id },
      { itemId: undefined },
      { tenantId: 'tenant-b' },
      { resolvedBy: null },
    ])
      void app.broker.emit('hitl.item.resolved', resolved(itemId, forged));
    await pause();
    expect(await skillRow()).toMatchObject({ lifecycle: 'awaiting_approval', hitlItemId: itemId });

    // The requested item, approved by the approving role, still decides.
    void app.broker.emit('hitl.item.resolved', resolved(itemId));
    expect(await until(async () => (await skillRow()).lifecycle === 'active')).toBe(true);
  });

  test('a check waiting without a recorded approval item is not decided by any item', async () => {
    await save(owner(), waitingSkill('legacy'), 'decided', 'automatic_validation_passed');
    const { item } = await app.call(
      'hitl.create',
      { kind: 'project-skill-approval', payload: { skillId: 'legacy', projectId: 'p1' } },
      admin()
    );
    await app.call('hitl.approve', { id: item.id, comment: 'ok' }, admin());
    void app.broker.emit(
      'hitl.item.resolved',
      resolved(item.id, { payload: { skillId: 'legacy', projectId: 'p1' } })
    );
    await pause();
    expect(await skillRow('legacy')).toMatchObject({ lifecycle: 'awaiting_approval' });
    expect((await skillRow('legacy')).hitlItemId).toBeUndefined();
  });
});

describe('NOVA decisions on a real broker', () => {
  let broker;
  let dir;
  let nova;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-nova-hitl-'));
    broker = new ServiceBroker({ logger: false, transporter: null });
    broker.createService({
      ...Hitl,
      settings: { ...Hitl.settings, dbPath: path.join(dir, 'hitl') },
    });
    nova = broker.createService({
      ...Nova,
      settings: { ...Nova.settings, dbPath: path.join(dir, 'nova') },
    });
    await broker.start();
  });
  afterEach(async () => {
    await broker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // A MaStR delta becomes a decision awaiting approval with its own HITL item.
  async function proposed(projectId = 'proj-1') {
    void broker.emit('mastr-monitor.delta.detected', {
      tenantId: 'tenant-a',
      projectId,
      changes: [{ mastrNummer: 'SEE900PV00001', field: 'capacity', value: 510 }],
    });
    return until(async () =>
      (await nova.listAllDecisionDocs()).find(
        (doc) => doc.projectId === projectId && doc.hitlItemId
      )
    );
  }
  const decision = async (id) =>
    (await nova.listAllDecisionDocs()).find((doc) => doc.id === id).lifecycle.current;

  test('an emitted MaStR delta proposes a decision and its approval moves the lifecycle', async () => {
    const doc = await proposed();
    expect(doc).toMatchObject({ tenantId: 'tenant-a', kind: 'mastr_correction' });
    expect(doc.lifecycle.current).toBe('pending_approval');

    await broker.call(
      'hitl.approve',
      { id: doc.hitlItemId, comment: 'ok' },
      { meta: person('planner-1') }
    );
    expect(await until(async () => (await decision(doc.id)) === 'approved')).toBe(true);
  });

  test('a rejection moves the decision to rejected', async () => {
    const doc = await proposed();
    await broker.call(
      'hitl.reject',
      { id: doc.hitlItemId, comment: 'nein' },
      { meta: person('planner-1') }
    );
    expect(await until(async () => (await decision(doc.id)) === 'rejected')).toBe(true);
  });

  test('a resolution from another tenant or without a named deciding role is ignored', async () => {
    const doc = await proposed();
    const event = {
      itemId: doc.hitlItemId,
      tenantId: 'tenant-a',
      status: 'approved',
      resolverRoles: ['ROLE_ALPHA'],
    };
    void broker.emit('hitl.item.resolved', { ...event, tenantId: 'tenant-b' });
    void broker.emit('hitl.item.resolved', { ...event, responsibleRole: 'ROLE_NETZPLANUNG' });
    void broker.emit('hitl.item.resolved', {
      ...event,
      requiredResolverRoles: ['ROLE_NETZPLANUNG'],
    });
    await pause();
    expect(await decision(doc.id)).toBe('pending_approval');

    void broker.emit('hitl.item.resolved', {
      ...event,
      responsibleRole: 'ROLE_NETZPLANUNG',
      resolverRoles: ['ROLE_NETZPLANUNG'],
    });
    expect(await until(async () => (await decision(doc.id)) === 'approved')).toBe(true);
  });
});

describe('datasource cache refresh request on a real broker', () => {
  test('an emitted refresh request refreshes the named source', async () => {
    const broker = new ServiceBroker({ logger: false, transporter: null });
    const refreshed = [];
    broker.createService({
      ...DatasourceCache,
      actions: {
        ...DatasourceCache.actions,
        refresh: {
          ...DatasourceCache.actions.refresh,
          handler: (ctx) => {
            refreshed.push(ctx.params.sourceId);
            return { success: true };
          },
        },
      },
    });
    await broker.start();
    try {
      void broker.emit('datasource.cache.refresh.requested', { sourceId: 'source-1' });
      void broker.emit('datasource.cache.refresh.requested', {});
      expect(await until(() => refreshed.length > 0)).toBe(true);
      await pause(50);
      expect(refreshed).toEqual(['source-1']);
    } finally {
      await broker.stop();
    }
  });
});

describe('VDMI event ingest on a real broker', () => {
  test('an emitted step event lands in the tenant the event names', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-vdmi-events-'));
    const Vdmi = require('../services/vdmi.service');
    const broker = new ServiceBroker({ logger: false, transporter: null });
    const vdmi = broker.createService({
      ...Vdmi,
      settings: { ...Vdmi.settings, dbPath: path.join(dir, 'vdmi') },
    });
    await broker.start();
    try {
      void broker.emit('agent.plan.step.executed', {
        tenantId: 'tenant-a',
        jobId: 'job-1',
        serviceId: 'grid-connection',
      });
      const matrices = (tenantId) => vdmi.getTenantDocsByPrefix('vdmi:', tenantId);
      const traced = async () =>
        (await matrices('tenant-a')).find((doc) => doc.tasks?.[0]?.executionTrace?.length);
      expect(await until(traced)).toBeTruthy();
      const matrix = await traced();
      expect(matrix).toMatchObject({ processId: 'job-1', tenantId: 'tenant-a' });
      expect(matrix.tasks[0].executionTrace[0].eventName).toBe('agent.plan.step.executed');
      expect(await matrices('default')).toEqual([]);
    } finally {
      await broker.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
