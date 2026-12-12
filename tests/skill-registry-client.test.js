'use strict';

// Customer role of the Skill Registry against a real registry instance over HTTP (#178):
// verified catalog sync, body fetched on activation and cached, activation counts once per
// conversation, offline grace, licence end, and no chat content leaving the customer instance.
// Two brokers in one process; synthetic skills, keys and tokens only.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ServiceBroker } = require('moleculer');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-skill-registry-client-'));
const env = { ...process.env };
Object.assign(process.env, {
  CERNION_SUPPORT_TOKEN: 'synthetic-bootstrap',
  CERNION_SUPPORT_TOKEN_INPUT: 'synthetic-bootstrap',
  CERNION_TENANT_REGISTRY_FILE: path.join(dir, 'tenants.json'),
  CERNION_USER_REGISTRY_FILE: path.join(dir, 'users.json'),
  TOKEN_ROLE_AUDIT_FILE: path.join(dir, 'audit.jsonl'),
  RATE_QUOTA_DIR: path.join(dir, 'quotas'),
});
const TokenManager = require('../services/token-manager.service');
const Api = require('../services/api.service');
const Skills = require('../services/skills.service');
const SkillIndex = require('../services/skill-index.service');
const Registry = require('../services/skill-registry.service');
const Client = require('../services/skill-registry-client.service');
const { createRegistryClient } = require('../src/skills/registry-client');
const { provisionToken } = require('../scripts/provision-token');

const keys = crypto.generateKeyPairSync('ed25519');
const PRIVATE_PEM = keys.privateKey.export({ type: 'pkcs8', format: 'pem' });
const PUBLIC_KEYS = { 'reg-test': keys.publicKey.export({ type: 'spki', format: 'pem' }) };
const DAY_MS = 24 * 60 * 60 * 1000;

const skillMd = (name, version, description) =>
  [
    '---',
    `name: ${name}`,
    `description: ${description}`,
    'metadata:',
    `  version: '${version}'`,
    "  cet-domains: 'marktkommunikation'",
    '---',
    '',
    '## Procedure',
    '',
    `1. Synthetic step of ${name} v${version}.`,
    '',
  ].join('\n');

const withDb = (schema, dbPath, settings = {}) => ({
  ...schema,
  settings: { ...schema.settings, dbPath, ...settings },
});

describe('skill registry customer role', () => {
  let registry, customer, base, licence, client;
  const requests = [];
  const ADMIN = { apiToken: { id: 'admin-1', tenantId: 'platform', roles: ['ROLE_ADMIN'] } };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

  beforeAll(async () => {
    fs.writeFileSync(
      process.env.CERNION_TENANT_REGISTRY_FILE,
      JSON.stringify([{ tenantId: 'licensee' }])
    );
    registry = new ServiceBroker({ nodeID: 'registry', logger: false, transporter: null });
    registry.createService({
      ...TokenManager,
      settings: {
        ...TokenManager.settings,
        storageFile: path.join(dir, 'tokens.json'),
        signalQueueFile: path.join(dir, 'signals.json'),
      },
    });
    registry.createService({ ...Api, settings: { ...Api.settings, port: 0 } });
    registry.createService(withDb(Skills, path.join(dir, 'registry-skills')));
    registry.createService(
      withDb(Registry, path.join(dir, 'registry-activations'), {
        role: 'registry',
        signingKey: PRIVATE_PEM,
        keyId: 'reg-test',
      })
    );
    await registry.start();
    const api = registry.getLocalService('api');
    for (const route of api.routes.filter((entry) => entry.opts.autoAliases))
      api.regenerateAutoAliases(route);
    base = `http://127.0.0.1:${api.server.address().port}`;
    licence = (
      await provisionToken(
        {
          name: 'licence',
          tenant: 'licensee',
          user: 'svc:skills-licence',
          scope: 'read-only',
          scopes: 'skills-registry',
        },
        registry
      )
    ).data;

    for (const [name, description] of [
      ['reg-meter', 'Clarify a missing synthetic meter reading for a billing period.'],
      ['reg-grid', 'Handle a synthetic grid connection request.'],
    ]) {
      await registry.call(
        'skills.putGlobal',
        { name, skill: skillMd(name, '1', description) },
        { meta: { ...ADMIN } }
      );
    }

    customer = new ServiceBroker({ nodeID: 'customer', logger: false, transporter: null });
    customer.createService(withDb(Skills, path.join(dir, 'customer-skills')));
    customer.createService(
      withDb(SkillIndex, path.join(dir, 'customer-index'), { embeddings: false, qdrantUrl: '' })
    );
    customer.createService(
      withDb(Client, path.join(dir, 'customer-client'), {
        url: base,
        token: licence.token,
        publicKeys: PUBLIC_KEYS,
        syncHours: 6,
        graceDays: 7,
      })
    );
    await customer.start();
    const service = customer.getLocalService('skill-registry-client');
    await service.firstSync;
    // Record every request the customer sends to the registry.
    const recordingFetch = async (url, init) => {
      requests.push({
        method: init.method,
        path: url.replace(base, ''),
        body: init.body ? JSON.parse(init.body) : null,
      });
      return fetch(url, init);
    };
    service.client = createRegistryClient({
      url: base,
      token: licence.token,
      publicKeys: PUBLIC_KEYS,
      fetchImpl: recordingFetch,
    });
    client = service;
  });

  afterAll(async () => {
    await customer?.stop();
    await registry?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
  });

  test('the verified catalog arrives without bodies and is searchable', async () => {
    const visible = await customer.call('skills.visibleFor', { tenantId: 'customer-tenant' });
    expect(visible.map((s) => `${s.id}:${s.origin}`)).toEqual([
      'registry/reg-grid:registry',
      'registry/reg-meter:registry',
    ]);
    expect(visible.find((s) => s.name === 'reg-meter').domains).toEqual(['mako']);
    const status = await customer.call('skill-registry-client.status', {}, { meta: { ...ADMIN } });
    expect(status).toMatchObject({
      enabled: true,
      usable: true,
      catalogSkills: 2,
      cachedBodies: 0,
    });
    await settle();
    const hits = await customer.call('skill-index.search', {
      text: 'missing meter reading',
      tenantId: 'customer-tenant',
    });
    expect(hits.candidates[0]).toMatchObject({ id: 'registry/reg-meter', scope: 'registry' });
  });

  test('a body is fetched once on use, verified and cached', async () => {
    requests.length = 0;
    const first = await customer.call('skills.forUse', { scope: 'registry', name: 'reg-meter' });
    expect(first.skill).toContain('Synthetic step of reg-meter v1.');
    const second = await customer.call('skills.forUse', { scope: 'registry', name: 'reg-meter' });
    expect(second.skill).toBe(first.skill);
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /api/registry/skills/reg-meter/1',
    ]);
  });

  test('activations count once per conversation and reach the registry', async () => {
    const activate = (conversationId) =>
      client.countActivation({
        scope: 'registry',
        name: 'reg-meter',
        version: 1,
        forTenantId: 'customer-tenant',
        conversationId,
      });
    expect(await activate('conv-1')).toBe(true);
    expect(await activate('conv-1')).toBe(false);
    expect(await activate('conv-2')).toBe(true);
    requests.length = 0;
    expect(await client.report()).toBe(1);
    expect(await client.report()).toBe(0);
    const summary = await registry.call(
      'skill-registry.activationSummary',
      {},
      { meta: { ...ADMIN } }
    );
    expect(summary.items).toEqual([
      expect.objectContaining({ name: 'reg-meter', version: 1, activations: 2, instances: 1 }),
    ]);
    // Only counts leave the instance: no tenant ids, no conversation, no question text.
    const sent = JSON.stringify(requests);
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /api/registry/activations',
    ]);
    expect(Object.keys(requests[0].body.reports[0]).sort()).toEqual(
      ['activations', 'day', 'name', 'tenants', 'version'].sort()
    );
    for (const secret of ['customer-tenant', 'conv-1', 'conv-2'])
      expect(sent).not.toContain(secret);
  });

  test('a new version replaces the cached body; a retired skill disappears', async () => {
    await registry.call(
      'skills.putGlobal',
      {
        name: 'reg-meter',
        skill: skillMd('reg-meter', '2', 'Clarify a missing synthetic reading.'),
      },
      { meta: { ...ADMIN } }
    );
    await registry.call('skills.retireGlobal', { name: 'reg-grid' }, { meta: { ...ADMIN } });
    await client.sync();
    const visible = await customer.call('skills.visibleFor', {});
    expect(visible.map((s) => `${s.name}@${s.version}`)).toEqual(['reg-meter@2']);
    const used = await customer.call('skills.forUse', { scope: 'registry', name: 'reg-meter' });
    expect(used.skill).toContain('reg-meter v2');
  });

  test('entries signed with an unknown key are rejected', async () => {
    const foreign = createRegistryClient({
      url: base,
      token: licence.token,
      publicKeys: {
        'reg-test': crypto
          .generateKeyPairSync('ed25519')
          .publicKey.export({ type: 'spki', format: 'pem' }),
      },
    });
    const catalog = await foreign.catalog();
    expect(catalog.entries).toEqual([]);
    expect(catalog.rejected).toContain('reg-meter');
  });

  test('offline beyond the grace period, cached bodies are no longer used', async () => {
    const realNow = client.now;
    client.now = () => Date.now() + 8 * DAY_MS;
    try {
      expect(
        await customer.call('skills.forUse', { scope: 'registry', name: 'reg-meter' })
      ).toBeNull();
    } finally {
      client.now = realNow;
    }
    expect(
      await customer.call('skills.forUse', { scope: 'registry', name: 'reg-meter' })
    ).not.toBeNull();
  });

  test('a revoked licence removes the registry skills after the grace period', async () => {
    await registry.call('token-manager.revoke', { id: licence.tokenId || licence.id });
    await expect(client.sync()).rejects.toMatchObject({ status: expect.any(Number) });
    const state = await client.state();
    expect(state.licenceRefusedAt).toBeTruthy();
    expect((await customer.call('skills.visibleFor', {})).length).toBe(1);

    const realNow = client.now;
    client.now = () => Date.now() + 8 * DAY_MS;
    try {
      await expect(client.sync()).rejects.toBeTruthy();
    } finally {
      client.now = realNow;
    }
    expect(await customer.call('skills.visibleFor', {})).toEqual([]);
    const status = await customer.call('skill-registry-client.status', {}, { meta: { ...ADMIN } });
    expect(status.cachedBodies).toBe(0);
  });
});

describe('skill registry customer role without configuration', () => {
  test('no registry skills and no errors', async () => {
    const broker = new ServiceBroker({ logger: false, transporter: null });
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-skill-registry-off-'));
    broker.createService(withDb(Skills, path.join(base, 'skills')));
    broker.createService(withDb(Client, path.join(base, 'client'), { url: '', token: '' }));
    await broker.start();
    try {
      expect(
        await broker.call('skill-registry-client.body', {
          name: 'x',
          version: 1,
          contentHash: 'a',
          headerHash: 'b',
        })
      ).toBeNull();
      expect(await broker.call('skills.forUse', { scope: 'registry', name: 'x' })).toBeNull();
    } finally {
      await broker.stop();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
