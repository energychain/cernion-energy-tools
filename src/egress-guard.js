'use strict';

// Data flow register and egress guard (RFP SEC-004): every outbound HTTP request of the process
// (http/https, so also axios, and fetch) is matched against the declared register of processors,
// purposes and storage locations, and recorded per destination. Mode CET_EGRESS_MODE:
//   observe (default) – record and report undeclared destinations, block nothing;
//   enforce           – refuse a request to an undeclared destination before any data leaves;
//   off               – no checks.
// A change of the register takes effect for enforcement only after its approval: until then the
// last approved register applies (services/data-flows.service.js).

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_REGISTER = path.join(__dirname, 'data-flow-register.default.json');
const REQUIRED = ['host', 'processor', 'purpose', 'storageLocation'];
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0']);

const state = {
  installed: false,
  register: null,
  approved: null,
  observed: new Map(),
  onUndeclared: null,
};

const mode = (env = process.env) => {
  const value = String(env.CET_EGRESS_MODE || 'observe').toLowerCase();
  return ['off', 'observe', 'enforce'].includes(value) ? value : 'observe';
};

const fingerprint = (entries) =>
  crypto
    .createHash('sha256')
    .update(JSON.stringify([...entries].sort((a, b) => a.host.localeCompare(b.host))))
    .digest('hex')
    .slice(0, 16);

// Why an entry is not a valid declaration; empty when it is.
function entryProblems(entry) {
  return REQUIRED.filter((key) => !String(entry?.[key] || '').trim()).map(
    (key) => `${entry?.host || '(ohne Host)'}: ${key} fehlt`
  );
}

function loadRegister(env = process.env) {
  const file = env.CET_DATA_FLOW_REGISTER || DEFAULT_REGISTER;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const entries = Array.isArray(raw.entries) ? raw.entries : [];
  const problems = entries.flatMap(entryProblems);
  const valid = entries
    .filter((entry) => !entryProblems(entry).length)
    .map((entry) => ({ ...entry, host: String(entry.host).trim().toLowerCase() }));
  return {
    version: raw.version || null,
    source: file === DEFAULT_REGISTER ? 'default' : 'operator',
    entries: valid,
    problems,
    fingerprint: fingerprint(valid),
  };
}

const matches = (pattern, host) =>
  pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) : pattern === host;

function declarationFor(host, register) {
  return (register?.entries || []).find((entry) => matches(entry.host, host)) || null;
}

// The register enforcement uses: the approved one; the current one only before approvals are
// known (start-up, tests) or when it is the approved one.
function effectiveRegister() {
  if (state.approved === null) return state.register;
  return state.approved.fingerprint === state.register?.fingerprint
    ? state.register
    : state.approved;
}

function normaliseHost(value) {
  let host = String(value || '')
    .trim()
    .toLowerCase();
  if (host.startsWith('[')) host = host.slice(1, host.indexOf(']'));
  else if (host.split(':').length === 2) host = host.split(':')[0];
  return host || 'localhost';
}

function hostOf(args) {
  const [first] = args;
  try {
    if (typeof first === 'string') return normaliseHost(new URL(first).host);
    if (first instanceof URL) return normaliseHost(first.host);
    if (first && typeof first === 'object')
      return normaliseHost(first.hostname || first.host || 'localhost');
  } catch {
    // An unparsable target is checked as such.
  }
  return normaliseHost(String(first || ''));
}

class EgressError extends Error {
  constructor(host) {
    super(`Ausgehende Verbindung zu ${host} ist im Datenflussregister nicht deklariert.`);
    this.code = 'EGRESS_UNDECLARED';
    this.type = 'EGRESS_UNDECLARED';
    this.data = { host };
  }
}

// Records the request and refuses it in enforce mode when its destination is not declared.
function check(host, env = process.env) {
  const current = mode(env);
  if (current === 'off' || LOOPBACK.has(host) || host.startsWith('127.')) return;
  // Declared: in the current register (what the export shows); enforced: in the approved one.
  const declared = declarationFor(host, state.register);
  const allowed = declarationFor(host, effectiveRegister());
  const now = new Date().toISOString();
  const flow = state.observed.get(host) || {
    host,
    count: 0,
    blocked: 0,
    firstAt: now,
    lastAt: now,
  };
  flow.count += 1;
  flow.lastAt = now;
  flow.declared = Boolean(declared);
  flow.approved = Boolean(allowed);
  flow.processor = declared?.processor || null;
  flow.purpose = declared?.purpose || null;
  flow.storageLocation = declared?.storageLocation || null;
  const first = !state.observed.has(host);
  state.observed.set(host, flow);
  const refused = current === 'enforce' && !allowed;
  if (refused) flow.blocked += 1;
  if (first && (!declared || refused) && state.onUndeclared)
    state.onUndeclared({ host, mode: current, declared: Boolean(declared) });
  if (refused) throw new EgressError(host);
}

function wrap(module, key) {
  const original = module[key];
  if (original.egressGuarded) return;
  const guarded = function egressGuarded(...args) {
    check(hostOf(args));
    return original.apply(this, args);
  };
  guarded.egressGuarded = true;
  module[key] = guarded;
}

// Installs the guard once per process.
function install({ register = loadRegister(), onUndeclared = null } = {}) {
  state.register = register;
  state.onUndeclared = onUndeclared;
  if (state.installed) return;
  for (const module of [http, https]) {
    wrap(module, 'request');
    wrap(module, 'get');
  }
  if (typeof globalThis.fetch === 'function' && !globalThis.fetch.egressGuarded) {
    const original = globalThis.fetch;
    const guarded = async function egressGuarded(input, init) {
      check(hostOf([typeof input === 'object' && input?.url ? input.url : input]));
      return original.call(this, input, init);
    };
    guarded.egressGuarded = true;
    globalThis.fetch = guarded;
  }
  state.installed = true;
}

function setApproved(register) {
  state.approved = register;
}

// The machine-readable export: declarations, the register in force and what was observed.
function snapshot(env = process.env) {
  const enforced = effectiveRegister();
  return {
    mode: mode(env),
    register: state.register,
    approved: Boolean(state.approved && state.approved.fingerprint === state.register?.fingerprint),
    enforcedFingerprint: enforced?.fingerprint || null,
    observed: [...state.observed.values()].sort((a, b) => a.host.localeCompare(b.host)),
    undeclared: [...state.observed.values()].filter((flow) => !flow.declared).map((f) => f.host),
  };
}

function resetObserved() {
  state.observed.clear();
}

module.exports = {
  EgressError,
  check,
  entryProblems,
  fingerprint,
  hostOf,
  install,
  loadRegister,
  mode,
  resetObserved,
  setApproved,
  snapshot,
};
