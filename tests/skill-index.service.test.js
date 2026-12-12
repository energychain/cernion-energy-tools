'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ServiceBroker } = require('moleculer');

// The skill index follows the store through skills.changed and runs without Qdrant and without
// embeddings (open-source baseline). Synthetic skills only.
describe('skill-index service', () => {
  let broker;
  let dir;
  const ADMIN = { apiToken: { id: 'admin-1', tenantId: 'platform', roles: ['ROLE_ADMIN'] } };
  const USER = { apiToken: { id: 'user-1', tenantId: 'tenant-a', roles: ['ROLE_USER'] } };

  const skillMd = (name, description, version = '1') =>
    [
      '---',
      `name: ${name}`,
      `description: ${description}`,
      'metadata:',
      `  version: '${version}'`,
      '---',
      '',
      '## Procedure',
      '',
      '1. Synthetic step.',
      '',
    ].join('\n');

  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  const search = (text, tenantId) =>
    broker.call('skill-index.search', { text, ...(tenantId ? { tenantId } : {}) });

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-skill-index-'));
    process.env.SKILLS_DB_PATH = path.join(dir, 'skills');
    process.env.SKILLS_INDEX_DB_PATH = path.join(dir, 'index');
    process.env.SKILLS_INDEX_EMBEDDINGS = 'off';
    delete process.env.SKILLS_QDRANT_URL;
    jest.resetModules();
    broker = new ServiceBroker({ logger: false, transporter: null });
    broker.createService(require('../services/skills.service'));
    await broker.start();
    // A skill delivered before the index starts is picked up by the initial rebuild.
    await broker.call(
      'skills.putGlobal',
      {
        name: 'missing-meter-reading',
        skill: skillMd('missing-meter-reading', 'Clarify a missing meter reading.'),
      },
      { meta: { ...ADMIN } }
    );
    broker.createService(require('../services/skill-index.service'));
    await broker.waitForServices(['skill-index']);
    await broker.getLocalService('skill-index').ready;
  });

  afterAll(async () => {
    await broker.stop();
    for (const key of ['SKILLS_DB_PATH', 'SKILLS_INDEX_DB_PATH', 'SKILLS_INDEX_EMBEDDINGS'])
      delete process.env[key];
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the initial rebuild indexes the store; the index answers lexically', async () => {
    const result = await search('meter reading is missing', 'tenant-a');
    expect(result.mode).toBe('lexical');
    expect(result.candidates.map((c) => c.id)).toEqual(['global/missing-meter-reading']);
  });

  test('deliveries, tenant skills and retirements reach the index', async () => {
    await broker.call(
      'skills.putTenant',
      {
        tenantId: 'tenant-b',
        name: 'tenant-b-meter',
        skill: skillMd('tenant-b-meter', 'Tenant b procedure for a missing meter reading.'),
      },
      { meta: { ...ADMIN } }
    );
    await settle();
    expect((await search('meter reading', 'tenant-b')).candidates.map((c) => c.id)).toEqual(
      expect.arrayContaining(['global/missing-meter-reading', 'tenant/tenant-b/tenant-b-meter'])
    );
    expect((await search('meter reading', 'tenant-a')).candidates.map((c) => c.id)).toEqual([
      'global/missing-meter-reading',
    ]);

    await broker.call(
      'skills.retireGlobal',
      { name: 'missing-meter-reading' },
      { meta: { ...ADMIN } }
    );
    await settle();
    expect((await search('meter reading', 'tenant-a')).candidates).toEqual([]);

    await broker.call('skills.purgeTenantSkills', { tenantId: 'tenant-b' }, { meta: { ...ADMIN } });
    await settle();
    expect((await search('meter reading', 'tenant-b')).candidates).toEqual([]);
  });

  test('status and rebuild are for platform administration only', async () => {
    await expect(
      broker.call('skill-index.status', {}, { meta: { ...USER } })
    ).rejects.toMatchObject({ code: 403 });
    const status = await broker.call('skill-index.status', {}, { meta: { ...ADMIN } });
    expect(status).toMatchObject({
      mode: 'lexical',
      embeddings: false,
      qdrant: { configured: false },
    });
    const rebuilt = await broker.call('skill-index.rebuild', {}, { meta: { ...ADMIN } });
    expect(rebuilt).toMatchObject({ skills: 0, mode: 'lexical' });
  });
});
