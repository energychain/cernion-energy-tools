'use strict';

/**
 * CET release contract (v1.0.0): product scope, result format, claim ladder, the
 * Console↔CET integration contract and the acceptance criteria in one machine-readable
 * file (config/release/v1.contract.json). The functions here check it against its
 * schema, against the routes the services really declare, against the lock of the last
 * published contract (additive changes only) and, for the release itself, against the
 * package version and the acceptance status.
 *
 * The digest is the SHA-256 of the file bytes, so the tenant console can pin a copy and
 * prove that it is identical without any canonicalisation of its own.
 */

const crypto = require('node:crypto');
const { compareCanonicalStrings } = require('./canonical-order');
const fs = require('node:fs');
const path = require('node:path');
const Ajv = require('ajv');

const ROOT = path.resolve(__dirname, '..');
const CONTRACT_PATH = 'config/release/v1.contract.json';
const SCHEMA_PATH = 'config/release/v1.contract.schema.json';

const readJson = (root, rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));

function contractDigest(bytes) {
  return `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
}

function schemaErrors(contract, schema) {
  const validate = new Ajv({ allErrors: true }).compile(schema);
  if (validate(contract)) return [];
  return validate.errors.map((e) => `schema: ${e.instancePath || '/'} ${e.message}`);
}

function duplicates(values) {
  const seen = new Set();
  const dup = new Set();
  for (const v of values) (seen.has(v) ? dup : seen).add(v);
  return [...dup];
}

function levelErrors(cap, levels) {
  const errors = [];
  const reachedIndex = cap.reached == null ? -1 : levels.indexOf(cap.reached);
  for (const level of Object.keys(cap.evidence)) {
    const index = levels.indexOf(level);
    if (index < 0) errors.push(`capability ${cap.id}: evidence for unknown level ${level}`);
    else if (index > reachedIndex)
      errors.push(`capability ${cap.id}: evidence for ${level} above its reached level`);
  }
  const unproven = levels.slice(0, reachedIndex + 1).filter((l) => !(cap.evidence[l] || []).length);
  return [...errors, ...unproven.map((l) => `capability ${cap.id}: no evidence for ${l}`)];
}

function capabilityErrors(cap, levels, maxIndex, maxLevel) {
  const reachedIndex = cap.reached == null ? -1 : levels.indexOf(cap.reached);
  const errors = [];
  if (cap.reached != null && reachedIndex < 0)
    errors.push(`capability ${cap.id}: unknown level ${cap.reached}`);
  if (maxIndex >= 0 && reachedIndex > maxIndex)
    errors.push(
      `capability ${cap.id}: ${cap.reached} is above ${maxLevel} and needs a recorded human confirmation`
    );
  return [...errors, ...levelErrors(cap, levels)];
}

function claimErrors(contract) {
  const { levels, maxSelfAssertedLevel } = contract.claimLadder;
  const maxIndex = levels.indexOf(maxSelfAssertedLevel);
  const errors =
    maxIndex < 0 ? [`claim ladder: unknown maxSelfAssertedLevel ${maxSelfAssertedLevel}`] : [];
  for (const id of duplicates(contract.capabilities.map((c) => c.id)))
    errors.push(`capability ${id} is listed twice`);
  return [
    ...errors,
    ...contract.capabilities.flatMap((cap) =>
      capabilityErrors(cap, levels, maxIndex, maxSelfAssertedLevel)
    ),
  ];
}

// Every path from the initial state to the activation state must pass through readback and
// the isolation test: with those two states removed, activation must be unreachable.
function reachable(transitions, from, removed) {
  const seen = new Set([from]);
  const queue = [from];
  while (queue.length) {
    for (const next of transitions[queue.shift()] || []) {
      if (removed.has(next) || seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}

function shapeErrors(states, names) {
  const missing = [states.initial, states.activationState, ...states.terminal]
    .filter((name) => !names.has(name))
    .map((name) => `operation states: ${name} has no transition entry`);
  const unknown = Object.entries(states.transitions).flatMap(([from, targets]) =>
    targets
      .filter((to) => !names.has(to))
      .map((to) => `operation states: ${from} -> unknown state ${to}`)
  );
  const leaving = states.terminal
    .filter((name) => (states.transitions[name] || []).length)
    .map((name) => `operation states: terminal state ${name} has outgoing transitions`);
  return [...missing, ...unknown, ...leaving];
}

function gateErrors(states, names) {
  return ['readback', 'isolation_verified'].flatMap((gate) => {
    if (!names.has(gate)) return [`operation states: required gate ${gate} is missing`];
    const bypass = reachable(states.transitions, states.initial, new Set([gate]));
    return bypass.has(states.activationState)
      ? [`operation states: activation is reachable without ${gate}`]
      : [];
  });
}

function stateErrors(states) {
  const names = new Set(Object.keys(states.transitions));
  const errors = shapeErrors(states, names);
  if (!reachable(states.transitions, states.initial, new Set()).has(states.activationState))
    errors.push('operation states: the activation state is unreachable');
  return [...errors, ...gateErrors(states, names)];
}

// An available endpoint must be declared by its service exactly as 'METHOD /path'; a planned
// one must not be declared yet, so the contract is updated when it ships.
function endpointErrors(contract, root) {
  const errors = [];
  const { endpoints } = contract.consoleContract;
  for (const id of duplicates(endpoints.map((e) => e.id)))
    errors.push(`endpoint ${id} is listed twice`);
  for (const endpoint of endpoints) {
    const file = path.join(root, 'services', `${endpoint.service}.service.js`);
    if (!fs.existsSync(file)) {
      errors.push(`endpoint ${endpoint.id}: service file for ${endpoint.service} not found`);
      continue;
    }
    const declared = fs
      .readFileSync(file, 'utf8')
      .includes(`'${endpoint.method} ${endpoint.path}'`);
    if (endpoint.status === 'available' && !declared)
      errors.push(`endpoint ${endpoint.id}: ${endpoint.method} ${endpoint.path} is not declared`);
    if (endpoint.status === 'planned' && declared)
      errors.push(`endpoint ${endpoint.id}: is declared, mark it available`);
    if (endpoint.method === 'GET' && endpoint.mutating)
      errors.push(`endpoint ${endpoint.id}: a GET endpoint cannot be mutating`);
  }
  return errors;
}

function consoleErrors(contract) {
  const errors = [];
  const cc = contract.consoleContract;
  const capabilityIds = new Set(contract.capabilities.map((c) => c.id));
  for (const id of duplicates(cc.roles.map((r) => r.productRole)))
    errors.push(`role ${id} is listed twice`);
  for (const id of duplicates(cc.entitlements.map((e) => e.id)))
    errors.push(`entitlement ${id} is listed twice`);
  for (const entitlement of cc.entitlements) {
    for (const cap of entitlement.capabilities)
      if (!capabilityIds.has(cap))
        errors.push(`entitlement ${entitlement.id}: unknown capability ${cap}`);
  }
  for (const mode of [
    'dry_run',
    'inventory_only',
    'internally_verified',
    'production_activation_pending',
  ]) {
    if (!cc.modes.includes(mode)) errors.push(`console modes: ${mode} is missing`);
  }
  return [...errors, ...stateErrors(cc.operationStates)];
}

// Prices stay out of the contract: any price-like key must be null or false.
function priceErrors(value, at = '') {
  if (Array.isArray(value)) return value.flatMap((v, i) => priceErrors(v, `${at}/${i}`));
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, v]) => {
    const here = `${at}/${key}`;
    if (/price|netcents|amount|offer/i.test(key) && v !== null && v !== false)
      return [`price-like field ${here} must be null or false`];
    return priceErrors(v, here);
  });
}

function acceptanceErrors(contract, scripts) {
  const errors = [];
  for (const id of duplicates(contract.acceptance.map((a) => a.id)))
    errors.push(`acceptance ${id} is listed twice`);
  for (const item of contract.acceptance) {
    if (item.gate.kind === 'npm_script' && !scripts[item.gate.ref])
      errors.push(`acceptance ${item.id}: npm script ${item.gate.ref} does not exist`);
    if (item.status === 'passed' && !(item.evidence || []).length)
      errors.push(`acceptance ${item.id}: passed without evidence`);
  }
  return errors;
}

function resultSchemaErrors(contract, root) {
  const file = path.join(root, contract.resultFormat.schema);
  if (!fs.existsSync(file))
    return [`result format schema ${contract.resultFormat.schema} not found`];
  try {
    new Ajv({ allErrors: true }).compile(JSON.parse(fs.readFileSync(file, 'utf8')));
    return [];
  } catch (error) {
    return [`result format schema does not compile: ${error.message}`];
  }
}

// The lock lists what the last published contract offered. Within major version 1 nothing in
// it may disappear and an endpoint keeps its method and path.
function lockOf(contract) {
  const cc = contract.consoleContract;
  return {
    contractId: contract.contractId,
    major: Number(contract.contractVersion.split('.')[0]),
    capabilities: contract.capabilities.map((c) => c.id).sort(compareCanonicalStrings),
    roles: cc.roles.map((r) => r.productRole).sort(compareCanonicalStrings),
    entitlements: cc.entitlements.map((e) => `${e.id}@${e.version}`).sort(compareCanonicalStrings),
    endpoints: Object.fromEntries(
      cc.endpoints
        .map((e) => [e.id, `${e.method} ${e.mount}${e.path}`])
        .sort((a, b) => compareCanonicalStrings(a[0], b[0]))
    ),
    operationStates: Object.keys(cc.operationStates.transitions).sort(compareCanonicalStrings),
    modes: [...cc.modes].sort(compareCanonicalStrings),
  };
}

function lockErrors(contract, lock) {
  if (!lock) return ['lock file missing; write it with --write-lock'];
  const now = lockOf(contract);
  if (now.major !== lock.major) return [];
  const errors = [];
  for (const key of ['capabilities', 'roles', 'entitlements', 'operationStates', 'modes']) {
    for (const id of lock[key] || [])
      if (!now[key].includes(id)) errors.push(`compatibility: ${key} ${id} was removed`);
  }
  for (const [id, route] of Object.entries(lock.endpoints || {})) {
    if (!now.endpoints[id]) errors.push(`compatibility: endpoint ${id} was removed`);
    else if (now.endpoints[id] !== route)
      errors.push(`compatibility: endpoint ${id} changed from ${route} to ${now.endpoints[id]}`);
  }
  return errors;
}

function releaseErrors(contract, packageVersion) {
  const errors = [];
  if (packageVersion !== contract.releaseVersion)
    errors.push(`release: package version ${packageVersion} is not ${contract.releaseVersion}`);
  for (const item of contract.acceptance)
    if (item.status !== 'passed') errors.push(`release: acceptance ${item.id} is ${item.status}`);
  return errors;
}

function checkContract({ root = ROOT, release = false, contract, lock } = {}) {
  const c = contract || readJson(root, CONTRACT_PATH);
  const schema = readJson(root, SCHEMA_PATH);
  const errors = schemaErrors(c, schema);
  if (errors.length) return errors;
  const pkg = readJson(root, 'package.json');
  const lockFile = path.join(root, c.compatibility.lock);
  let currentLock = lock;
  if (currentLock === undefined)
    currentLock = fs.existsSync(lockFile) ? readJson(root, c.compatibility.lock) : null;
  return [
    ...claimErrors(c),
    ...consoleErrors(c),
    ...endpointErrors(c, root),
    ...priceErrors(c),
    ...acceptanceErrors(c, pkg.scripts || {}),
    ...resultSchemaErrors(c, root),
    ...lockErrors(c, currentLock),
    ...(release ? releaseErrors(c, pkg.version) : []),
  ];
}

module.exports = {
  CONTRACT_PATH,
  SCHEMA_PATH,
  contractDigest,
  checkContract,
  claimErrors,
  stateErrors,
  priceErrors,
  lockOf,
  lockErrors,
  releaseErrors,
};
