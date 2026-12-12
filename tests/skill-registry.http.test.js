'use strict';

// Skill Registry over HTTP (docs/skills/contract.md section 5): a read-only licence token reads the
// catalog and may post activation counts; no other write opens up for read-only tokens.
// Synthetic skills, keys and tokens only.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { ServiceBroker } = require('moleculer');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-skills-http-'));
const env = { ...process.env };
Object.assign(process.env, {
  SKILLS_DB_PATH: path.join(dir, 'skills'),
  SKILLS_REGISTRY_DB_PATH: path.join(dir, 'registry'),
  SKILLS_ROLE: 'registry',
  SKILLS_REGISTRY_KEY_ID: 'reg-http',
  SKILLS_REGISTRY_SIGNING_KEY: crypto
    .generateKeyPairSync('ed25519')
    .privateKey.export({ type: 'pkcs8', format: 'pem' }),
  CERNION_SUPPORT_TOKEN: 'synthetic-bootstrap',
  CERNION_SUPPORT_TOKEN_INPUT: 'synthetic-bootstrap',
  CERNION_TENANT_REGISTRY_FILE: path.join(dir, 'tenants.json'),
  CERNION_USER_REGISTRY_FILE: path.join(dir, 'users.json'),
  TOKEN_ROLE_AUDIT_FILE: path.join(dir, 'audit.jsonl'),
  RATE_QUOTA_DIR: path.join(dir, 'quotas'),
});
const TokenManager = require('../services/token-manager.service');
const Api = require('../services/api.service');
const { provisionToken } = require('../scripts/provision-token');

const SKILL = [
  '---',
  'name: reg-http-skill',
  'description: Explains a synthetic procedure. Use when testing the HTTP delivery.',
  'metadata:',
  "  version: '1'",
  '---',
  '',
  '## Procedure',
  '',
  '1. Synthetic step.',
  '',
].join('\n');

describe('skill registry over HTTP', () => {
  let broker, base;
  const tokens = {};

  beforeAll(async () => {
    fs.writeFileSync(
      process.env.CERNION_TENANT_REGISTRY_FILE,
      JSON.stringify([{ tenantId: 'platform' }, { tenantId: 'licensee' }])
    );
    broker = new ServiceBroker({ logger: false, transporter: null });
    broker.createService({
      ...TokenManager,
      settings: {
        ...TokenManager.settings,
        storageFile: path.join(dir, 'tokens.json'),
        signalQueueFile: path.join(dir, 'signals.json'),
      },
    });
    broker.createService({ ...Api, settings: { ...Api.settings, port: 0 } });
    broker.createService(require('../services/skills.service'));
    broker.createService(require('../services/skill-registry.service'));
    await broker.start();
    const api = broker.getLocalService('api');
    for (const route of api.routes.filter((entry) => entry.opts.autoAliases))
      api.regenerateAutoAliases(route);
    base = `http://127.0.0.1:${api.server.address().port}`;
    const issue = async (key, args) => {
      tokens[key] = (await provisionToken({ name: key, ...args }, broker)).data.token;
    };
    await issue('admin', {
      tenant: 'platform',
      user: 'svc:skill-builder',
      roles: 'ROLE_ADMIN',
      support: true,
    });
    await issue('licence', {
      tenant: 'licensee',
      user: 'svc:skills-licence',
      scope: 'read-only',
      scopes: 'skills-registry',
    });
    await issue('plainReader', {
      tenant: 'licensee',
      user: 'reader',
      scope: 'read-only',
      roles: 'ROLE_USER',
    });
  });

  afterAll(async () => {
    await broker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
  });

  const request = (method, route, token, body) =>
    fetch(`${base}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    }).then(async (response) => ({ status: response.status, body: await response.json() }));

  const report = {
    instanceId: '9f1c2b7e-1d2a-4c3b-9a8e-0b1c2d3e4f50',
    reports: [
      {
        day: new Date().toISOString().slice(0, 10),
        name: 'reg-http-skill',
        version: 1,
        activations: 3,
        tenants: 1,
      },
    ],
  };

  test('a licence token reads the catalog and a version, and reports activations', async () => {
    const put = await request('PUT', '/api/skills/global/reg-http-skill', tokens.admin, {
      skill: SKILL,
    });
    expect(put.status).toBe(201);
    const catalog = await request('GET', '/api/registry/catalog', tokens.licence);
    expect(catalog.status).toBe(200);
    expect(catalog.body.skills.map((s) => s.name)).toEqual(['reg-http-skill']);
    const version = await request('GET', '/api/registry/skills/reg-http-skill/1', tokens.licence);
    expect(version.status).toBe(200);
    expect(version.body.signature).toBeTruthy();
    const posted = await request('POST', '/api/registry/activations', tokens.licence, report);
    expect(posted.status).toBe(202);
  });

  test('a read-only token without the licence scope is refused by the registry', async () => {
    expect((await request('GET', '/api/registry/catalog', tokens.plainReader)).status).toBe(403);
    expect(
      (await request('POST', '/api/registry/activations', tokens.plainReader, report)).status
    ).toBe(403);
  });

  test('the licence token opens no other write', async () => {
    const write = await request('PUT', '/api/skills/global/reg-http-skill', tokens.licence, {
      skill: SKILL,
    });
    expect(write.status).toBe(403);
    const summary = await request('GET', '/api/registry/activations/summary', tokens.licence);
    expect(summary.status).toBe(403);
  });
});
