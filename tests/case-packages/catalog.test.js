'use strict';

const crypto = require('crypto');
const path = require('path');
const YAML = require('yaml');
const { readPackageFiles, inspectFiles } = require('../../src/case-packages/contract');
const { createPackageCatalog, builtinCatalog } = require('../../src/case-packages/catalog');
const { signPackage, verifyPackage, sign } = require('../../src/skills/skill-signature');

const SOURCE = path.join(__dirname, '..', '..', 'packages', 'netz-anschluss-begleiten');

// A neutral base package: shared params, grounding and roles of a family.
const baseFiles = (change = (m) => m) => ({
  'package.yaml': YAML.stringify(
    change({
      id: 'family-base',
      version: '1.2.0',
      contract: 1,
      kind: 'base',
      title: 'Family base',
      family: 'netz',
      engines: {},
      params: { sharedLimit: { default: 10, tenantOverride: true } },
      setup: { requires: ['operator.profile'] },
      scope: { includes: ['shared basics'], excludes: ['binding prices'] },
      grounding: [
        {
          id: 'shared_source',
          title: 'Shared source',
          layer: 'branche',
          asOf: '2026-12-22',
          review: 'entwurf',
        },
      ],
      review: { status: 'entwurf' },
    })
  ),
  'handover.yaml': YAML.stringify({
    roles: { review: 'Review desk', netzplanung: 'Base label' },
    triggers: [],
  }),
});

function taskFiles(change = (m) => m) {
  const files = readPackageFiles(SOURCE);
  const manifest = YAML.parse(files['package.yaml']);
  files['package.yaml'] = YAML.stringify(change(manifest));
  return files;
}

describe('package files and extends', () => {
  it('refuses files outside the contract (scripts, other folders)', () => {
    const files = { ...taskFiles(), 'scripts/run.sh': 'echo', 'casetypes/X.yaml': 'a: 1' };
    const { ok, errors } = inspectFiles(files);
    expect(ok).toBe(false);
    expect(errors).toEqual(
      expect.arrayContaining([
        'scripts/run.sh: not a package file',
        'casetypes/X.yaml: not a package file',
      ])
    );
  });

  it('accepts a base package without case work and refuses one with case types or a model id', () => {
    expect(inspectFiles(baseFiles()).ok).toBe(true);
    const withModel = inspectFiles(baseFiles((m) => ({ ...m, modelId: 'x' })));
    expect(withModel.errors).toEqual(['package.yaml: a base package has no modelId']);
    const withCase = inspectFiles({ ...baseFiles(), 'casetypes/a.yaml': 'id: a' });
    expect(withCase.errors).toContain(
      'a base package contains no case types, rules, triggers or tests'
    );
  });

  it('merges a base into a task package; the task package wins', () => {
    const catalog = createPackageCatalog();
    expect(catalog.add(baseFiles()).ok).toBe(true);
    const result = catalog.add(taskFiles((m) => ({ ...m, extends: 'family-base@1' })));
    expect(result.ok).toBe(true);
    const { pkg } = result;
    expect(pkg.base).toEqual({ id: 'family-base', version: '1.2.0' });
    expect(pkg.manifest.params.sharedLimit.default).toBe(10);
    expect(pkg.manifest.params.handoverThresholdKw.default).toBe(30);
    expect(pkg.manifest.grounding.map((g) => g.id)).toContain('shared_source');
    expect(pkg.manifest.setup.requires).toEqual(['operator.profile', 'operator.marketRole:VNB']);
    expect(pkg.manifest.scope.excludes).toContain('binding prices');
    expect(pkg.handover.roles.review).toBe('Review desk');
    expect(pkg.handover.roles.netzplanung).toBe('Netzplanung');
  });

  it('lets task rules cite grounding sources of the base', () => {
    const catalog = createPackageCatalog();
    catalog.add(baseFiles());
    const files = taskFiles((m) => ({ ...m, extends: 'family-base' }));
    const rules = YAML.parse(files['rules/fristen-und-reihenfolge.yaml']);
    rules.rules[0].grounding = ['shared_source'];
    files['rules/fristen-und-reihenfolge.yaml'] = YAML.stringify(rules);
    expect(catalog.add(files).ok).toBe(true);
    expect(inspectFiles(files).errors).toEqual([
      'package.yaml: base package family-base not found',
    ]);
  });

  it('refuses a base of another family, major or kind', () => {
    const catalog = createPackageCatalog();
    catalog.add(baseFiles((m) => ({ ...m, family: 'vertrieb' })));
    expect(catalog.add(taskFiles((m) => ({ ...m, extends: 'family-base@2' }))).errors).toEqual([
      'package.yaml: base package family-base@2 not found',
    ]);
    expect(catalog.add(taskFiles((m) => ({ ...m, extends: 'family-base' }))).errors).toEqual([
      'package.yaml: base family-base belongs to family vertrieb',
    ]);
    const other = createPackageCatalog();
    other.add(taskFiles());
    const chained = taskFiles((m) => ({
      ...m,
      id: 'second',
      modelId: 'second-model',
      extends: 'netz-anschluss-begleiten',
    }));
    expect(other.add(chained).errors).toEqual([
      'package.yaml: netz-anschluss-begleiten is not a base package',
    ]);
  });
});

describe('package catalog', () => {
  it('keeps a version immutable and is idempotent for the same content', () => {
    const catalog = createPackageCatalog();
    const files = taskFiles();
    expect(catalog.add(files).ok).toBe(true);
    expect(catalog.add(files)).toMatchObject({ ok: true, unchanged: true });
    const changed = { ...files, 'README.md': 'changed' };
    expect(catalog.add(changed).errors).toEqual([
      'netz-anschluss-begleiten 0.1.0 exists with other content; raise the version',
    ]);
  });

  it('serves the newest version of a model id and keeps model ids unique', () => {
    const catalog = createPackageCatalog();
    catalog.add(taskFiles());
    catalog.add(taskFiles((m) => ({ ...m, version: '0.2.0' })));
    expect(catalog.byModel('cernion-netzanschluss-lotse').manifest.version).toBe('0.2.0');
    expect(catalog.get('netz-anschluss-begleiten', '0.1.0').manifest.version).toBe('0.1.0');
    expect(catalog.list()[0]).toMatchObject({
      id: 'netz-anschluss-begleiten',
      versions: ['0.2.0', '0.1.0'],
    });
    const taken = catalog.add(taskFiles((m) => ({ ...m, id: 'other-package' })));
    expect(taken.errors).toEqual([
      'modelId cernion-netzanschluss-lotse belongs to package netz-anschluss-begleiten',
    ]);
    expect(catalog.byModel('unknown')).toBeNull();
  });

  it('loads the built-in packages', () => {
    const entry = builtinCatalog()
      .list()
      .find((e) => e.id === 'netz-anschluss-begleiten');
    expect(entry).toMatchObject({
      kind: 'task',
      source: 'builtin',
      modelId: 'cernion-netzanschluss-lotse',
    });
    expect(entry.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('package signatures', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const keys = { k1: publicKey.export({ type: 'spki', format: 'pem' }) };
  const entry = { id: 'p', version: '1.0.0', contentHash: 'a'.repeat(64) };

  it('verifies a package signature and rejects tampering or a skill signature', () => {
    const signature = signPackage(entry, privateKey);
    expect(verifyPackage({ ...entry, keyId: 'k1', signature }, keys)).toBe(true);
    expect(verifyPackage({ ...entry, version: '1.0.1', keyId: 'k1', signature }, keys)).toBe(false);
    const skillSignature = sign(
      { name: 'p', version: '1.0.0', headerHash: 'x', contentHash: entry.contentHash },
      privateKey
    );
    expect(verifyPackage({ ...entry, keyId: 'k1', signature: skillSignature }, keys)).toBe(false);
  });
});
