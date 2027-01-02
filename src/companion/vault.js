'use strict';

// Companion vault: connection profiles of a tenant (which application: host, RemoteApp, gateway)
// and each person's credentials for a profile, sealed at rest (src/secret-box.js). Credentials
// leave the vault only through a session redemption: a person asks for a one-time code for one of
// their cases and a profile; the companion server redeems it, server to server, with a token of
// its own scope. Pure helpers here; services/companion-vault.service.js stores and serves.
//
// Nothing in this module puts a credential into an error message: invalid credentials are named
// by field only, never by value.

const crypto = require('node:crypto');

const KEY_ENV = 'CET_COMPANION_VAULT_KEY';
// Operator allowlist of target hosts: comma-separated names, IP addresses or `*.domain`. Without
// it no profile can be created or changed, and no session is redeemed: a tenant administrator
// must not be able to point the companion at any host reachable from the operator's network.
const ALLOWED_HOSTS_ENV = 'CET_COMPANION_VAULT_ALLOWED_HOSTS';
// Key material shorter than this is refused (the vault stays off): a typo or a placeholder must
// not become the key.
const MIN_KEY_LENGTH = 32;
const SERVICE_SCOPE = 'companion-vault';
const SERVICE_USER_PREFIX = 'svc:';
const TENANT_ADMIN_ROLE = 'ROLE_TENANT_ADMIN';
const CODE_TTL_MS = 5 * 60 * 1000;
// A companion session ends with its RDP session, at the latest after this.
const SESSION_MAX_MS = 8 * 60 * 60 * 1000;
// Open (unredeemed, unexpired) codes per person.
const MAX_OPEN_CODES = 5;
const MAX_FIELD = 256;
const MAX_PASSWORD = 512;

class VaultInputError extends Error {
  constructor(message, code = 'VAULT_INVALID', status = 422) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** The key material, or why the vault is off. */
function vaultKey(env = process.env) {
  const value = String(env[KEY_ENV] || '');
  if (!value) return { key: null, reason: 'key_missing' };
  if (value.length < MIN_KEY_LENGTH) return { key: null, reason: 'key_too_short' };
  return { key: value, reason: null };
}

/** The operator's allowlist of target hosts, lower case. */
function allowedHosts(env = process.env) {
  return String(env[ALLOWED_HOSTS_ENV] || '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

/** Exact match, or `*.domain` for any host below that domain (not the domain itself). */
function hostAllowed(hostname, list) {
  const host = String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/\.$/u, '');
  if (!host) return false;
  return list.some((entry) =>
    entry.startsWith('*.')
      ? host.endsWith(entry.slice(1)) && host.length > entry.length - 1
      : host === entry
  );
}

/** The first target host of a profile the allowlist does not cover, by field; null when all are. */
function hostRefusal(profile, list) {
  if (!list.length) return 'allowlist_unset';
  if (!hostAllowed(profile.hostname, list)) return 'hostname';
  if (profile.gateway?.hostname && !hostAllowed(profile.gateway.hostname, list))
    return 'gateway.hostname';
  return null;
}

function text(value, field, { max = MAX_FIELD, required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new VaultInputError(`${field} is required.`);
    return '';
  }
  if (typeof value !== 'string') throw new VaultInputError(`${field} must be text.`);
  const trimmed = value.trim();
  if (trimmed.length > max || /[\r\n\0]/u.test(trimmed))
    throw new VaultInputError(`${field} is too long or contains line breaks.`);
  if (required && !trimmed) throw new VaultInputError(`${field} is required.`);
  return trimmed;
}

function port(value, field, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 65535)
    throw new VaultInputError(`${field} must be a port number.`);
  return number;
}

/**
 * A profile as stored: what the companion needs to connect, without any credential. `current`:
 * the stored profile when changing one (fields not given stay).
 */
function profileFields(input = {}, current = null) {
  const pick = (key) => (input[key] !== undefined ? input[key] : current?.[key]);
  const gateway = pick('gateway');
  const profile = {
    name: text(pick('name'), 'name', { max: 120, required: true }),
    hostname: text(pick('hostname'), 'hostname', { required: true }),
    port: port(pick('port'), 'port', 3389),
    remoteApp: text(pick('remoteApp'), 'remoteApp'),
    remoteAppDir: text(pick('remoteAppDir'), 'remoteAppDir', { max: 1024 }),
    remoteAppArgs: text(pick('remoteAppArgs'), 'remoteAppArgs', { max: 1024 }),
    domain: text(pick('domain'), 'domain'),
    loadBalanceInfo: text(pick('loadBalanceInfo'), 'loadBalanceInfo', { max: 512 }),
    // The key under which the companion keeps catalog, blocks and flows for this application.
    connectionKey: text(pick('connectionKey'), 'connectionKey', { max: 300 }),
    gateway: null,
  };
  if (gateway && typeof gateway === 'object' && gateway.hostname) {
    profile.gateway = {
      hostname: text(gateway.hostname, 'gateway.hostname', { required: true }),
      port: port(gateway.port, 'gateway.port', 443),
    };
  }
  return profile;
}

/** A person's credentials for a profile, checked without ever echoing a value. */
function credentialFields(input = {}) {
  return {
    username: text(input.username, 'username', { required: true }),
    password: text(input.password, 'password', { max: MAX_PASSWORD, required: true }),
    domain: text(input.domain, 'domain'),
  };
}

/** What a reader of the profile list sees: no host details unless a tenant administrator. */
function profileView(doc, { admin = false, credentials = false } = {}) {
  const base = {
    id: doc.profileId,
    name: doc.name,
    ...(doc.connectionKey ? { connectionKey: doc.connectionKey } : {}),
    credentials: credentials ? 'set' : 'not_set',
  };
  if (!admin) return base;
  return {
    ...base,
    hostname: doc.hostname,
    port: doc.port,
    remoteApp: doc.remoteApp || null,
    remoteAppDir: doc.remoteAppDir || null,
    remoteAppArgs: doc.remoteAppArgs || null,
    domain: doc.domain || null,
    loadBalanceInfo: doc.loadBalanceInfo || null,
    gateway: doc.gateway || null,
    updatedAt: doc.updatedAt,
    updatedBy: doc.updatedBy,
  };
}

/** The connection as the companion server uses it to open the RDP session. */
function connectionOf(doc) {
  return {
    id: doc.profileId,
    name: doc.name,
    hostname: doc.hostname,
    port: doc.port,
    ...(doc.remoteApp ? { remoteApp: doc.remoteApp } : {}),
    ...(doc.remoteAppDir ? { remoteAppDir: doc.remoteAppDir } : {}),
    ...(doc.remoteAppArgs ? { remoteAppArgs: doc.remoteAppArgs } : {}),
    ...(doc.domain ? { domain: doc.domain } : {}),
    ...(doc.loadBalanceInfo ? { loadBalanceInfo: doc.loadBalanceInfo } : {}),
    ...(doc.gateway ? { gateway: doc.gateway } : {}),
    ...(doc.connectionKey ? { connectionKey: doc.connectionKey } : {}),
  };
}

function hashCode(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
}

/** A new one-time code: the code goes to the person once, only its hash is stored. */
function newCode() {
  const code = crypto.randomBytes(32).toString('base64url');
  return { code, hash: hashCode(code) };
}

// The person's part of a document id. The document stores the user id in plain, so the key is the
// id itself, only encoded for the id (a hash would protect nothing here).
function personKey(userId) {
  return encodeURIComponent(String(userId));
}

const isServiceUser = (userId) => String(userId || '').startsWith(SERVICE_USER_PREFIX);

/**
 * Why a redemption is refused, or null. `session`: the stored session (null: unknown code);
 * `caller`: { tenantId, userId, roles } of the redeeming token (roles: its role-like values, scopes included).
 */
/**
 * Whether the request comes from the companion server: only a CET API token issued by
 * token-manager counts, with the vault scope and a service user bound to that token. Roles or
 * groups from a login session (an IdP, a customer's SSO) never do, whatever their names.
 */
function isCompanionService(meta = {}) {
  const token = meta.apiToken;
  if (!token || meta.authUser?.authType === 'session') return false;
  const scopes = Array.isArray(token.scopes) ? token.scopes : [];
  if (!scopes.includes(SERVICE_SCOPE) && token.scope !== SERVICE_SCOPE) return false;
  if (!isServiceUser(token.userId)) return false;
  return !meta.authUser?.userId || meta.authUser.userId === token.userId;
}

function redemptionRefusal(session, caller, now = Date.now()) {
  if (!caller.service) return 'not_companion_service';
  if (!session) return 'unknown_code';
  if (session.tenantId !== caller.tenantId) return 'other_tenant';
  if (session.redeemedAt) return 'already_redeemed';
  if (Date.parse(session.expiresAt) <= now) return 'expired';
  return null;
}

module.exports = {
  KEY_ENV,
  ALLOWED_HOSTS_ENV,
  MIN_KEY_LENGTH,
  SERVICE_SCOPE,
  TENANT_ADMIN_ROLE,
  CODE_TTL_MS,
  SESSION_MAX_MS,
  MAX_OPEN_CODES,
  VaultInputError,
  vaultKey,
  allowedHosts,
  hostAllowed,
  hostRefusal,
  isCompanionService,
  profileFields,
  credentialFields,
  profileView,
  connectionOf,
  hashCode,
  newCode,
  personKey,
  isServiceUser,
  redemptionRefusal,
};
