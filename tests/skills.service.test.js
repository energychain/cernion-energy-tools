'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ServiceBroker } = require('moleculer');

// Skill store and delivery endpoints (docs/skills/contract.md). Synthetic skills only.
describe('skills service', () => {
  let broker;
  let dir;
  let service;
  const events = [];

  const meta = (roles, tenantId = 'tenant-a', id = 'tok-1') => ({
    apiToken: { id, tenantId, roles },
  });
  const ADMIN = meta(['ROLE_ADMIN'], 'platform', 'admin-1');
  const TENANT_ADMIN_A = meta(['ROLE_TENANT_ADMIN'], 'tenant-a', 'ta-1');
  const USER_A = meta(['ROLE_USER'], 'tenant-a', 'user-a');
  const USER_B = meta(['ROLE_USER'], 'tenant-b', 'user-b');

  const skillMd = (name, version = '1', extra = '') =>
    [
      '---',
      `name: ${name}`,
      'description: Explains a synthetic procedure. Use when testing skills.',
      'metadata:',
      `  version: '${version}'`,
      "  cet-domains: 'abrechnung'",
      extra,
      '---',
      '',
      '## Procedure',
      '',
      `1. Synthetic step of version ${version}.`,
      '',
    ]
      .filter((line) => line !== null)
      .join('\n');

  const call = (action, params, m) => broker.call(`skills.${action}`, params, { meta: { ...m } });
  const callWithMeta = async (action, params, m) => {
    const ctxMeta = { ...m };
    const result = await broker.call(`skills.${action}`, params, { meta: ctxMeta });
    return { result, status: ctxMeta.$statusCode };
  };

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-skills-'));
    process.env.SKILLS_DB_PATH = path.join(dir, 'skills');
    broker = new ServiceBroker({ logger: false, transporter: null });
    broker.createService(require('../services/skills.service'));
    broker.createService({
      name: 'skills-listener',
      events: {
        'skills.changed'(ctx) {
          events.push(ctx.params);
        },
      },
    });
    await broker.start();
    service = broker.getLocalService('skills');
  });

  afterAll(async () => {
    await broker.stop();
    delete process.env.SKILLS_DB_PATH;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    events.length = 0;
  });

  test('platform administration delivers a global skill; versions follow the contract', async () => {
    const first = await callWithMeta(
      'putGlobal',
      {
        name: 'demo-global',
        skill: skillMd('demo-global', '1'),
        references: { 'references/notes.md': '# Notes\n' },
        builder: { release: 'builder-1.0.0' },
      },
      ADMIN
    );
    expect(first.status).toBe(201);
    expect(first.result).toMatchObject({
      id: 'global/demo-global',
      scope: 'global',
      version: 1,
      status: 'active',
      unchanged: false,
      supersededVersion: null,
    });
    expect(events).toEqual([
      { scope: 'global', tenantId: null, name: 'demo-global', version: 1, status: 'active' },
    ]);

    const again = await callWithMeta(
      'putGlobal',
      {
        name: 'demo-global',
        skill: skillMd('demo-global', '1'),
        references: { 'references/notes.md': '# Notes\n' },
      },
      ADMIN
    );
    expect(again.status).toBe(200);
    expect(again.result.unchanged).toBe(true);

    await expect(
      call(
        'putGlobal',
        { name: 'demo-global', skill: skillMd('demo-global', '1', '  author: x') },
        ADMIN
      )
    ).rejects.toMatchObject({ code: 409, type: 'SKILL_VERSION_CONFLICT' });

    const second = await callWithMeta(
      'putGlobal',
      { name: 'demo-global', skill: skillMd('demo-global', '3') },
      ADMIN
    );
    expect(second.status).toBe(201);
    expect(second.result.supersededVersion).toBe(1);

    await expect(
      call('putGlobal', { name: 'demo-global', skill: skillMd('demo-global', '2') }, ADMIN)
    ).rejects.toMatchObject({ code: 409, type: 'SKILL_VERSION_OUTDATED' });

    const current = await call('getGlobal', { name: 'demo-global' }, USER_B);
    expect(current).toMatchObject({ version: 3, versions: [1, 3], references: [] });
    expect(current.skill).toContain('Synthetic step of version 3.');
    const old = await call('getGlobal', { name: 'demo-global', version: 1 }, USER_B);
    expect(old.references).toEqual([{ path: 'references/notes.md', text: '# Notes\n' }]);
  });

  test('only platform administration delivers global skills', async () => {
    for (const m of [TENANT_ADMIN_A, USER_A]) {
      await expect(
        call('putGlobal', { name: 'demo-denied', skill: skillMd('demo-denied') }, m)
      ).rejects.toMatchObject({ code: 403, type: 'SKILL_FORBIDDEN' });
    }
    await expect(
      call('putGlobal', { name: 'demo-denied', skill: skillMd('demo-denied') }, {})
    ).rejects.toMatchObject({ code: 403, type: 'SKILL_FORBIDDEN' });
  });

  test('tenant administration delivers only to its own tenant; tenants are isolated', async () => {
    const own = await callWithMeta(
      'putTenant',
      {
        tenantId: 'tenant-a',
        name: 'demo-tenant',
        skill: skillMd('demo-tenant', '1', "  cet-overrides: 'demo-global'"),
      },
      TENANT_ADMIN_A
    );
    expect(own.status).toBe(201);
    expect(own.result.id).toBe('tenant/tenant-a/demo-tenant');

    await expect(
      call(
        'putTenant',
        { tenantId: 'tenant-b', name: 'demo-tenant', skill: skillMd('demo-tenant') },
        TENANT_ADMIN_A
      )
    ).rejects.toMatchObject({ code: 403 });
    const byAdmin = await callWithMeta(
      'putTenant',
      { tenantId: 'tenant-b', name: 'demo-tenant-b', skill: skillMd('demo-tenant-b') },
      ADMIN
    );
    expect(byAdmin.status).toBe(201);

    const listA = await call('list', {}, USER_A);
    expect(listA.items.map((item) => item.id)).toEqual([
      'global/demo-global',
      'tenant/tenant-a/demo-tenant',
    ]);
    expect(listA.items[1]).toMatchObject({ overrides: 'demo-global', domains: ['abrechnung'] });
    const listB = await call('list', {}, USER_B);
    expect(listB.items.map((item) => item.id)).toEqual([
      'global/demo-global',
      'tenant/tenant-b/demo-tenant-b',
    ]);

    await expect(
      call('getTenant', { tenantId: 'tenant-a', name: 'demo-tenant' }, USER_B)
    ).rejects.toMatchObject({ code: 404, type: 'SKILL_NOT_FOUND' });
    await expect(call('list', { tenantId: 'tenant-a' }, USER_B)).rejects.toMatchObject({
      code: 403,
    });
    const asAdmin = await call('list', { allTenants: true }, ADMIN);
    expect(asAdmin.items).toHaveLength(3);
    expect(await call('getTenant', { tenantId: 'tenant-a', name: 'demo-tenant' }, USER_A)).toEqual(
      expect.objectContaining({ version: 1, overrides: 'demo-global' })
    );
  });

  test('a global delivery may not carry cet-overrides; the URL name must match', async () => {
    await expect(
      call(
        'putGlobal',
        { name: 'demo-x', skill: skillMd('demo-x', '1', "  cet-overrides: 'demo-global'") },
        ADMIN
      )
    ).rejects.toMatchObject({ code: 422, type: 'SKILL_FRONTMATTER_INVALID' });
    await expect(
      call('putGlobal', { name: 'demo-y', skill: skillMd('demo-x') }, ADMIN)
    ).rejects.toMatchObject({ code: 422, type: 'SKILL_NAME_MISMATCH' });
    await expect(call('putGlobal', { name: 'demo-y' }, ADMIN)).rejects.toMatchObject({
      code: 400,
      type: 'SKILL_REQUEST_INVALID',
    });
  });

  test('internal reads serve chat use with tenant visibility', async () => {
    const visible = await broker.call('skills.visibleFor', { tenantId: 'tenant-a' });
    expect(visible.map((item) => item.id)).toEqual([
      'global/demo-global',
      'tenant/tenant-a/demo-tenant',
    ]);
    expect(
      await broker.call('skills.forUse', {
        scope: 'tenant',
        tenantId: 'tenant-a',
        name: 'demo-tenant',
        forTenantId: 'tenant-b',
      })
    ).toBeNull();
    const used = await broker.call('skills.forUse', {
      scope: 'global',
      name: 'demo-global',
      forTenantId: 'tenant-b',
    });
    expect(used.version).toBe(3);
  });

  test('retiring hides a skill at once; a higher version brings it back', async () => {
    const retired = await call('retireGlobal', { name: 'demo-global' }, ADMIN);
    expect(retired).toMatchObject({ status: 'retired', unchanged: false });
    expect(events).toContainEqual(
      expect.objectContaining({ name: 'demo-global', status: 'retired' })
    );
    expect((await call('list', {}, USER_A)).items.map((item) => item.id)).toEqual([
      'tenant/tenant-a/demo-tenant',
    ]);
    expect(await broker.call('skills.forUse', { scope: 'global', name: 'demo-global' })).toBeNull();
    expect(
      (await call('list', { includeRetired: true }, USER_A)).items.map((item) => item.status)
    ).toEqual(['retired', 'active']);

    const back = await callWithMeta(
      'putGlobal',
      { name: 'demo-global', skill: skillMd('demo-global', '4') },
      ADMIN
    );
    expect(back.status).toBe(201);
    expect(back.result).toMatchObject({ status: 'active', supersededVersion: null });
    await expect(call('retireGlobal', { name: 'unknown-skill' }, ADMIN)).rejects.toMatchObject({
      code: 404,
    });
  });

  test('retired skills are purged after the retention period', async () => {
    await call('retireGlobal', { name: 'demo-global' }, ADMIN);
    expect(await service.purgeExpired(Date.now())).toEqual([]);
    const removed = await service.purgeExpired(Date.now() + 91 * 24 * 60 * 60 * 1000);
    expect(removed).toEqual([{ scope: 'global', tenantId: null, name: 'demo-global' }]);
    await expect(call('getGlobal', { name: 'demo-global' }, USER_A)).rejects.toMatchObject({
      code: 404,
    });
  });

  test('offboarding removes all skills of a tenant at once and is audited', async () => {
    await expect(
      call('purgeTenantSkills', { tenantId: 'tenant-a' }, TENANT_ADMIN_A)
    ).rejects.toMatchObject({ code: 403 });
    const result = await call('purgeTenantSkills', { tenantId: 'tenant-a' }, ADMIN);
    expect(result).toEqual({ tenantId: 'tenant-a', removed: 1 });
    expect(events).toContainEqual(
      expect.objectContaining({ tenantId: 'tenant-a', name: 'demo-tenant', status: 'removed' })
    );
    expect((await call('list', {}, USER_A)).items).toEqual([]);
    expect((await call('list', {}, USER_B)).items).toHaveLength(1);

    const audit = await call('audit', {}, ADMIN);
    const actions = audit.items.map((item) => item.action);
    expect(actions).toEqual(expect.arrayContaining(['deliver', 'retire', 'purge', 'purge-tenant']));
    const delivery = audit.items.find(
      (item) => item.action === 'deliver' && item.name === 'demo-global' && item.version === 1
    );
    expect(delivery).toMatchObject({ actorId: 'admin-1', builder: { release: 'builder-1.0.0' } });
    await expect(call('audit', {}, USER_A)).rejects.toMatchObject({ code: 403 });
  });
});
