'use strict';

// Fault injection for acceptance tests (RFP IR-005): a tenant listed in CET_FAULT_INJECTION_TENANTS
// can make one of its sources fail on purpose, as a timeout or as unavailable, for a number of
// turns. Without the variable nothing is injected and the API answers 404. The state lives in
// memory per process; nothing is stored and no other tenant is affected.

const { LABELS } = require('./turn-source-faults');

const MODES = new Set(['timeout', 'unavailable']);
const MAX_TURNS = 10;
// Sources a turn reads, by their internal name (the keys of the German labels).
const SOURCES = new Set(Object.keys(LABELS));
const injections = new Map();

function enabledTenants(env = process.env) {
  return new Set(
    String(env.CET_FAULT_INJECTION_TENANTS || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
  );
}

const enabledFor = (tenantId, env = process.env) =>
  Boolean(tenantId) && enabledTenants(env).has(String(tenantId));

const keyOf = (tenantId, source) => `${tenantId}:${source}`;

function validInjection({ source, mode, turns } = {}) {
  const count = Number(turns);
  if (!SOURCES.has(source)) return { error: 'source' };
  if (!MODES.has(mode)) return { error: 'mode' };
  if (!Number.isInteger(count) || count < 1 || count > MAX_TURNS) return { error: 'turns' };
  return { source, mode, turns: count };
}

function setInjection(tenantId, input) {
  const checked = validInjection(input);
  if (checked.error) return checked;
  injections.set(keyOf(tenantId, checked.source), {
    mode: checked.mode,
    remaining: checked.turns,
    lastRequest: '',
  });
  return { source: checked.source, mode: checked.mode, remaining: checked.turns };
}

function listInjections(tenantId) {
  const prefix = `${tenantId}:`;
  return [...injections.entries()]
    .filter(([key, entry]) => key.startsWith(prefix) && entry.remaining > 0)
    .map(([key, entry]) => ({
      source: key.slice(prefix.length),
      mode: entry.mode,
      remaining: entry.remaining,
    }));
}

function clearInjections(tenantId) {
  const prefix = `${tenantId}:`;
  const keys = [...injections.keys()].filter((key) => key.startsWith(prefix));
  for (const key of keys) injections.delete(key);
  return keys.length;
}

function injectedError(mode) {
  if (mode === 'timeout')
    return Object.assign(new Error('Fault injection: timeout'), {
      code: 504,
      type: 'SOURCE_TIMEOUT',
    });
  return new Error('Fault injection: unavailable');
}

// Throws the injected failure when one is active for the tenant's source. One turn counts once:
// a second read of the same source in the same request fails again without counting down.
function failIfInjected(tenantId, source, { requestId = '', env = process.env } = {}) {
  if (!enabledFor(tenantId, env)) return;
  const key = keyOf(tenantId, source);
  const entry = injections.get(key);
  if (!entry) return;
  const sameRequest = Boolean(requestId) && entry.lastRequest === requestId;
  if (!sameRequest) {
    if (entry.remaining <= 0) {
      injections.delete(key);
      return;
    }
    entry.remaining -= 1;
    entry.lastRequest = requestId;
  }
  throw injectedError(entry.mode);
}

// The tenant of a call, from its authenticated principal only.
const callTenant = (ctx) => ctx?.meta?.apiToken?.tenantId || ctx?.meta?.authUser?.tenantId || null;

module.exports = {
  MAX_TURNS,
  MODES,
  SOURCES,
  callTenant,
  clearInjections,
  enabledFor,
  enabledTenants,
  failIfInjected,
  listInjections,
  setInjection,
  validInjection,
};
