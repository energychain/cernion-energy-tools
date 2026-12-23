'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const YAML = require('yaml');
const { ServiceBroker } = require('moleculer');
const Packages = require('../services/packages.service');
const { readPackageFiles } = require('../src/case-packages/contract');
const { createRegistryClient } = require('../src/skills/registry-client');
const {
  packageAssigned,
  resolveProductModel,
  tenantProductModels,
} = require('../src/package-models');

const SOURCE = path.join(__dirname, '..', 'packages', 'netz-anschluss-begleiten');

const meta = (roles, tenantId = 't1', userId = 'u1') => ({
  meta: { authUser: { tenantId, userId, roles } },
});
const platformAdmin = meta(['ROLE_ADMIN'], 'platform', 'root');
const tenantAdmin = meta(['ROLE_TENANT_ADMIN']);

function neutralTask(id, modelId, version = '1.0.0') {
  const files = readPackageFiles(SOURCE);
  const manifest = YAML.parse(files['package.yaml']);
  files['package.yaml'] = YAML.stringify({ ...manifest, id, modelId, version });
  return files;
}

describe('packages service', () => {
  let broker;
  let dir;
  async function start() {
    broker = new ServiceBroker({ logger: false });
    broker.createService({ ...Packages, settings: { ...Packages.settings, dbPath: dir } });
    await broker.start();
  }

  const enable = (tenantId, packageId, enabled = true) =>
    broker.call(
      'packages.setupPut',
      { packageId, enabled },
      { meta: { authUser: { tenantId, userId: 'a', roles: ['ROLE_TENANT_ADMIN'] } } }
    );

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'packages-'));
    await start();
  });

  afterAll(async () => {
    await broker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('lists the built-in catalog for administrators only', async () => {
    const { packages } = await broker.call('packages.list', {}, tenantAdmin);
    expect(packages.map((p) => p.id)).toContain('netz-anschluss-begleiten');
    await expect(
      broker.call('packages.list', {}, meta(['ROLE_NETZ_KUNDENSERVICE']))
    ).rejects.toMatchObject({ code: 403 });
    const detail = await broker.call(
      'packages.get',
      { id: 'netz-anschluss-begleiten' },
      tenantAdmin
    );
    expect(detail).toMatchObject({ kind: 'task', base: null });
    expect(detail.rules.length).toBeGreaterThan(0);
  });

  it('imports through the contract check, platform admin only, and keeps versions immutable', async () => {
    const files = neutralTask('second-task', 'cernion-second-task');
    await expect(broker.call('packages.import', { files }, tenantAdmin)).rejects.toMatchObject({
      code: 403,
    });
    const first = await broker.call('packages.import', { files }, platformAdmin);
    expect(first).toMatchObject({ id: 'second-task', version: '1.0.0', unchanged: false });
    const again = await broker.call('packages.import', { files }, platformAdmin);
    expect(again.unchanged).toBe(true);
    await expect(
      broker.call('packages.import', { files: { ...files, 'README.md': 'x' } }, platformAdmin)
    ).rejects.toMatchObject({ code: 409 });
    await expect(
      broker.call('packages.import', { files: { ...files, 'scripts/x.sh': 'x' } }, platformAdmin)
    ).rejects.toMatchObject({
      code: 422,
      data: { errors: expect.arrayContaining(['scripts/x.sh: not a package file']) },
    });
  });

  it('keeps imported packages across a restart', async () => {
    await broker.stop();
    await start();
    const { packages } = await broker.call('packages.list', {}, tenantAdmin);
    expect(packages.find((p) => p.id === 'second-task')).toMatchObject({ source: 'import' });
  });

  it('resolves model ids through the catalog; every task package with a conversation answers', async () => {
    const product = await resolveProductModel(broker, 'cernion-netzanschluss-lotse');
    expect(product).toMatchObject({
      packageId: 'netz-anschluss-begleiten',
      modelId: 'cernion-netzanschluss-lotse',
    });
    expect(typeof product.adapter.complete).toBe('function');
    // Imported packages answer through the same generic turn; there is no per-package code.
    await expect(resolveProductModel(broker, 'cernion-second-task')).resolves.toMatchObject({
      packageId: 'second-task',
      adapter: product.adapter,
    });
    await expect(resolveProductModel(broker, 'unknown')).resolves.toBeNull();
  });

  it('offers product models by assignment and readiness', async () => {
    const ids = async (tenantId) => (await tenantProductModels(broker, tenantId)).map((m) => m.id);
    // Nothing is offered before the tenant enables it in its setup.
    expect(await ids('t1')).toEqual([]);
    await enable('t1', 'netz-anschluss-begleiten');
    await enable('t2', 'netz-anschluss-begleiten');
    expect(await ids('t1')).toEqual(['cernion-netzanschluss-lotse']);
    await enable('t1', 'netz-anschluss-begleiten', false);
    expect(await ids('t1')).toEqual([]);
    await enable('t1', 'netz-anschluss-begleiten');
    await enable('t1', 'second-task');

    await expect(
      broker.call(
        'packages.assignmentPut',
        { tenantId: 't1', packages: ['unknown'] },
        platformAdmin
      )
    ).rejects.toMatchObject({ code: 422 });
    await broker.call(
      'packages.assignmentPut',
      { tenantId: 't1', packages: ['second-task'] },
      platformAdmin
    );
    expect(await ids('t1')).toEqual(['cernion-second-task']);
    await expect(packageAssigned(broker, 't1', 'netz-anschluss-begleiten')).resolves.toBe(false);
    await expect(broker.call('packages.assignmentRead', {}, tenantAdmin)).resolves.toEqual({
      tenantId: 't1',
      assigned: ['second-task'],
    });
    expect(await ids('t2')).toEqual(['cernion-netzanschluss-lotse']);

    await broker.call('packages.assignmentDelete', { tenantId: 't1' }, platformAdmin);
    expect(await ids('t1')).toEqual(['cernion-netzanschluss-lotse', 'cernion-second-task']);
  });
});

describe('package models without the packages service', () => {
  it('fall back to the built-in catalog but offer nothing without a setup', async () => {
    const broker = new ServiceBroker({ logger: false });
    await broker.start();
    try {
      await expect(
        resolveProductModel(broker, 'cernion-netzanschluss-lotse')
      ).resolves.toMatchObject({
        packageId: 'netz-anschluss-begleiten',
      });
      await expect(tenantProductModels(broker, 't1')).resolves.toEqual([]);
      await expect(packageAssigned(broker, 't1', 'netz-anschluss-begleiten')).resolves.toBe(true);
    } finally {
      await broker.stop();
    }
  });
});

describe('registry package distribution', () => {
  it('signs on the registry and verifies hash and signature on the customer side', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-'));
    const broker = new ServiceBroker({ logger: false });
    const registry = require('../services/skill-registry.service');
    broker.createService({
      ...Packages,
      settings: { ...Packages.settings, dbPath: path.join(dbDir, 'packages') },
    });
    broker.createService({
      ...registry,
      settings: {
        ...registry.settings,
        dbPath: path.join(dbDir, 'registry'),
        role: 'registry',
        signingKey: pem,
        keyId: 'k1',
      },
    });
    await broker.start();
    const licence = {
      meta: {
        apiToken: { tenantId: 'customer', id: 'tok', scopes: ['read-only', 'skills-registry'] },
      },
    };
    let tamper = false;
    const fetchImpl = async (url) => {
      const route = new URL(url).pathname.replace('/api/registry/packages', '');
      const [, id, version] = route.split('/');
      const body = id
        ? await broker.call('skill-registry.packageVersion', { id, version }, licence)
        : await broker.call('skill-registry.packages', {}, licence);
      if (tamper && body.files) body.files['README.md'] = 'tampered';
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    };
    try {
      const client = createRegistryClient({
        url: 'https://registry.example',
        token: 't',
        publicKeys: { k1: publicKey.export({ type: 'spki', format: 'pem' }) },
        fetchImpl,
      });
      const { entries, rejected } = await client.packages();
      expect(rejected).toEqual([]);
      const entry = entries.find((e) => e.id === 'netz-anschluss-begleiten');
      const files = await client.packageFiles(entry);
      expect(Object.keys(files)).toContain('package.yaml');
      tamper = true;
      await expect(client.packageFiles(entry)).rejects.toThrow(/failed verification/);
      const unsigned = createRegistryClient({
        url: 'https://registry.example',
        token: 't',
        fetchImpl,
      });
      expect((await unsigned.packages()).entries).toEqual([]);
    } finally {
      await broker.stop();
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });
});
