'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const YAML = require('yaml');
const {
  inspectPackage,
  loadPackage,
  PackageContractError,
} = require('../../src/case-packages/contract');
const { createPackageRuntime, resolveParams } = require('../../src/case-packages/runtime');

const SOURCE = path.join(__dirname, '..', '..', 'packages', 'netz-anschluss-begleiten');

function copyPackage(mutate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-'));
  fs.cpSync(SOURCE, dir, { recursive: true });
  mutate(dir);
  return dir;
}

function editYaml(file, change) {
  const data = YAML.parse(fs.readFileSync(file, 'utf8'));
  change(data);
  fs.writeFileSync(file, YAML.stringify(data));
}

describe('package contract', () => {
  it('loads the reference package', () => {
    const pkg = loadPackage(SOURCE);
    expect(pkg.manifest.id).toBe('netz-anschluss-begleiten');
    expect(pkg.rules.length).toBeGreaterThan(0);
  });

  it('rejects an unsupported contract major', () => {
    const dir = copyPackage((d) => editYaml(path.join(d, 'package.yaml'), (m) => (m.contract = 9)));
    expect(inspectPackage(dir).errors).toEqual([expect.stringMatching(/contract 9 not supported/)]);
  });

  it('rejects unknown operators, roles, case types and grounding sources', () => {
    const dir = copyPackage((d) => {
      editYaml(path.join(d, 'handover.yaml'), (h) => {
        h.triggers[0].role = 'nobody';
        h.triggers[1].when = { bigger: ['a', 1] };
      });
      editYaml(path.join(d, 'rules', 'fristen-und-reihenfolge.yaml'), (r) => {
        r.rules[0].grounding = ['unknown_source'];
      });
      editYaml(path.join(d, 'triggers', 'anmeldung.yaml'), (t) => (t.casetype = 'other'));
    });
    const { ok, errors } = inspectPackage(dir);
    expect(ok).toBe(false);
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/unknown role nobody/),
        expect.stringMatching(/unknown operator/),
        expect.stringMatching(/unknown grounding source unknown_source/),
        expect.stringMatching(/triggers.anmeldung_anlage: unknown case type other/),
      ])
    );
    expect(() => loadPackage(dir)).toThrow(PackageContractError);
  });

  it('requires triggers and tests', () => {
    const dir = copyPackage((d) => {
      fs.rmSync(path.join(d, 'tests'), { recursive: true });
      fs.rmSync(path.join(d, 'triggers'), { recursive: true });
    });
    expect(inspectPackage(dir).errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/at least one trigger/),
        expect.stringMatching(/at least one test file/),
      ])
    );
  });

  it('reports schema violations with their location', () => {
    const dir = copyPackage((d) =>
      editYaml(path.join(d, 'package.yaml'), (m) => {
        delete m.scope;
        m.surprise = true;
      })
    );
    const { errors } = inspectPackage(dir);
    expect(errors.join('\n')).toMatch(/package.yaml: must have required property 'scope'/);
    expect(errors.join('\n')).toMatch(/must NOT have additional properties/);
  });
});

describe('package runtime', () => {
  const runtime = createPackageRuntime(loadPackage(SOURCE));

  it('lets a tenant override only declared parameters', () => {
    const params = resolveParams(runtime.manifest, { handoverThresholdKw: 10, smallPlantKw: 99 });
    expect(params).toMatchObject({ handoverThresholdKw: 10, smallPlantKw: 30 });
    expect(resolveParams(runtime.manifest, { handoverThresholdKw: -1 }).handoverThresholdKw).toBe(
      30
    );
    expect(resolveParams(runtime.manifest, { handoverThresholdKw: '5' }).handoverThresholdKw).toBe(
      30
    );
  });

  it('evaluates a whole case', () => {
    const result = runtime.evaluateCase({
      facts: { vorhaben: ['pv'], pvLeistungKwp: 45, hausanschlussVorhanden: true },
      today: '2027-01-01',
    });
    expect(result.casetype).toBe('netzanschlussbegehren');
    expect(result.handovers.map((h) => h.id)).toEqual(['leistung_ueber_schwelle']);
    expect(result.note).toMatch(/Übergabenotiz an: Netzplanung/);
  });
});
