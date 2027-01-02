'use strict';

// Companion vault over HTTP: persons store their own credentials and ask for a session code; only
// the companion server's read-only token with scope companion-vault redeems it, once. No other
// write opens up for read-only tokens, and no HTTP response but the redemption carries a secret.
// Synthetic tenants, tokens and credentials only.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ServiceBroker } = require('moleculer');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-vault-http-'));
const env = { ...process.env };
const PASSWORD = 'Synth€tic-Pa55word!';
Object.assign(process.env, {
  COMPANION_ENABLED: 'true',
  COMPANION_VAULT_DB_PATH: path.join(dir, 'vault'),
  CET_COMPANION_VAULT_KEY: 'synthetic-http-test-key-0123456789abcdef',
  CET_COMPANION_VAULT_ALLOWED_HOSTS: '*.example.test',
  CERNION_SUPPORT_TOKEN: 'synthetic-bootstrap',
  CERNION_SUPPORT_TOKEN_INPUT: 'synthetic-bootstrap',
  CERNION_TENANT_REGISTRY_FILE: path.join(dir, 'tenants.json'),
  CERNION_USER_REGISTRY_FILE: path.join(dir, 'users.json'),
  TOKEN_ROLE_AUDIT_FILE: path.join(dir, 'audit.jsonl'),
  RATE_QUOTA_DIR: path.join(dir, 'quotas'),
});
const TokenManager = require('../../services/token-manager.service');
const Api = require('../../services/api.service');
const { provisionToken } = require('../../scripts/provision-token');

describe('companion vault over HTTP', () => {
  let broker, base, profileId;
  const tokens = {};

  beforeAll(async () => {
    fs.writeFileSync(
      process.env.CERNION_TENANT_REGISTRY_FILE,
      JSON.stringify([{ tenantId: 'vault-tenant' }, { tenantId: 'other-tenant' }])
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
    broker.createService(require('../../services/companion-vault.service'));
    broker.createService({
      name: 'domain-router',
      methods: {
        async loadCase(p, id) {
          if (id === 'case-1' && p.tenantId === 'vault-tenant') return { actorId: 'person-1' };
          throw Object.assign(new Error('missing'), { status: 404 });
        },
      },
    });
    await broker.start();
    const api = broker.getLocalService('api');
    for (const route of api.routes.filter((entry) => entry.opts.autoAliases))
      api.regenerateAutoAliases(route);
    base = `http://127.0.0.1:${api.server.address().port}`;
    const issue = async (key, args) => {
      tokens[key] = (await provisionToken({ name: key, ...args }, broker)).data.token;
    };
    await issue('admin', { tenant: 'vault-tenant', user: 'admin-1', roles: 'ROLE_TENANT_ADMIN' });
    await issue('person', { tenant: 'vault-tenant', user: 'person-1', roles: 'ROLE_USER' });
    await issue('service', {
      tenant: 'vault-tenant',
      user: 'svc:companion',
      scope: 'read-only',
      scopes: 'companion-vault',
    });
    await issue('otherService', {
      tenant: 'other-tenant',
      user: 'svc:companion',
      scope: 'read-only',
      scopes: 'companion-vault',
    });
    await issue('reader', {
      tenant: 'vault-tenant',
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
    }).then(async (response) => ({ status: response.status, text: await response.text() }));
  const json = (response) => JSON.parse(response.text);

  test('an administrator creates a profile, a person stores credentials without getting them back', async () => {
    const created = await request('POST', '/api/companion/vault/profiles', tokens.admin, {
      name: 'Abrechnung (synthetisch)',
      hostname: 'rds.example.test',
      remoteApp: 'Abrechnung',
    });
    expect(created.status).toBe(200);
    profileId = json(created).id;
    const stored = await request(
      'PUT',
      `/api/companion/vault/profiles/${profileId}/credentials`,
      tokens.person,
      {
        username: 'synth-user',
        password: PASSWORD,
      }
    );
    expect(stored.status).toBe(200);
    expect(stored.text).not.toContain(PASSWORD);
    const tooLong = await request(
      'PUT',
      `/api/companion/vault/profiles/${profileId}/credentials`,
      tokens.person,
      {
        username: 'synth-user',
        password: `${PASSWORD}${'x'.repeat(600)}`,
      }
    );
    expect(tooLong.status).toBe(422);
    expect(tooLong.text).not.toContain(PASSWORD);
    for (const token of [tokens.person, tokens.admin]) {
      const listed = await request('GET', '/api/companion/vault/profiles', token);
      expect(listed.status).toBe(200);
      expect(listed.text).not.toContain(PASSWORD);
      expect(listed.text).not.toContain('synth-user');
    }
  });

  test('the companion token redeems a code once; read-only tokens open no other write', async () => {
    const issued = await request('POST', '/api/companion/vault/sessions', tokens.person, {
      profileId,
      caseId: 'case-1',
    });
    expect(issued.status).toBe(200);
    const { code } = json(issued);
    // Neither a plain reader nor the companion token of another tenant gets it.
    expect(
      (await request('POST', '/api/companion/vault/sessions/redeem', tokens.reader, { code }))
        .status
    ).toBe(403);
    expect(
      (await request('POST', '/api/companion/vault/sessions/redeem', tokens.otherService, { code }))
        .status
    ).toBe(404);
    const redeemed = await request('POST', '/api/companion/vault/sessions/redeem', tokens.service, {
      code,
    });
    expect(redeemed.status).toBe(200);
    expect(json(redeemed)).toMatchObject({
      userId: 'person-1',
      caseId: 'case-1',
      profile: { hostname: 'rds.example.test', remoteApp: 'Abrechnung' },
      credentials: { username: 'synth-user', password: PASSWORD },
    });
    expect(
      (await request('POST', '/api/companion/vault/sessions/redeem', tokens.service, { code }))
        .status
    ).toBe(410);
    // The companion token is read-only everywhere else.
    expect(
      (
        await request('POST', '/api/companion/vault/sessions', tokens.service, {
          profileId,
          caseId: 'case-1',
        })
      ).status
    ).toBe(403);
    expect(
      (
        await request(
          'PUT',
          `/api/companion/vault/profiles/${profileId}/credentials`,
          tokens.service,
          {
            username: 'x',
            password: 'y',
          }
        )
      ).status
    ).toBe(403);
  });

  test('the audit lists redemption and refusals without a secret', async () => {
    const audit = await request('GET', '/api/companion/vault/audit', tokens.admin);
    expect(audit.status).toBe(200);
    const events = json(audit).entries.map((entry) => entry.event);
    expect(events).toEqual(
      expect.arrayContaining(['session_redeemed', 'session_refused', 'credentials_stored'])
    );
    expect(audit.text).not.toContain(PASSWORD);
  });
});
