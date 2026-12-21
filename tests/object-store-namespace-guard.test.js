'use strict';

// pouchdb-find drops a field that stands next to a top-level $and. The namespace guard of
// object-store.query therefore has to sit inside the $and, or a query scans the whole store and
// returns documents of other namespaces (the tenant memory guard adds such a $and).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ServiceBroker } = require('moleculer');
const ObjectStore = require('../services/object-store.service');

let broker, directory, store;
const meta = {
  meta: {
    apiToken: {
      id: 'person-a',
      tenantId: 'synthetic',
      roles: ['ROLE_SYNTH'],
      scope: 'agentos-session',
      sensitivityFlags: [],
    },
  },
};
const doc = (ns, key, payload) => ({ _id: `${ns}:${key}`, ns, payload, updatedAt: '2026-01-01' });

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-object-store-ns-'));
  broker = new ServiceBroker({ logger: false, transporter: null });
  store = broker.createService({
    ...ObjectStore,
    settings: { ...ObjectStore.settings, dbPath: path.join(directory, 'objects') },
  });
  await broker.start();
  const fact = { type: 'tenant_memory_fact', tenantId: 'synthetic', status: 'valid' };
  await store.db.bulkDocs([
    doc('tenant:synthetic:workbench_facts', 'own', { ...fact, text: 'eigene Aussage' }),
    doc('tenant:other:workbench_facts', 'foreign', { ...fact, tenantId: 'other' }),
    doc('files:synthetic-hash', 'upload', { tenantId: 'synthetic', name: 'datei.pdf' }),
    doc('files_audit:synthetic-hash', 'entry', { tenantId: 'synthetic', action: 'upload' }),
    doc('alpha', 'a1', { kind: 'x', n: 1 }),
    doc('alpha', 'a2', { kind: 'y', n: 2 }),
    doc('beta', 'b1', { kind: 'x', n: 3 }),
  ]);
});
afterAll(async () => {
  await broker.stop();
  fs.rmSync(directory, { recursive: true, force: true });
});

test('a selector with $and stays inside its namespace', async () => {
  const result = await broker.call('object-store.query', {
    namespace: 'alpha',
    selector: { $and: [{ 'payload.kind': 'x' }, { 'payload.n': { $gte: 0 } }] },
    limit: 100,
  });
  expect(result.docs.map((row) => `${row.namespace}:${row.key}`)).toEqual(['alpha:a1']);
});

test('a namespace the caller puts into the selector is replaced, also next to $and', async () => {
  for (const selector of [{ ns: 'beta' }, { ns: 'beta', $and: [{ 'payload.kind': 'x' }] }]) {
    const result = await broker.call('object-store.query', { namespace: 'alpha', selector });
    expect(result.docs.every((row) => row.namespace === 'alpha')).toBe(true);
  }
});

test('the tenant memory query returns only its own namespace, never files or other tenants', async () => {
  for (const selector of [{}, { 'payload.type': 'tenant_memory_fact' }]) {
    const result = await broker.call(
      'object-store.query',
      { namespace: 'tenant:synthetic:workbench_facts', selector, limit: 1000 },
      meta
    );
    expect(result.docs.map((row) => `${row.namespace}:${row.key}`)).toEqual([
      'tenant:synthetic:workbench_facts:own',
    ]);
  }
});

test('the tenant memory query uses the namespace index, not a scan of the store', async () => {
  const explained = await store.db.explain({
    selector: { $and: [{ ns: 'tenant:synthetic:workbench_facts' }, { 'payload.type': 'x' }] },
  });
  expect(explained.index.def.fields[0]).toHaveProperty('ns');
});
