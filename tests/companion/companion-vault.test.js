'use strict';

const path = require('path');
const os = require('os');
const { ServiceBroker } = require('moleculer');

process.env.COMPANION_VAULT_DB_PATH = path.join(
  os.tmpdir(),
  `cernion-companion-vault-${Date.now()}`
);

const VaultService = require('../../services/companion-vault.service');
const { sealSecret, openSecret } = require('../../src/secret-box');
const vault = require('../../src/companion/vault');
const { isCompanionVaultRedemption } = require('../../src/gateway-request-classifiers');

// Synthetic values only.
const TENANT = 'tenant-vault';
const OTHER_TENANT = 'tenant-other';
const KEY = 'synthetic-test-key-0123456789abcdef-0123456789';
const PASSWORD = 'Synth€tic-Pa55word!';
const PERSON = 'person-1';

const person = (userId = PERSON, tenantId = TENANT, roles = []) => ({
  meta: { tenantId, authUser: { userId, tenantId, roles } },
});
const admin = (tenantId = TENANT) => person('admin-1', tenantId, ['ROLE_TENANT_ADMIN']);
const service = (
  tenantId = TENANT,
  { userId = 'svc:companion', scopes = ['read-only', 'companion-vault'] } = {}
) => ({
  meta: { tenantId, apiToken: { userId, tenantId, scope: 'read-only', scopes } },
});

describe('secret box', () => {
  test('seals and opens; a wrong key or a changed ciphertext yields no plaintext', () => {
    const sealed = sealSecret({ password: PASSWORD }, { keyMaterial: KEY, keyRef: 'X' });
    expect(JSON.stringify(sealed)).not.toContain(PASSWORD);
    expect(openSecret(sealed, { keyMaterial: KEY })).toEqual({ password: PASSWORD });
    expect(() => openSecret(sealed, { keyMaterial: `${KEY}-wrong` })).toThrow();
    const changed = { ...sealed, ciphertext: Buffer.from('x'.repeat(24)).toString('base64') };
    expect(() => openSecret(changed, { keyMaterial: KEY })).toThrow();
  });
});

describe('companion vault helpers', () => {
  test('the key must be set and long enough', () => {
    expect(vault.vaultKey({})).toEqual({ key: null, reason: 'key_missing' });
    expect(vault.vaultKey({ [vault.KEY_ENV]: 'short' })).toEqual({
      key: null,
      reason: 'key_too_short',
    });
    expect(vault.vaultKey({ [vault.KEY_ENV]: KEY }).key).toBe(KEY);
  });

  test('invalid credentials are named by field, never by value', () => {
    const long = `${PASSWORD}${'x'.repeat(600)}`;
    expect(() => vault.credentialFields({ username: 'u', password: long })).toThrow(/password/);
    try {
      vault.credentialFields({ username: 'u', password: long });
    } catch (err) {
      expect(err.message).not.toContain(PASSWORD);
    }
  });

  test('target hosts: exact names or *.domain of the operator list, nothing without the list', () => {
    const list = vault.allowedHosts({
      [vault.ALLOWED_HOSTS_ENV]: ' RDS.example.test , *.apps.example.test ',
    });
    expect(list).toEqual(['rds.example.test', '*.apps.example.test']);
    expect(vault.hostAllowed('rds.example.test', list)).toBe(true);
    expect(vault.hostAllowed('RDS.Example.Test.', list)).toBe(true);
    expect(vault.hostAllowed('a.apps.example.test', list)).toBe(true);
    expect(vault.hostAllowed('a.b.apps.example.test', list)).toBe(true);
    expect(vault.hostAllowed('apps.example.test', list)).toBe(false);
    expect(vault.hostAllowed('evilapps.example.test', list)).toBe(false);
    expect(vault.hostAllowed('rds.example.test.attacker.test', list)).toBe(false);
    expect(vault.hostRefusal({ hostname: 'rds.example.test' }, [])).toBe('allowlist_unset');
    expect(
      vault.hostRefusal(
        { hostname: 'rds.example.test', gateway: { hostname: 'gw.elsewhere.test' } },
        list
      )
    ).toBe('gateway.hostname');
  });

  test('only a CET API token with the vault scope and a service user is the companion service', () => {
    const token = (extra = {}) => ({
      apiToken: {
        userId: 'svc:companion',
        scope: 'read-only',
        scopes: ['read-only', 'companion-vault'],
        ...extra,
      },
    });
    expect(vault.isCompanionService(token())).toBe(true);
    expect(
      vault.isCompanionService({
        ...token(),
        authUser: { authType: 'legacy-token', userId: 'svc:companion' },
      })
    ).toBe(true);
    // A login session never counts, whatever its IdP groups, roles or user id say.
    expect(
      vault.isCompanionService({
        authUser: {
          authType: 'session',
          userId: 'svc:x',
          groups: ['companion-vault'],
          roles: ['companion-vault'],
        },
      })
    ).toBe(false);
    expect(
      vault.isCompanionService({
        ...token(),
        authUser: { authType: 'session', userId: 'svc:companion' },
      })
    ).toBe(false);
    expect(vault.isCompanionService(token({ scopes: ['read-only'] }))).toBe(false);
    expect(vault.isCompanionService(token({ userId: 'person-1' }))).toBe(false);
    expect(
      vault.isCompanionService({
        ...token(),
        authUser: { authType: 'legacy-token', userId: 'svc:other' },
      })
    ).toBe(false);
  });

  test('only the exact redemption path is exempt from the write-scope rule', () => {
    expect(isCompanionVaultRedemption('POST', '/api/companion/vault/sessions/redeem')).toBe(true);
    expect(isCompanionVaultRedemption('POST', '/api/companion/vault/sessions')).toBe(false);
    expect(isCompanionVaultRedemption('PUT', '/api/companion/vault/sessions/redeem')).toBe(false);
    expect(isCompanionVaultRedemption('POST', '/api/companion/vault/profiles')).toBe(false);
  });
});

describe('companion vault service', () => {
  const logs = [];
  const broker = new ServiceBroker({
    logger: {
      type: 'Console',
      options: {
        level: 'debug',
        formatter: (type, args) => {
          logs.push(args.join(' '));
          return [];
        },
      },
    },
  });
  broker.createService(VaultService);
  const caseStates = [
    { cetCaseId: 'case-1', tenantId: TENANT, actorId: PERSON },
    { cetCaseId: 'case-2', tenantId: TENANT, actorId: 'colleague' },
  ];
  broker.createService({
    name: 'domain-router',
    methods: {
      async loadCase(p, id) {
        const state = caseStates.find((s) => s.cetCaseId === id && s.tenantId === p.tenantId);
        if (!state) throw Object.assign(new Error('missing'), { status: 404 });
        return state;
      },
    },
  });
  const env = {
    enabled: process.env.COMPANION_ENABLED,
    key: process.env[vault.KEY_ENV],
    hosts: process.env[vault.ALLOWED_HOSTS_ENV],
  };
  let profileId;
  const call = (action, params, opts) => broker.call(`companion-vault.${action}`, params, opts);
  const issue = () => call('issueSession', { profileId, caseId: 'case-1' }, person());

  beforeAll(async () => {
    process.env.COMPANION_ENABLED = 'true';
    delete process.env[vault.KEY_ENV];
    process.env[vault.ALLOWED_HOSTS_ENV] = '*.example.test';
    await broker.start();
  });
  afterAll(async () => {
    await broker.stop();
    process.env.COMPANION_ENABLED = env.enabled;
    if (env.key === undefined) delete process.env[vault.KEY_ENV];
    else process.env[vault.KEY_ENV] = env.key;
    if (env.hosts === undefined) delete process.env[vault.ALLOWED_HOSTS_ENV];
    else process.env[vault.ALLOWED_HOSTS_ENV] = env.hosts;
  });
  afterEach(() => {
    process.env[vault.KEY_ENV] = KEY;
    process.env[vault.ALLOWED_HOSTS_ENV] = '*.example.test';
  });

  test('without a key the vault is off: profiles work, nothing secret is stored or issued', async () => {
    expect(await call('status', {}, person())).toEqual({
      enabled: false,
      reason: 'key_missing',
      allowlist: 'set',
    });
    const created = await call(
      'createProfile',
      { name: 'Abrechnung (synthetisch)', hostname: 'rds.example.test', remoteApp: 'Abrechnung' },
      admin()
    );
    profileId = created.id;
    await expect(
      call('setCredentials', { id: profileId, username: 'u', password: PASSWORD }, person())
    ).rejects.toMatchObject({ code: 503, type: 'VAULT_DISABLED' });
    await expect(issue()).rejects.toMatchObject({ code: 503, type: 'VAULT_DISABLED' });
  });

  test('profiles are maintained by tenant administrators; persons see no connection details', async () => {
    await expect(
      call('createProfile', { name: 'X', hostname: 'h.example.test' }, person())
    ).rejects.toMatchObject({ code: 403, type: 'TENANT_ADMIN_REQUIRED' });
    const own = await call('listProfiles', {}, person());
    expect(own.profiles).toEqual([
      { id: profileId, name: 'Abrechnung (synthetisch)', credentials: 'not_set' },
    ]);
    const full = await call('listProfiles', {}, admin());
    expect(full.profiles[0]).toMatchObject({
      hostname: 'rds.example.test',
      remoteApp: 'Abrechnung',
      port: 3389,
    });
    expect((await call('listProfiles', {}, person('p', OTHER_TENANT))).profiles).toEqual([]);
    await expect(
      call('updateProfile', { id: profileId, port: 'x' }, admin())
    ).rejects.toMatchObject({ code: 422 });
  });

  test('a person stores their own credentials; responses and stored documents hold no plaintext', async () => {
    const stored = await call(
      'setCredentials',
      { id: profileId, username: 'synth-user', password: PASSWORD },
      person()
    );
    expect(stored).toEqual({ id: profileId, credentials: 'set' });
    const service$ = broker.getLocalService('companion-vault');
    const { rows } = await service$.db.allDocs({ include_docs: true });
    expect(JSON.stringify(rows)).not.toContain(PASSWORD);
    expect(JSON.stringify(rows)).not.toContain('synth-user');
    expect((await call('listProfiles', {}, person())).profiles[0].credentials).toBe('set');
    // A colleague and the administrator see their own state only.
    expect((await call('listProfiles', {}, person('colleague'))).profiles[0].credentials).toBe(
      'not_set'
    );
    expect((await call('listProfiles', {}, admin())).profiles[0].credentials).toBe('not_set');
    // An invalid value is refused without echoing it.
    const error = await call(
      'setCredentials',
      { id: profileId, username: 'u', password: `${PASSWORD}${'x'.repeat(600)}` },
      person()
    ).catch((err) => err);
    expect(error.code).toBe(422);
    expect(JSON.stringify({ message: error.message, data: error.data })).not.toContain(PASSWORD);
  });

  test('a code is issued for an own case only and redeemed once by the companion server', async () => {
    await expect(
      call('issueSession', { profileId, caseId: 'case-2' }, person())
    ).rejects.toMatchObject({ code: 404, type: 'CASE_NOT_FOUND' });
    const { code, expiresAt } = await issue();
    expect(Date.parse(expiresAt) - Date.now()).toBeLessThanOrEqual(vault.CODE_TTL_MS);
    const redeemed = await call('redeemSession', { code }, service());
    expect(redeemed).toMatchObject({
      tenantId: TENANT,
      userId: PERSON,
      caseId: 'case-1',
      profile: { id: profileId, hostname: 'rds.example.test', remoteApp: 'Abrechnung', port: 3389 },
      credentials: { username: 'synth-user', password: PASSWORD, domain: '' },
    });
    await expect(call('redeemSession', { code }, service())).rejects.toMatchObject({
      code: 410,
      type: 'VAULT_CODE_REFUSED',
    });
  });

  test('other callers, other tenants and expired codes are refused', async () => {
    const { code } = await issue();
    await expect(call('redeemSession', { code }, person())).rejects.toMatchObject({ code: 403 });
    await expect(
      call('redeemSession', { code }, service(TENANT, { scopes: ['read-only'] }))
    ).rejects.toMatchObject({ code: 403 });
    await expect(
      call('redeemSession', { code }, service(TENANT, { userId: PERSON }))
    ).rejects.toMatchObject({ code: 403 });
    await expect(call('redeemSession', { code }, service(OTHER_TENANT))).rejects.toMatchObject({
      code: 404,
    });
    await expect(call('redeemSession', { code: 'x'.repeat(43) }, service())).rejects.toMatchObject({
      code: 404,
    });
    // Still unused after the refusals; expired now.
    const service$ = broker.getLocalService('companion-vault');
    const doc = await service$.db.get(`session:${vault.hashCode(code)}`);
    expect(doc.redeemedAt).toBeNull();
    await service$.db.put({ ...doc, expiresAt: new Date(Date.now() - 1000).toISOString() });
    await expect(call('redeemSession', { code }, service())).rejects.toMatchObject({ code: 410 });
  });

  test('a login session is never the companion service, whatever its groups and user id', async () => {
    const { code } = await issue();
    const session = {
      meta: {
        tenantId: TENANT,
        authUser: {
          authType: 'session',
          userId: 'svc:x',
          tenantId: TENANT,
          groups: ['companion-vault'],
          roles: ['companion-vault'],
        },
      },
    };
    await expect(call('redeemSession', { code }, session)).rejects.toMatchObject({
      code: 403,
      type: 'VAULT_CODE_REFUSED',
    });
    const entries = (await call('listAudit', {}, admin())).entries;
    expect(entries.find((entry) => entry.actor === 'svc:x')).toMatchObject({
      event: 'session_refused',
      reason: 'not_companion_service',
    });
  });

  test('only hosts of the operator list become targets; a narrowed list stops redemption', async () => {
    await expect(
      call('createProfile', { name: 'Fremd', hostname: 'host.elsewhere.test' }, admin())
    ).rejects.toMatchObject({ code: 422, type: 'VAULT_HOST_NOT_ALLOWED' });
    await expect(
      call(
        'createProfile',
        { name: 'Fremd', hostname: 'rds.example.test', gateway: { hostname: 'gw.elsewhere.test' } },
        admin()
      )
    ).rejects.toMatchObject({ code: 422, type: 'VAULT_HOST_NOT_ALLOWED' });
    await expect(
      call('updateProfile', { id: profileId, hostname: 'host.elsewhere.test' }, admin())
    ).rejects.toMatchObject({ code: 422, type: 'VAULT_HOST_NOT_ALLOWED' });
    delete process.env[vault.ALLOWED_HOSTS_ENV];
    await expect(
      call('createProfile', { name: 'Ohne Liste', hostname: 'rds.example.test' }, admin())
    ).rejects.toMatchObject({ code: 422, type: 'VAULT_HOST_NOT_ALLOWED' });
    process.env[vault.ALLOWED_HOSTS_ENV] = '*.example.test';
    const { code } = await issue();
    process.env[vault.ALLOWED_HOSTS_ENV] = 'other.example.test';
    await expect(call('redeemSession', { code }, service())).rejects.toMatchObject({ code: 403 });
    process.env[vault.ALLOWED_HOSTS_ENV] = '*.example.test';
    await expect(call('redeemSession', { code }, service())).rejects.toMatchObject({ code: 410 });
  });

  test('a wrong key opens nothing', async () => {
    const { code } = await issue();
    process.env[vault.KEY_ENV] = `${KEY}-rotated`;
    const error = await call('redeemSession', { code }, service()).catch((err) => err);
    expect(error).toMatchObject({ code: 500, type: 'VAULT_KEY_MISMATCH' });
    expect(JSON.stringify({ message: error.message, data: error.data })).not.toContain(PASSWORD);
  });

  test('every store, issue, redemption and refusal is audited without a secret', async () => {
    const { entries } = await call('listAudit', {}, admin());
    const events = entries.map((entry) => entry.event);
    for (const event of [
      'profile_created',
      'credentials_stored',
      'session_issued',
      'session_redeemed',
      'session_refused',
    ])
      expect(events).toContain(event);
    expect(entries.find((entry) => entry.event === 'session_redeemed')).toMatchObject({
      actor: 'svc:companion',
      person: PERSON,
      profileId,
      caseId: 'case-1',
      credentials: 'set',
    });
    expect(JSON.stringify(entries)).not.toContain(PASSWORD);
    await expect(call('listAudit', {}, person())).rejects.toMatchObject({ code: 403 });
  });

  test('deleting a profile removes every credential for it; no secret ever reached the log', async () => {
    const removed = await call('deleteProfile', { id: profileId }, admin());
    expect(removed).toEqual({ deleted: true, credentialsRemoved: 1 });
    expect((await call('listProfiles', {}, person())).profiles).toEqual([]);
    // The log was captured (the start said the vault was off) and holds no secret.
    expect(logs.join('\n')).toContain('Companion vault is off (key_missing)');
    expect(logs.join('\n')).not.toContain(PASSWORD);
  });
});
