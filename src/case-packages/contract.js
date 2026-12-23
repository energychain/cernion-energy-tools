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

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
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
  'conversation',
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

// Files a package may contain. Anything else (scripts, binaries, other folders) is refused: a
// package is configuration only.
const FILE_PATTERN =
  /^(package\.yaml|handover\.yaml|conversation\.yaml|README\.md|(casetypes|rules|triggers|tests)\/[a-z0-9][a-z0-9_.-]*\.ya?ml)$/;
// Code-point order: deterministic on every platform and locale (the content hash depends on it).
const byCodePoint = (a, b) => (a < b ? -1 : Number(a > b));

const FILE_LIMITS = Object.freeze({ files: 64, fileBytes: 256 * 1024, totalBytes: 1024 * 1024 });

/** Reads a package directory into a file map { relativePath: text } of contract files. */
function readPackageFiles(packageDir) {
  const files = {};
  const add = (rel) => {
    files[rel] = fs.readFileSync(path.join(packageDir, rel), 'utf8');
  };
  for (const name of ['package.yaml', 'handover.yaml', 'conversation.yaml', 'README.md'])
    if (fs.existsSync(path.join(packageDir, name))) add(name);
  for (const sub of ['casetypes', 'rules', 'triggers', 'tests']) {
    const dir = path.join(packageDir, sub);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir).sort(byCodePoint))
      if (/\.ya?ml$/.test(name)) add(`${sub}/${name}`);
  }
  return files;
}

function fileMapErrors(files) {
  if (!files || typeof files !== 'object' || Array.isArray(files))
    return ['files must be an object of path → text'];
  const errors = [];
  const entries = Object.entries(files);
  if (entries.length > FILE_LIMITS.files)
    errors.push(`too many files (${entries.length}, at most ${FILE_LIMITS.files})`);
  let total = 0;
  for (const [rel, text] of entries) {
    if (!FILE_PATTERN.test(rel)) errors.push(`${rel}: not a package file`);
    if (typeof text !== 'string') {
      errors.push(`${rel}: content must be text`);
      continue;
    }
    const bytes = Buffer.byteLength(text, 'utf8');
    total += bytes;
    if (bytes > FILE_LIMITS.fileBytes)
      errors.push(`${rel}: larger than ${FILE_LIMITS.fileBytes} bytes`);
  }
  if (total > FILE_LIMITS.totalBytes)
    errors.push(`package larger than ${FILE_LIMITS.totalBytes} bytes`);
  return errors;
}

/** sha256 over the sorted file map; identifies one package version's content. */
function contentHash(files) {
  const hash = crypto.createHash('sha256');
  for (const rel of Object.keys(files).sort(byCodePoint)) hash.update(`${rel}\n${files[rel]}\n\0`);
  return hash.digest('hex');
}

function parseYamlGroup(files, sub) {
  return Object.keys(files)
    .filter((rel) => rel.startsWith(`${sub}/`))
    .sort(byCodePoint)
    .map((rel) => ({ file: rel.slice(sub.length + 1), data: YAML.parse(files[rel]) }));
}

/** "id" or "id@major" → { id, major|null }. */
function parseBaseRef(ref) {
  const [id, major] = String(ref).split('@');
  return { id, major: major === undefined ? null : Number(major) };
}

function majorOf(version) {
  return Number(String(version).split('.')[0]);
}

// A base contributes what task packages of one family share. The task package wins on conflicts.
function mergeBase(manifest, handover, base) {
  const byId = new Map(base.manifest.grounding.map((g) => [g.id, g]));
  for (const g of manifest.grounding) byId.set(g.id, g);
  const union = (a = [], b = []) => [...new Set([...a, ...b])];
  return {
    manifest: {
      ...manifest,
      params: { ...base.manifest.params, ...manifest.params },
      grounding: [...byId.values()],
      setup: {
        requires: union(base.manifest.setup?.requires, manifest.setup?.requires),
        recommends: union(base.manifest.setup?.recommends, manifest.setup?.recommends),
      },
      scope: {
        includes: manifest.scope.includes,
        excludes: union(base.manifest.scope.excludes, manifest.scope.excludes),
      },
    },
    handover: {
      roles: { ...base.handover.roles, ...handover.roles },
      triggers: handover.triggers,
    },
  };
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
  const typeIds = new Set(casetype.types.map((t) => t.id));
  for (const id of duplicates(casetype.items.map((i) => i.id)))
    errors.push(`${where}: duplicate item ${id}`);
  if (!casetype.items.some((i) => i.anchor))
    errors.push(`${where}: no anchor item asks for the case type`);
  for (const item of casetype.items) {
    errors.push(...conditionErrors(item.done, `${where}.items.${item.id}.done`));
    if (Array.isArray(item.appliesTo))
      for (const type of item.appliesTo)
        if (!typeIds.has(type)) errors.push(`${where}.items.${item.id}: unknown case type ${type}`);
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

function checkBase(manifest, base, errors) {
  if (manifest.kind === 'base') {
    errors.push('package.yaml: a base package cannot extend another package');
    return null;
  }
  const ref = parseBaseRef(manifest.extends);
  if (!base) {
    errors.push(`package.yaml: base package ${manifest.extends} not found`);
    return null;
  }
  if (base.manifest.kind !== 'base') errors.push(`package.yaml: ${ref.id} is not a base package`);
  if (ref.major !== null && majorOf(base.manifest.version) !== ref.major)
    errors.push(
      `package.yaml: base ${ref.id} ${base.manifest.version} does not match @${ref.major}`
    );
  if (base.manifest.family !== manifest.family)
    errors.push(`package.yaml: base ${ref.id} belongs to family ${base.manifest.family}`);
  if (base.manifest.contract !== manifest.contract)
    errors.push(`package.yaml: base ${ref.id} was built for contract ${base.manifest.contract}`);
  return base;
}

// A conversation needs a case type with a fact schema whose types fact lists the case types.
function checkConversation(conversation, casetypes, manifest, errors) {
  if (!conversation) {
    if (manifest.modelId) errors.push('conversation.yaml: a package with a modelId needs one');
    return;
  }
  if (!manifest.modelId) errors.push('conversation.yaml: the package declares no modelId');
  const casetype = casetypes[conversation.casetype];
  if (!casetype) {
    errors.push(`conversation.yaml: unknown case type ${conversation.casetype}`);
    return;
  }
  const facts = casetype.facts || {};
  if (!Object.keys(facts).length)
    errors.push(`casetypes/${casetype.id}: a conversation needs a facts schema`);
  else if (facts[casetype.typesFact]?.type !== 'types')
    errors.push(`casetypes/${casetype.id}: fact ${casetype.typesFact} must have type types`);
  for (const [name, spec] of Object.entries(facts))
    if (spec.type === 'enum' && !spec.values?.length)
      errors.push(`casetypes/${casetype.id}.facts.${name}: an enum needs values`);
}

const fail = (errors) => ({ ok: false, errors, pkg: null });

// Parse every YAML file of the map; throws on a syntax error.
function parseFiles(files) {
  const hasHandover = typeof files['handover.yaml'] === 'string';
  const hasConversation = typeof files['conversation.yaml'] === 'string';
  return {
    conversation: hasConversation ? YAML.parse(files['conversation.yaml']) : null,
    manifest: YAML.parse(files['package.yaml']),
    hasHandover,
    handover: hasHandover ? YAML.parse(files['handover.yaml']) : { roles: {}, triggers: [] },
    casetypeFiles: parseYamlGroup(files, 'casetypes'),
    ruleFiles: parseYamlGroup(files, 'rules'),
    triggerFiles: parseYamlGroup(files, 'triggers'),
    testFiles: parseYamlGroup(files, 'tests'),
  };
}

const GROUP_SCHEMAS = Object.freeze([
  ['casetypeFiles', 'casetype', 'casetypes'],
  ['ruleFiles', 'rules', 'rules'],
  ['triggerFiles', 'trigger', 'triggers'],
  ['testFiles', 'tests', 'tests'],
]);

function schemaCheck(parsed) {
  const errors = schemaErrors('package', parsed.manifest, 'package.yaml');
  for (const [group, schema, dirName] of GROUP_SCHEMAS)
    for (const { file, data } of parsed[group])
      errors.push(...schemaErrors(schema, data, `${dirName}/${file}`));
  if (parsed.hasHandover)
    errors.push(...schemaErrors('handover', parsed.handover, 'handover.yaml'));
  if (parsed.conversation)
    errors.push(...schemaErrors('conversation', parsed.conversation, 'conversation.yaml'));
  return errors;
}

// What a package of its kind must (task) or must not (base) contain.
function kindCheck(kind, parsed) {
  const { manifest, handover, casetypeFiles, ruleFiles, triggerFiles, testFiles } = parsed;
  const errors = [];
  if (kind === 'base') {
    // A base package carries shared params, grounding and roles; no case work of its own.
    if (casetypeFiles.length || ruleFiles.length || triggerFiles.length || testFiles.length)
      errors.push('a base package contains no case types, rules, triggers or tests');
    if (manifest?.modelId) errors.push('package.yaml: a base package has no modelId');
    if (parsed.hasHandover && handover?.triggers?.length)
      errors.push('handover.yaml: a base package defines roles only');
    if (parsed.conversation) errors.push('conversation.yaml: a base package has no conversation');
    return errors;
  }
  if (!casetypeFiles.length) errors.push('casetypes/: at least one case type is required');
  if (!triggerFiles.length) errors.push('triggers/: at least one trigger is required');
  if (!testFiles.length) errors.push('tests/: at least one test file is required');
  return errors;
}

function collectCasetypes(casetypeFiles, errors) {
  const casetypes = {};
  for (const { file, data } of casetypeFiles) {
    if (casetypes[data.id]) errors.push(`casetypes/${file}: duplicate case type ${data.id}`);
    casetypes[data.id] = data;
    checkCasetype(data, `casetypes/${file}`, errors);
  }
  return casetypes;
}

function checkRefs(entries, casetypes, label, errors) {
  for (const entry of entries)
    if (!casetypes[entry.casetype])
      errors.push(`${label}.${entry.id}: unknown case type ${entry.casetype}`);
}

// Cross checks after `extends` is merged: manifest, case types, rules, handover, references.
function crossCheck({ manifest, handover }, parsed) {
  const errors = [];
  checkManifest(manifest, errors);
  const casetypes = collectCasetypes(parsed.casetypeFiles, errors);
  const rules = parsed.ruleFiles.flatMap(({ data }) => data.rules);
  checkRules(
    rules,
    Object.keys(casetypes),
    manifest.grounding.map((g) => g.id),
    errors
  );
  checkHandover(handover, errors);
  const triggers = parsed.triggerFiles.map(({ data }) => data);
  checkRefs(triggers, casetypes, 'triggers', errors);
  const tests = parsed.testFiles.flatMap(({ data }) => data.cases);
  checkRefs(tests, casetypes, 'tests', errors);
  checkConversation(parsed.conversation, casetypes, manifest, errors);
  return { errors, casetypes, rules, triggers, tests };
}

/**
 * Check a package given as a file map { relativePath: text }.
 * @param {object} files
 * @param {object} [options]
 * @param {(ref: {id: string, major: number|null}) => object|null} [options.resolveBase]
 *   returns a loaded base package for `extends`
 * @param {string} [options.dir] directory the files came from (kept on the result)
 * @returns {{ ok: boolean, errors: string[], pkg: object|null }}
 */
function inspectFiles(files, { resolveBase, dir = null } = {}) {
  const fileErrors = fileMapErrors(files);
  if (fileErrors.length) return fail(fileErrors);
  if (typeof files['package.yaml'] !== 'string') return fail(['package.yaml missing']);
  let parsed;
  try {
    parsed = parseFiles(files);
  } catch (error) {
    return fail([`YAML: ${error.message}`]);
  }
  const kind = parsed.manifest?.kind || 'task';
  const structural = [...schemaCheck(parsed), ...kindCheck(kind, parsed)];
  if (structural.length) return fail(structural);

  let merged = { manifest: parsed.manifest, handover: parsed.handover };
  let base = null;
  if (parsed.manifest.extends) {
    const baseErrors = [];
    const ref = parseBaseRef(parsed.manifest.extends);
    base = checkBase(parsed.manifest, resolveBase ? resolveBase(ref) : null, baseErrors);
    if (baseErrors.length) return fail(baseErrors);
    merged = mergeBase(parsed.manifest, parsed.handover, base);
  }

  const { errors, casetypes, rules, triggers, tests } = crossCheck(merged, parsed);
  if (errors.length) return fail(errors);
  return {
    ok: true,
    errors: [],
    pkg: {
      dir,
      kind,
      manifest: merged.manifest,
      casetypes,
      rules,
      handover: merged.handover,
      triggers,
      tests,
      conversation: parsed.conversation,
      base: base ? { id: base.manifest.id, version: base.manifest.version } : null,
      contentHash: contentHash(files),
    },
  };
}

/**
 * Load and check a package directory.
 * @returns {{ ok: boolean, errors: string[], pkg: object|null }}
 */
function inspectPackage(packageDir, options = {}) {
  if (!fs.existsSync(path.join(packageDir, 'package.yaml')))
    return { ok: false, errors: ['package.yaml missing'], pkg: null };
  let files;
  try {
    files = readPackageFiles(packageDir);
  } catch (error) {
    return { ok: false, errors: [`read: ${error.message}`], pkg: null };
  }
  return inspectFiles(files, { ...options, dir: packageDir });
}

function loadPackage(packageDir, options) {
  const result = inspectPackage(packageDir, options);
  if (!result.ok) throw new PackageContractError(packageDir, result.errors);
  return result.pkg;
}

module.exports = {
  CONTRACT_VERSION,
  SUPPORTED_MAJORS,
  ENGINE_VERSIONS,
  FILE_LIMITS,
  byCodePoint,
  PackageContractError,
  contentHash,
  inspectFiles,
  inspectPackage,
  loadPackage,
  parseBaseRef,
  readPackageFiles,
};
