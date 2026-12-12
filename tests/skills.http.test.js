'use strict';

// Skill delivery over HTTP (docs/skills/contract.md): the gateway routes /api/skills, writes need
// a full-access token with the right role, reads see global skills and the own tenant only.
// Synthetic skills and tokens only.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ServiceBroker } = require('moleculer');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-skills-http-'));
const env = { ...process.env };
Object.assign(process.env, {
  SKILLS_DB_PATH: path.join(dir, 'skills'),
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
  'name: demo-http-skill',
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

describe('skills over HTTP', () => {
  let broker, base;
  const tokens = {};

  beforeAll(async () => {
    fs.writeFileSync(
      process.env.CERNION_TENANT_REGISTRY_FILE,
      JSON.stringify([{ tenantId: 'skills-a' }, { tenantId: 'skills-b' }])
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
    await broker.start();
    const api = broker.getLocalService('api');
    for (const route of api.routes.filter((entry) => entry.opts.autoAliases))
      api.regenerateAutoAliases(route);
    base = `http://127.0.0.1:${api.server.address().port}`;
    const issue = async (key, args) => {
      tokens[key] = (await provisionToken({ name: key, ...args }, broker)).data.token;
    };
    await issue('admin', {
      tenant: 'skills-a',
      user: 'svc:skill-builder',
      roles: 'ROLE_ADMIN',
      support: true,
    });
    await issue('tenantAdminB', {
      tenant: 'skills-b',
      user: 'admin-b',
      roles: 'ROLE_TENANT_ADMIN',
    });
    await issue('readerB', {
      tenant: 'skills-b',
      user: 'reader-b',
      roles: 'ROLE_USER',
      scope: 'read-only',
    });
    await issue('gateway', {
      tenant: 'skills-b',
      user: 'svc:owui',
      gateway: true,
      client: 'open-webui',
      org: 'org-skills',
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

  test('platform administration delivers a global skill; repeats are idempotent', async () => {
    const first = await request('PUT', '/api/skills/global/demo-http-skill', tokens.admin, {
      skill: SKILL,
    });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ id: 'global/demo-http-skill', version: 1 });
    const again = await request('PUT', '/api/skills/global/demo-http-skill', tokens.admin, {
      skill: SKILL,
    });
    expect(again.status).toBe(200);
    expect(again.body.unchanged).toBe(true);
  });

  test('tenant administration cannot deliver global skills but its own tenant skills', async () => {
    const denied = await request('PUT', '/api/skills/global/demo-http-skill', tokens.tenantAdminB, {
      skill: SKILL,
    });
    expect(denied.status).toBe(403);
    const own = await request(
      'PUT',
      '/api/skills/tenants/skills-b/demo-http-skill',
      tokens.tenantAdminB,
      { skill: SKILL }
    );
    expect(own.status).toBe(201);
    const foreign = await request(
      'PUT',
      '/api/skills/tenants/skills-a/demo-http-skill',
      tokens.tenantAdminB,
      { skill: SKILL }
    );
    expect(foreign.status).toBe(403);
  });

  test('a read-only token reads but cannot write; a gateway token gets nothing', async () => {
    const list = await request('GET', '/api/skills', tokens.readerB);
    expect(list.status).toBe(200);
    expect(list.body.items.map((item) => item.id)).toEqual([
      'global/demo-http-skill',
      'tenant/skills-b/demo-http-skill',
    ]);
    const write = await request(
      'PUT',
      '/api/skills/tenants/skills-b/demo-http-skill',
      tokens.readerB,
      { skill: SKILL }
    );
    expect(write.status).toBe(403);
    const viaGateway = await request('GET', '/api/skills', tokens.gateway);
    expect(viaGateway.status).toBe(403);
  });

  test('a contract violation answers with the contract error code', async () => {
    const response = await request('PUT', '/api/skills/global/other-name', tokens.admin, {
      skill: SKILL,
    });
    expect(response.status).toBe(422);
    expect(JSON.stringify(response.body)).toContain('SKILL_NAME_MISMATCH');
  });
});
