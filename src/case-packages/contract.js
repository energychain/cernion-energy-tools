'use strict';

/**
 * Platform contract for Cernion packages.
 *
 * A package is configuration, not code: a manifest plus case types, rules, handover triggers,
 * triggers (typical inputs) and test cases as YAML. Generic engines in `src/case-engines/` evaluate
 * them. This module loads a package directory and checks it against the contract: JSON schemas,
 * condition syntax and cross references. A package that fails is not loaded.
 *
 * The contract has its own major version. A package names the major it was built for; the platform
 * accepts every major in SUPPORTED_MAJORS, so a breaking change can run next to the old one.
 */

const fs = require('fs');
const path = require('path');
const Ajv = require('ajv');
const YAML = require('yaml');
const { assertCondition } = require('../case-engines/conditions');

const CONTRACT_VERSION = '1.0.0';
const SUPPORTED_MAJORS = Object.freeze([1]);
const ENGINE_VERSIONS = Object.freeze({ checklist: 1, rules: 1, handover: 1, expertise: 1 });

const SCHEMA_DIR = path.join(__dirname, 'schemas');
const SCHEMA_NAMES = Object.freeze([
  'package',
  'casetype',
  'rules',
  'handover',
  'trigger',
  'tests',
]);

let validators = null;
function getValidators() {
  if (validators) return validators;
  const ajv = new Ajv({ allErrors: true, strict: false });
  validators = {};
  for (const name of SCHEMA_NAMES) {
    const schema = JSON.parse(
      fs.readFileSync(path.join(SCHEMA_DIR, `${name}.schema.json`), 'utf8')
    );
    validators[name] = ajv.compile(schema);
  }
  return validators;
}

class PackageContractError extends Error {
  constructor(packageDir, errors) {
    super(`Package ${path.basename(packageDir)} violates the contract:\n- ${errors.join('\n- ')}`);
    this.name = 'PackageContractError';
    this.errors = errors;
  }
}

function readYaml(file) {
  return YAML.parse(fs.readFileSync(file, 'utf8'));
}

function readDirYaml(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort()
    .map((name) => ({ file: name, data: readYaml(path.join(dir, name)) }));
}

function schemaErrors(name, data, where) {
  const validate = getValidators()[name];
  if (validate(data)) return [];
  return validate.errors.map((e) => `${where}${e.instancePath || ''}: ${e.message}`);
}

function conditionErrors(condition, where) {
  try {
    assertCondition(condition, where);
    return [];
  } catch (error) {
    return [error.message];
  }
}

function duplicates(ids) {
  const seen = new Set();
  return ids.filter((id) => (seen.has(id) ? true : (seen.add(id), false)));
}

function checkManifest(manifest, errors) {
  if (!SUPPORTED_MAJORS.includes(manifest.contract))
    errors.push(
      `package.yaml: contract ${manifest.contract} not supported (platform ${CONTRACT_VERSION}, accepts ${SUPPORTED_MAJORS.join(', ')})`
    );
  for (const [engine, version] of Object.entries(manifest.engines || {})) {
    if (!(engine in ENGINE_VERSIONS) || version > ENGINE_VERSIONS[engine])
      errors.push(`package.yaml: engine ${engine} v${version} not available`);
  }
  for (const name of manifest.tenantExtensions?.params || []) {
    if (!manifest.params?.[name]?.tenantOverride)
      errors.push(`package.yaml: tenant param ${name} is not declared with tenantOverride`);
  }
}

function checkCasetype(casetype, where, errors) {
  const typeIds = casetype.types.map((t) => t.id);
  for (const id of duplicates(casetype.items.map((i) => i.id)))
    errors.push(`${where}: duplicate item ${id}`);
  if (!casetype.items.some((i) => i.anchor))
    errors.push(`${where}: no anchor item asks for the case type`);
  for (const item of casetype.items) {
    errors.push(...conditionErrors(item.done, `${where}.items.${item.id}.done`));
    if (Array.isArray(item.appliesTo))
      for (const type of item.appliesTo)
        if (!typeIds.includes(type))
          errors.push(`${where}.items.${item.id}: unknown case type ${type}`);
  }
  for (const def of casetype.derived || [])
    if (def.when !== undefined)
      errors.push(...conditionErrors(def.when, `${where}.derived.${def.id}`));
}

function checkRules(rules, casetypeIds, groundingIds, errors) {
  for (const id of duplicates(rules.map((r) => r.id))) errors.push(`rules: duplicate rule ${id}`);
  for (const rule of rules) {
    const where = `rules.${rule.id}`;
    errors.push(...conditionErrors(rule.when, `${where}.when`));
    (rule.collect || []).forEach((c, i) =>
      errors.push(...conditionErrors(c.when, `${where}.collect[${i}]`))
    );
    rule.variants.forEach((v, i) =>
      errors.push(...conditionErrors(v.when, `${where}.variants[${i}]`))
    );
    for (const ref of rule.grounding)
      if (!groundingIds.includes(ref)) errors.push(`${where}: unknown grounding source ${ref}`);
    for (const ct of rule.casetypes || [])
      if (!casetypeIds.includes(ct)) errors.push(`${where}: unknown case type ${ct}`);
  }
}

function checkHandover(handover, errors) {
  for (const id of duplicates(handover.triggers.map((t) => t.id)))
    errors.push(`handover: duplicate trigger ${id}`);
  for (const trigger of handover.triggers) {
    if (!(trigger.role in handover.roles))
      errors.push(`handover.${trigger.id}: unknown role ${trigger.role}`);
    errors.push(...conditionErrors(trigger.when, `handover.${trigger.id}.when`));
  }
}

/**
 * Load and check a package directory.
 * @returns {{ ok: boolean, errors: string[], pkg: object|null }}
 */
function inspectPackage(packageDir) {
  const errors = [];
  const manifestFile = path.join(packageDir, 'package.yaml');
  if (!fs.existsSync(manifestFile))
    return { ok: false, errors: ['package.yaml missing'], pkg: null };
  let manifest;
  let casetypeFiles;
  let ruleFiles;
  let handover;
  let triggerFiles;
  let testFiles;
  try {
    manifest = readYaml(manifestFile);
    casetypeFiles = readDirYaml(path.join(packageDir, 'casetypes'));
    ruleFiles = readDirYaml(path.join(packageDir, 'rules'));
    const handoverFile = path.join(packageDir, 'handover.yaml');
    handover = fs.existsSync(handoverFile) ? readYaml(handoverFile) : { roles: {}, triggers: [] };
    triggerFiles = readDirYaml(path.join(packageDir, 'triggers'));
    testFiles = readDirYaml(path.join(packageDir, 'tests'));
  } catch (error) {
    return { ok: false, errors: [`YAML: ${error.message}`], pkg: null };
  }

  errors.push(...schemaErrors('package', manifest, 'package.yaml'));
  casetypeFiles.forEach(({ file, data }) =>
    errors.push(...schemaErrors('casetype', data, `casetypes/${file}`))
  );
  ruleFiles.forEach(({ file, data }) =>
    errors.push(...schemaErrors('rules', data, `rules/${file}`))
  );
  if (fs.existsSync(path.join(packageDir, 'handover.yaml')))
    errors.push(...schemaErrors('handover', handover, 'handover.yaml'));
  triggerFiles.forEach(({ file, data }) =>
    errors.push(...schemaErrors('trigger', data, `triggers/${file}`))
  );
  testFiles.forEach(({ file, data }) =>
    errors.push(...schemaErrors('tests', data, `tests/${file}`))
  );
  if (!casetypeFiles.length) errors.push('casetypes/: at least one case type is required');
  if (!triggerFiles.length) errors.push('triggers/: at least one trigger is required');
  if (!testFiles.length) errors.push('tests/: at least one test file is required');
  if (errors.length) return { ok: false, errors, pkg: null };

  checkManifest(manifest, errors);
  const casetypes = {};
  for (const { file, data } of casetypeFiles) {
    if (casetypes[data.id]) errors.push(`casetypes/${file}: duplicate case type ${data.id}`);
    casetypes[data.id] = data;
    checkCasetype(data, `casetypes/${file}`, errors);
  }
  const rules = ruleFiles.flatMap(({ data }) => data.rules);
  checkRules(
    rules,
    Object.keys(casetypes),
    manifest.grounding.map((g) => g.id),
    errors
  );
  checkHandover(handover, errors);
  const triggers = triggerFiles.map(({ data }) => data);
  for (const trigger of triggers)
    if (!casetypes[trigger.casetype])
      errors.push(`triggers.${trigger.id}: unknown case type ${trigger.casetype}`);
  const tests = testFiles.flatMap(({ data }) => data.cases);
  for (const test of tests)
    if (!casetypes[test.casetype])
      errors.push(`tests.${test.id}: unknown case type ${test.casetype}`);

  if (errors.length) return { ok: false, errors, pkg: null };
  return {
    ok: true,
    errors: [],
    pkg: { dir: packageDir, manifest, casetypes, rules, handover, triggers, tests },
  };
}

function loadPackage(packageDir) {
  const result = inspectPackage(packageDir);
  if (!result.ok) throw new PackageContractError(packageDir, result.errors);
  return result.pkg;
}

module.exports = {
  CONTRACT_VERSION,
  SUPPORTED_MAJORS,
  ENGINE_VERSIONS,
  PackageContractError,
  inspectPackage,
  loadPackage,
};
