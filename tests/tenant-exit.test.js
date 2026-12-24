'use strict';

// RFP NFR-005: the exit package names every agreed object class with count, hash, sources and
// limits, and marks what it cannot carry instead of claiming it portable (synthetic data only).

const { ServiceBroker } = require('moleculer');
const exit = require('../src/tenant-exit');

const meta = (roles) => ({
  apiToken: { id: 'admin-1', tenantId: 't1', roles, sensitivityFlags: [] },
});

// Stub services answering the actions the package reads, with synthetic content.
const stubs = (overrides = {}) => {
  const answers = {
    'workbench.exit.cases': () => ({ items: [{ caseId: 'SYN-CASE-1', status: 'open' }] }),
    'workbench.cases.get': ({ caseId }) => ({ caseId, evidence: [{ id: 'ev-1' }] }),
    'workbench.cases.state': ({ caseId }) => ({ caseId, versions: [{ orgModel: 'v1' }] }),
    'files.exitList': () => ({ items: [{ fileId: 'a'.repeat(64), name: 'SYN.pdf' }] }),
    'turn-transcript.list': () => ({ items: [{ id: 'tt-1' }] }),
    'workbench.admin.mappings.list': () => ({ mappings: [] }),
    'tenant-memory-policy.list': () => ({ statements: [] }),
    'org-model.current': () => ({
      version: 1,
      model: { assignments: [{ processFamily: 'Abrechnung' }, { processFamily: 'Abrechnung' }] },
    }),
    'activation.list': () => ({ rows: [] }),
    'org-model.versions': () => ({ versions: [{ version: 1 }] }),
    'org-model.version': ({ version }) => ({ version, model: {} }),
    'role-proposals.list': () => ({ proposals: [] }),
    'shared-service-learning.list': () => ({ corrections: [] }),
    'skills.list': () => ({ skills: [] }),
    'model-activation.status': () => ({ fingerprint: 'fp' }),
    'model-activation.runs': () => ({ runs: [] }),
    ...overrides,
  };
  const services = {};
  for (const [name, answer] of Object.entries(answers)) {
    const [service, ...rest] = name.split('.');
    services[service] = services[service] || { name: service, actions: {} };
    services[service].actions[rest.join('.')] = (ctx) => answer(ctx.params);
  }
  return Object.values(services);
};

describe('tenant exit package', () => {
  test('every agreed object class is in the manifest with count, hash, sources and limits', async () => {
    const calls = [];
    const answers = Object.fromEntries(
      stubs()
        .flatMap((service) =>
          Object.entries(service.actions).map(([name, fn]) => [`${service.name}.${name}`, fn])
        )
        .map(([name, fn]) => [name, fn])
    );
    const { manifest, data } = await exit.buildPackage({
      call: async (action, params = {}) => {
        calls.push(action);
        return answers[action]({ params });
      },
      principal: { tenantId: 't1', actorId: 'admin-1' },
      at: '2026-12-19T00:00:00.000Z',
      release: '0.0.0-test',
    });
    expect(manifest.classes.map((entry) => entry.label)).toEqual([
      'Fälle',
      'Originalreferenzen',
      'Auditdaten',
      'Konfiguration',
      'Taxonomien',
      'Rollenmodelle',
      'Korrekturen',
      'Modell-/Regelreferenzen',
    ]);
    expect(manifest.classes.every((entry) => entry.status === 'included')).toBe(true);
    expect(manifest.complete).toBe(true);
    for (const entry of manifest.classes) {
      expect(entry.contentHash).toMatch(/^sha256:[a-f0-9]{64}$/u);
      expect(entry.sources.length).toBeGreaterThan(0);
    }
    expect(data.cases[0]).toMatchObject({
      caseId: 'SYN-CASE-1',
      summary: { evidence: [{ id: 'ev-1' }] },
      state: { versions: [{ orgModel: 'v1' }] },
    });
    expect(data.taxonomies.processFamilies).toEqual(['Abrechnung']);
    expect(manifest.nonPortable.map((entry) => entry.element)).toContain(
      'Vektorindex (Embeddings)'
    );
    expect(manifest.nonPortable.every((entry) => entry.migration && entry.residualRisk)).toBe(true);
    expect(manifest.packageHash).toMatch(/^sha256:/u);
    expect(calls).toContain('org-model.version');
  });

  test('a class that cannot be read is marked, the package is not complete', async () => {
    const { manifest } = await exit.buildPackage({
      call: async (action, params = {}) => {
        if (action === 'files.exitList') throw new Error('Objektspeicher nicht erreichbar');
        if (action === 'workbench.cases.state') throw new Error('Case state not found');
        const service = stubs().find((s) => s.name === action.split('.')[0]);
        return service.actions[action.split('.').slice(1).join('.')]({ params });
      },
      principal: { tenantId: 't1' },
    });
    const byKey = Object.fromEntries(manifest.classes.map((entry) => [entry.key, entry]));
    expect(byKey.originalReferences).toMatchObject({
      status: 'error',
      contentHash: null,
      problems: ['Objektspeicher nicht erreichbar'],
    });
    expect(byKey.cases.status).toBe('partial');
    expect(byKey.cases.problems[0]).toContain('SYN-CASE-1');
    expect(manifest.complete).toBe(false);
  });

  test('a case without a stored case state keeps its record; only other errors are problems', async () => {
    const notFound = Object.assign(new Error('Case state not found'), {
      code: 404,
      type: 'WORKBENCH_NOT_FOUND',
    });
    const build = (stateError) =>
      exit.buildPackage({
        call: async (action, params = {}) => {
          if (action === 'workbench.cases.state') throw stateError;
          const service = stubs().find((s) => s.name === action.split('.')[0]);
          return service.actions[action.split('.').slice(1).join('.')]({ params });
        },
        principal: { tenantId: 't1' },
      });
    const { manifest, data } = await build(notFound);
    const cases = manifest.classes.find((entry) => entry.key === 'cases');
    expect(cases).toMatchObject({ status: 'included', problems: [] });
    expect(data.cases[0]).toMatchObject({ caseId: 'SYN-CASE-1', state: null });
    expect(data.cases[0].summary.evidence).toHaveLength(1);
    const failed = await build(new Error('Fallspeicher nicht erreichbar'));
    expect(failed.manifest.classes.find((entry) => entry.key === 'cases').status).toBe('partial');
    expect(failed.data.cases[0].summary.evidence).toHaveLength(1);
  });

  test('every action the package reads exists in a service of this repository', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const root = path.join(__dirname, '..');
    const source = fs.readFileSync(path.join(root, 'src', 'tenant-exit.js'), 'utf8');
    const called = [
      ...new Set([...source.matchAll(/call\('([\w-]+)\.([\w.]+)'/g)].map((m) => m[0])),
    ];
    const services = fs
      .readdirSync(path.join(root, 'services'))
      .filter((file) => file.endsWith('.service.js'))
      .map((file) => fs.readFileSync(path.join(root, 'services', file), 'utf8'));
    const missing = called
      .map((text) => /call\('([\w-]+)\.([\w.]+)'/.exec(text))
      .filter(([, service, action]) => {
        const owner = services.find((text) => text.includes(`name: '${service}'`));
        return !owner || !(owner.includes(`'${action}'`) || owner.includes(`    ${action}: `));
      })
      .map(([, service, action]) => `${service}.${action}`);
    expect(called.length).toBeGreaterThan(10);
    expect(missing).toEqual([]);
  });

  describe('service', () => {
    let broker;
    beforeAll(async () => {
      broker = new ServiceBroker({ logger: false });
      for (const service of stubs()) broker.createService(service);
      broker.createService(require('../services/tenant-exit.service'));
      await broker.start();
    });
    afterAll(() => broker.stop());

    test('only a tenant admin builds the package, for the own tenant', async () => {
      await expect(
        broker.call('tenant-exit.package', {}, { meta: meta(['ROLE_ENERGY_ANALYST']) })
      ).rejects.toMatchObject({ code: 403 });
      const result = await broker.call(
        'tenant-exit.package',
        {},
        { meta: meta(['ROLE_TENANT_ADMIN']) }
      );
      expect(result.manifest).toMatchObject({ tenantId: 't1', complete: true });
      expect(result.manifest.release).toBe(require('../package.json').version);
    });
  });
});

describe('package hash', () => {
  const call = async (action) => (action === 'workbench.exit.cases' ? { items: [] } : {});
  const build = (principal, at = '2026-12-20T00:00:00.000Z') =>
    exit.buildPackage({ call, principal, at });

  test('covers the content and time, not the credentials-derived exporter', async () => {
    const a = await build({ tenantId: 'syn-t', actorId: 'svc:a' });
    const b = await build({ tenantId: 'syn-t', actorId: 'svc:b' });
    expect(a.manifest.createdBy).toBe('svc:a');
    expect(b.manifest.createdBy).toBe('svc:b');
    expect(a.manifest.packageHash).toBe(b.manifest.packageHash);
    const later = await build({ tenantId: 'syn-t', actorId: 'svc:a' }, '2026-12-21T00:00:00.000Z');
    expect(later.manifest.packageHash).not.toBe(a.manifest.packageHash);
  });
});
