'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ServiceBroker } = require('moleculer');
const { computeHeaderHash, computeContentHash } = require('../src/skills/skill-format');
const { verify } = require('../src/skills/skill-signature');
const { isSkillsRegistryReport } = require('../src/gateway-request-classifiers');

// Skill Registry role (docs/skills/contract.md section 5). Synthetic skills and keys only.
const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const PRIVATE_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const PUBLIC_KEYS = { 'reg-test': publicKey.export({ type: 'spki', format: 'pem' }) };

const skillMd = (name, version) =>
  [
    '---',
    `name: ${name}`,
    'description: Explains a synthetic procedure. Use when testing the registry.',
    'license: Proprietary (synthetic)',
    'metadata:',
    `  version: '${version}'`,
    "  cet-domains: 'abrechnung'",
    '---',
    '',
    '## Procedure',
    '',
    `1. Synthetic step ${version}.`,
    '',
  ].join('\n');

function startBroker(dir, env) {
  Object.assign(process.env, {
    SKILLS_DB_PATH: path.join(dir, 'skills'),
    SKILLS_REGISTRY_DB_PATH: path.join(dir, 'registry'),
    ...env,
  });
  jest.resetModules();
  const broker = new ServiceBroker({ logger: false, transporter: null });
  broker.createService(require('../services/skills.service'));
  broker.createService(require('../services/skill-registry.service'));
  return broker;
}

const ENV_KEYS = [
  'SKILLS_DB_PATH',
  'SKILLS_REGISTRY_DB_PATH',
  'SKILLS_ROLE',
  'SKILLS_REGISTRY_SIGNING_KEY',
  'SKILLS_REGISTRY_KEY_ID',
];

describe('skill registry role', () => {
  let broker;
  let dir;
  const ADMIN = { apiToken: { id: 'admin-1', tenantId: 'platform', roles: ['ROLE_ADMIN'] } };
  const LICENCE = {
    apiToken: {
      id: 'lic-1',
      tenantId: 'licensee-1',
      scope: 'read-only',
      scopes: ['read-only', 'skills-registry'],
    },
  };
  const NO_LICENCE = {
    apiToken: { id: 'tok-2', tenantId: 'licensee-2', scope: 'read-only', scopes: ['read-only'] },
  };
  const call = (action, params, meta) => broker.call(action, params, { meta: { ...meta } });

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-skill-registry-'));
    broker = startBroker(dir, {
      SKILLS_ROLE: 'registry',
      SKILLS_REGISTRY_SIGNING_KEY: PRIVATE_PEM,
      SKILLS_REGISTRY_KEY_ID: 'reg-test',
    });
    await broker.start();
    await call('skills.putGlobal', { name: 'reg-skill', skill: skillMd('reg-skill', '1') }, ADMIN);
    await call('skills.putGlobal', { name: 'reg-skill', skill: skillMd('reg-skill', '2') }, ADMIN);
    await call(
      'skills.putGlobal',
      { name: 'reg-retired', skill: skillMd('reg-retired', '1') },
      ADMIN
    );
    await call('skills.retireGlobal', { name: 'reg-retired' }, ADMIN);
    await call(
      'skills.putTenant',
      { tenantId: 'tenant-x', name: 'tenant-only', skill: skillMd('tenant-only', '1') },
      ADMIN
    );
  });

  afterAll(async () => {
    await broker.stop();
    for (const key of ENV_KEYS) delete process.env[key];
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the catalog is complete, signed, verifiable and holds no tenant skills', async () => {
    const catalog = await call('skill-registry.catalog', {}, LICENCE);
    expect(catalog.complete).toBe(true);
    expect(catalog.skills.map((s) => `${s.name}@${s.version}:${s.status}`).sort()).toEqual([
      'reg-retired@1:retired',
      'reg-skill@2:active',
    ]);
    for (const entry of catalog.skills) {
      expect(verify(entry, PUBLIC_KEYS)).toBe(true);
      expect(computeHeaderHash(entry)).toBe(entry.headerHash);
    }
    const tampered = { ...catalog.skills[0], description: 'changed in transit' };
    expect(computeHeaderHash(tampered)).not.toBe(tampered.headerHash);
    expect(verify({ ...catalog.skills[0], contentHash: 'sha256:00' }, PUBLIC_KEYS)).toBe(false);
  });

  test('since returns only changes and a cursor', async () => {
    const full = await call('skill-registry.catalog', {}, LICENCE);
    const none = await call('skill-registry.catalog', { since: full.cursor }, LICENCE);
    expect(none).toMatchObject({ complete: false, skills: [], cursor: full.cursor });
  });

  test('a version is served with body, references and a matching content hash', async () => {
    const v1 = await call('skill-registry.version', { name: 'reg-skill', version: 1 }, LICENCE);
    expect(v1.skill).toContain('Synthetic step 1.');
    expect(computeContentHash(v1.skill, [])).toBe(v1.contentHash);
    expect(verify(v1, PUBLIC_KEYS)).toBe(true);
    await expect(
      call('skill-registry.version', { name: 'tenant-only', version: 1 }, LICENCE)
    ).rejects.toMatchObject({ code: 404 });
  });

  test('without the licence scope nothing is served', async () => {
    await expect(call('skill-registry.catalog', {}, NO_LICENCE)).rejects.toMatchObject({
      code: 403,
      type: 'SKILL_LICENCE_REQUIRED',
    });
    await expect(
      call('skill-registry.version', { name: 'reg-skill', version: 2 }, NO_LICENCE)
    ).rejects.toMatchObject({ code: 403 });
  });

  test('activation reports are validated, idempotent and summarised for administration', async () => {
    const instanceId = '9f1c2b7e-1d2a-4c3b-9a8e-0b1c2d3e4f50';
    const today = new Date().toISOString().slice(0, 10);
    const report = { day: today, name: 'reg-skill', version: 2, activations: 5, tenants: 2 };
    const meta = { ...LICENCE };
    expect(
      await broker.call(
        'skill-registry.reportActivations',
        { instanceId, reports: [report] },
        { meta }
      )
    ).toEqual({ accepted: 1 });
    expect(meta.$statusCode).toBe(202);
    // A resent report replaces the earlier one.
    await call(
      'skill-registry.reportActivations',
      { instanceId, reports: [{ ...report, activations: 7 }] },
      LICENCE
    );
    const summary = await call('skill-registry.activationSummary', {}, ADMIN);
    expect(summary.items).toEqual([
      {
        name: 'reg-skill',
        version: 2,
        activations: 7,
        instances: 1,
        licensees: 1,
        lastDay: today,
      },
    ]);

    for (const bad of [
      { instanceId: 'not-a-uuid', reports: [report] },
      { instanceId, reports: [{ ...report, day: '1999-01-01' }] },
      { instanceId, reports: [{ ...report, activations: -1 }] },
      { instanceId, reports: [{ ...report, name: 'Bad Name' }] },
      { instanceId, reports: [{ ...report, question: undefined, version: 0 }] },
    ]) {
      await expect(call('skill-registry.reportActivations', bad, LICENCE)).rejects.toMatchObject({
        code: 400,
      });
    }
    await expect(
      call('skill-registry.reportActivations', { instanceId, reports: [report] }, NO_LICENCE)
    ).rejects.toMatchObject({ code: 403 });
    await expect(call('skill-registry.activationSummary', {}, LICENCE)).rejects.toMatchObject({
      code: 403,
    });
  });

  test('the gateway exception covers exactly the activation report', () => {
    expect(isSkillsRegistryReport('POST', '/api/registry/activations')).toBe(true);
    expect(isSkillsRegistryReport('POST', '/api/registry/activations?x=1')).toBe(true);
    expect(isSkillsRegistryReport('PUT', '/api/registry/activations')).toBe(false);
    expect(isSkillsRegistryReport('POST', '/api/registry/activations/summary')).toBe(false);
    expect(isSkillsRegistryReport('POST', '/api/skills/global/x')).toBe(false);
  });
});

describe('skill registry role switched off', () => {
  let broker;
  let dir;
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-skill-registry-off-'));
    broker = startBroker(dir, {});
    await broker.start();
  });
  afterAll(async () => {
    await broker.stop();
    for (const key of ENV_KEYS) delete process.env[key];
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('every registry endpoint answers 404', async () => {
    const meta = {
      apiToken: { id: 'lic', tenantId: 't', scopes: ['read-only', 'skills-registry'] },
    };
    for (const [action, params] of [
      ['catalog', {}],
      ['version', { name: 'x', version: 1 }],
      ['reportActivations', { instanceId: 'x', reports: [] }],
      ['activationSummary', {}],
    ]) {
      await expect(
        broker.call(`skill-registry.${action}`, params, { meta: { ...meta } })
      ).rejects.toMatchObject({ code: 404 });
    }
  });
});
