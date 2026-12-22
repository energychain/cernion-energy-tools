'use strict';

// RFP IR-005 (synthetic): an acceptance tenant can make one of its sources fail on purpose, as a
// timeout or as unavailable, for a number of turns. Off without CET_FAULT_INJECTION_TENANTS.

const { ServiceBroker } = require('moleculer');
const faults = require('../src/fault-injection');
const faultActions = require('../src/fault-injection-actions');
const { collectEvidence } = require('../src/workbench-retrieval');
const { searchKnowledge } = require('../src/workbench-self-knowledge');

const ENV = 'CET_FAULT_INJECTION_TENANTS';
const tokenMeta = (tenantId, roles, id = 'actor-1') => ({
  apiToken: { tenantId, id, scope: 'agentos-session', roles },
});

afterEach(() => {
  delete process.env[ENV];
  faults.clearInjections('uat-tenant');
  faults.clearInjections('other-tenant');
});

describe('fault injection store', () => {
  test('without the environment variable nothing is injected', () => {
    faults.setInjection('uat-tenant', { source: 'documents', mode: 'timeout', turns: 2 });
    expect(() => faults.failIfInjected('uat-tenant', 'documents', { env: {} })).not.toThrow();
    expect(faults.enabledFor('uat-tenant', {})).toBe(false);
    expect(faults.enabledFor('uat-tenant', { [ENV]: ' uat-tenant , x ' })).toBe(true);
  });

  test('turns count down per request; a second read in the same request fails without counting', () => {
    const env = { [ENV]: 'uat-tenant' };
    faults.setInjection('uat-tenant', { source: 'documents', mode: 'timeout', turns: 2 });
    const fail = (requestId) => () =>
      faults.failIfInjected('uat-tenant', 'documents', { requestId, env });
    expect(fail('req-1')).toThrow('Fault injection: timeout');
    expect(fail('req-1')).toThrow('Fault injection: timeout');
    expect(faults.listInjections('uat-tenant')).toEqual([
      { source: 'documents', mode: 'timeout', remaining: 1 },
    ]);
    expect(fail('req-2')).toThrow();
    expect(faults.listInjections('uat-tenant')).toEqual([]);
    expect(fail('req-3')).not.toThrow();
    expect(() =>
      faults.failIfInjected('other-tenant', 'documents', { requestId: 'r', env })
    ).not.toThrow();
  });

  test('timeout carries code 504, unavailable is a plain error', () => {
    const env = { [ENV]: 'uat-tenant' };
    faults.setInjection('uat-tenant', { source: 'cases', mode: 'timeout', turns: 1 });
    faults.setInjection('uat-tenant', { source: 'datasets', mode: 'unavailable', turns: 1 });
    const caught = (source) => {
      try {
        faults.failIfInjected('uat-tenant', source, { requestId: 'r1', env });
      } catch (error) {
        return error;
      }
      return null;
    };
    expect(caught('cases')).toMatchObject({ code: 504 });
    expect(require('../src/workbench-retrieval').isSourceTimeout(caught('cases'))).toBe(true);
    const plain = caught('datasets');
    expect(plain.code).toBeUndefined();
    expect(require('../src/workbench-retrieval').isSourceTimeout(plain)).toBe(false);
  });

  test('source, mode and turns are checked', () => {
    expect(faults.validInjection({ source: 'nope', mode: 'timeout', turns: 1 })).toEqual({
      error: 'source',
    });
    expect(faults.validInjection({ source: 'cases', mode: 'slow', turns: 1 })).toEqual({
      error: 'mode',
    });
    for (const turns of [0, 11, 1.5, 'x'])
      expect(faults.validInjection({ source: 'cases', mode: 'timeout', turns })).toEqual({
        error: 'turns',
      });
  });
});

describe('fault injection in the source reads', () => {
  test('a retrieval source reports timeout or unavailable', async () => {
    process.env[ENV] = 'uat-tenant';
    const catalog = {
      minimumConfidence: 0,
      minimumScore: 0,
      minimumOverlap: 0,
      stopWords: [],
      sources: [
        { id: 'knowledge-rag', domains: ['*'], functions: [], collector: 'rag', timeoutMs: 500 },
        { id: 'datapoint', domains: ['*'], functions: [], collector: 'data', timeoutMs: 500 },
      ],
    };
    const collector = {
      rag: jest.fn(async () => ({ status: 'available', hits: [] })),
      data: jest.fn(async () => ({ status: 'available', hits: [] })),
    };
    faults.setInjection('uat-tenant', { source: 'knowledge-rag', mode: 'timeout', turns: 1 });
    faults.setInjection('uat-tenant', { source: 'datapoint', mode: 'unavailable', turns: 1 });
    const ctx = {
      requestID: 'req-retrieval-1',
      meta: tokenMeta('uat-tenant', ['ROLE_TENANT_ADMIN']),
      call: jest.fn(),
    };
    const result = await collectEvidence(collector, ctx, { situation: {}, catalog });
    const status = Object.fromEntries(result.trace.map((row) => [row.source, row.status]));
    expect(status).toEqual({ 'knowledge-rag': 'timeout', datapoint: 'unavailable' });
    expect(collector.rag).not.toHaveBeenCalled();
    // The injection is used up: the next turn reads the source.
    const next = await collectEvidence(
      collector,
      { ...ctx, requestID: 'req-retrieval-2' },
      {
        situation: {},
        catalog,
      }
    );
    expect(next.trace.find((row) => row.source === 'knowledge-rag').status).toBe('missing');
  });

  test('a self-knowledge source reports timeout or unavailable', async () => {
    process.env[ENV] = 'uat-tenant';
    faults.setInjection('uat-tenant', { source: 'tenant-memory', mode: 'timeout', turns: 1 });
    faults.setInjection('uat-tenant', { source: 'cases', mode: 'unavailable', turns: 1 });
    const p = { tenantId: 'uat-tenant', actorId: 'actor-1', roles: ['ROLE_X'], clearance: [] };
    const router = { visibleStates: jest.fn(async () => []) };
    const ctx = {
      requestID: 'req-self-1',
      broker: { getLocalService: (name) => (name === 'domain-router' ? router : null) },
      call: jest.fn(),
    };
    const situation = { retrievalTerms: ['SYN'] };
    const result = await searchKnowledge({ store: {} }, ctx, p, situation);
    const status = Object.fromEntries(result.trace.map((row) => [row.source, row.status]));
    expect(status['tenant-memory']).toBe('timeout');
    expect(status.cases).toBe('unavailable');
    expect(router.visibleStates).not.toHaveBeenCalled();
    // Used up: the next turn reads the cases again.
    const next = await searchKnowledge({ store: {} }, { ...ctx, requestID: 'req-self-2' }, p, {
      ...situation,
    });
    expect(next.trace.find((row) => row.source === 'cases').status).toBe('missing');
  });
});

test('documents depend on the cases: a timed-out case read leaves them unread', async () => {
  process.env[ENV] = 'uat-tenant';
  faults.setInjection('uat-tenant', { source: 'cases', mode: 'timeout', turns: 1 });
  const p = { tenantId: 'uat-tenant', actorId: 'actor-1', roles: ['ROLE_X'], clearance: [] };
  const router = { visibleStates: jest.fn(async () => []) };
  const ctx = {
    requestID: 'req-self-docs',
    broker: { getLocalService: (name) => (name === 'domain-router' ? router : null) },
    call: jest.fn(),
  };
  const result = await searchKnowledge({ store: {} }, ctx, p, { retrievalTerms: ['SYN'] });
  const status = Object.fromEntries(result.trace.map((row) => [row.source, row.status]));
  expect(status).toMatchObject({ cases: 'timeout', documents: 'unavailable' });
});

describe('fault injection API', () => {
  let broker;
  const call = (action, params, meta) => broker.call(`workbench.${action}`, params, { meta });
  const admin = tokenMeta('uat-tenant', ['ROLE_TENANT_ADMIN'], 'admin-1');

  beforeEach(async () => {
    broker = new ServiceBroker({ logger: false, transporter: null });
    broker.createService({ name: 'workbench', actions: faultActions });
    await broker.start();
  });
  afterEach(() => broker.stop());

  test('the workbench service exposes the three actions with OpenAPI metadata', () => {
    const { actions } = require('../services/workbench.service');
    expect(actions['faultInjection.set']).toMatchObject({ rest: 'POST /fault-injection' });
    expect(actions['faultInjection.list']).toMatchObject({ rest: 'GET /fault-injection' });
    expect(actions['faultInjection.clear']).toMatchObject({ rest: 'DELETE /fault-injection' });
    const body = actions['faultInjection.set'].openapi.requestBody.content['application/json'];
    expect(Object.keys(body.schema.properties)).toEqual(['source', 'mode', 'turns']);
    expect(body.schema.properties.mode.enum).toEqual(['timeout', 'unavailable']);
  });

  test('off without the environment variable: 404 even for an admin', async () => {
    const input = { source: 'documents', mode: 'timeout', turns: 1 };
    await expect(call('faultInjection.set', input, admin)).rejects.toMatchObject({ code: 404 });
    await expect(call('faultInjection.list', {}, admin)).rejects.toMatchObject({ code: 404 });
    await expect(call('faultInjection.clear', {}, admin)).rejects.toMatchObject({ code: 404 });
  });

  test('only a listed tenant, only an admin role, tenant from the principal', async () => {
    process.env[ENV] = 'uat-tenant';
    const input = { source: 'documents', mode: 'unavailable', turns: 2 };
    const otherAdmin = tokenMeta('other-tenant', ['ROLE_TENANT_ADMIN']);
    await expect(call('faultInjection.set', input, otherAdmin)).rejects.toMatchObject({
      code: 404,
    });
    const user = tokenMeta('uat-tenant', ['ROLE_GRID_OPERATOR']);
    await expect(call('faultInjection.set', input, user)).rejects.toMatchObject({ code: 403 });
    const hq = tokenMeta('uat-tenant', ['ROLE_UTILITY_HQ']);
    await expect(call('faultInjection.list', {}, hq)).rejects.toMatchObject({ code: 403 });
    await expect(
      call('faultInjection.set', { ...input, tenantId: 'other-tenant' }, admin)
    ).rejects.toMatchObject({ code: 403 });
    expect(faults.listInjections('other-tenant')).toEqual([]);
  });

  test('set, list and clear for the own tenant; invalid input is refused', async () => {
    process.env[ENV] = 'uat-tenant';
    const platform = tokenMeta('uat-tenant', ['ROLE_ADMIN'], 'platform-1');
    expect(
      await call('faultInjection.set', { source: 'cases', mode: 'timeout', turns: 3 }, admin)
    ).toEqual({ injection: { source: 'cases', mode: 'timeout', remaining: 3 } });
    expect(await call('faultInjection.list', {}, platform)).toEqual({
      items: [{ source: 'cases', mode: 'timeout', remaining: 3 }],
    });
    await expect(
      call('faultInjection.set', { source: 'cases', mode: 'timeout', turns: 11 }, admin)
    ).rejects.toMatchObject({ code: 422 });
    expect(await call('faultInjection.clear', {}, admin)).toEqual({ cleared: 1 });
    expect(await call('faultInjection.list', {}, admin)).toEqual({ items: [] });
  });

  test('each call is logged with tenant, actor and injection, never a token', async () => {
    process.env[ENV] = 'uat-tenant';
    const info = jest.fn();
    const handler = faultActions['faultInjection.set'].handler;
    const meta = {
      apiToken: { ...admin.apiToken, token: 'secret-token-value' },
    };
    await handler.call(
      { logger: { info } },
      { meta, params: { source: 'documents', mode: 'unavailable', turns: 2 } }
    );
    expect(info).toHaveBeenCalledWith('Workbench fault injection', {
      operation: 'POST',
      tenantId: 'uat-tenant',
      actorId: 'admin-1',
      source: 'documents',
      mode: 'unavailable',
      turns: 2,
    });
    expect(JSON.stringify(info.mock.calls)).not.toContain('secret-token-value');
  });
});
