'use strict';

/**
 * Cernion Connect core (CC-03): platform connections, grant tokens and the
 * guarded execution of Connect tools.
 *
 * A person redeems a one-time code from the Tenant Console (invitation or
 * connection code) once per AI platform. That creates a ProviderConnection
 * with its own grant token, so ChatGPT and Claude can be revoked separately.
 * Every tool call re-resolves the connection and reads the entitlement
 * snapshot fresh, intersects the rights (src/connect/entitlements.js) and,
 * for billable tools, runs inside a usage-journal reservation.
 *
 * Storage is a small document store (get/put/find) so the Moleculer service
 * can back it with PouchDB and tests with memory.
 */

const crypto = require('node:crypto');
const { checkAccess } = require('./entitlements');
const { createUsageJournal } = require('./usage-journal');

const GRANT_PREFIX = 'ccg_';
const PROVIDERS = {
  chatgpt: [/^https:\/\/(chatgpt\.com|chat\.openai\.com)\//],
  claude: [/^https:\/\/(claude\.ai|claude\.com)\//],
};

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const fail = (code, status = 400) => Object.assign(new Error(code), { code, status });

function providerForRedirect(redirectUri, { allowOther = false } = {}) {
  for (const [provider, patterns] of Object.entries(PROVIDERS)) {
    if (patterns.some((p) => p.test(redirectUri))) return provider;
  }
  return allowOther ? 'other' : null;
}

function createMemoryDocStore() {
  const docs = new Map();
  return {
    async get(id) {
      return docs.has(id) ? { ...docs.get(id) } : null;
    },
    async put(doc) {
      docs.set(doc._id, { ...doc });
    },
    async find(predicate) {
      return [...docs.values()].filter((d) => predicate(d)).map((d) => ({ ...d }));
    },
  };
}

// Adapts the doc store to the usage journal's get/put/list interface.
function journalStore(docs) {
  const toDoc = (row) => ({ ...row, _id: `cuse:${row.id}`, type: 'connect_usage' });
  const fromDoc = (doc) => {
    if (!doc) return null;
    const { _id, _rev, type: _type, ...row } = doc;
    return row;
  };
  return {
    async get(id) {
      return fromDoc(await docs.get(`cuse:${id}`));
    },
    async put(row) {
      const existing = await docs.get(`cuse:${row.id}`);
      await docs.put({ ...toDoc(row), ...(existing?._rev ? { _rev: existing._rev } : {}) });
    },
    async list(filter) {
      const rows = await docs.find((doc) => doc.type === 'connect_usage');
      return rows.map(fromDoc).filter((row) => filter(row));
    },
  };
}

// Free status tools (my_context, usage_status) need an active membership in
// an active order of the same tenant, but no seat or module.
function freeToolDenial(snapshot, connection) {
  if (!snapshot) return 'no_active_order';
  if (snapshot.tenantId !== connection.tenantId) return 'tenant_mismatch';
  if (snapshot.status === 'outside_term') return 'outside_term';
  if (snapshot.status !== 'active') return 'no_active_order';
  const member = (snapshot.members || []).find(
    (m) => m.memberId === connection.memberId && m.status === 'active'
  );
  return member ? null : 'member_not_active';
}

function publicConnection(doc) {
  return {
    id: doc.id,
    tenantId: doc.tenantId,
    memberId: doc.memberId,
    provider: doc.provider,
    status: doc.status,
    createdAt: doc.createdAt,
    revokedAt: doc.revokedAt || null,
    lastUsedAt: doc.lastUsedAt || null,
  };
}

function createConnectCore({
  docs = createMemoryDocStore(),
  consoleClient,
  now = () => new Date().toISOString(),
  allowOtherClients = false,
} = {}) {
  const journal = createUsageJournal({ now, store: journalStore(docs) });

  async function registerClient({ redirectUris = [], clientName = '' } = {}) {
    const uris = (Array.isArray(redirectUris) ? redirectUris : []).filter(
      (u) => typeof u === 'string'
    );
    if (uris.length === 0) throw fail('invalid_redirect_uri');
    if (!uris.every((u) => providerForRedirect(u, { allowOther: allowOtherClients }))) {
      throw fail('unsupported_client');
    }
    const clientId = `ccc_${crypto.randomBytes(12).toString('hex')}`;
    await docs.put({
      _id: `ccli:${clientId}`,
      type: 'connect_client',
      clientId,
      clientName: String(clientName).slice(0, 200),
      redirectUris: uris,
      createdAt: now(),
    });
    return { clientId, redirectUris: uris };
  }

  async function getClient(clientId) {
    const doc = await docs.get(`ccli:${clientId}`);
    return doc ? { clientId: doc.clientId, redirectUris: doc.redirectUris } : null;
  }

  /**
   * Redeems a console code and opens one connection for the platform behind
   * redirectUri. Returns the grant token once; only its hash is stored.
   */
  async function connect({ code, clientId, redirectUri }) {
    const client = await getClient(clientId);
    if (!client || !client.redirectUris.includes(redirectUri)) throw fail('invalid_client');
    const provider = providerForRedirect(redirectUri, { allowOther: allowOtherClients });
    if (!provider) throw fail('unsupported_client');
    const member = await consoleClient.redeemCode(code);
    if (!member?.id || !member?.tenantId) throw fail('invalid_code');

    // One active connection per member and platform: a new one replaces it.
    const previous = await docs.find(
      (d) =>
        d.type === 'connect_connection' &&
        d.status === 'active' &&
        d.tenantId === member.tenantId &&
        d.memberId === member.id &&
        d.provider === provider
    );
    for (const doc of previous) {
      await docs.put({ ...doc, status: 'revoked', revokedAt: now(), revokeReason: 'replaced' });
    }

    const token = `${GRANT_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
    const id = `ccon-${crypto.randomUUID()}`;
    const doc = {
      _id: `ccon:${id}`,
      type: 'connect_connection',
      id,
      tenantId: member.tenantId,
      memberId: member.id,
      provider,
      clientId,
      tokenHash: sha256(token),
      status: 'active',
      createdAt: now(),
    };
    await docs.put(doc);
    return { token, connection: publicConnection(doc) };
  }

  async function findByToken(token) {
    if (typeof token !== 'string' || !token.startsWith(GRANT_PREFIX)) return null;
    const hash = sha256(token);
    const [doc] = await docs.find((d) => d.type === 'connect_connection' && d.tokenHash === hash);
    return doc || null;
  }

  async function resolveGrant(token) {
    const doc = await findByToken(token);
    if (!doc || doc.status !== 'active') return null;
    return publicConnection(doc);
  }

  async function revokeConnection(connectionId, { reason = 'revoked' } = {}) {
    const doc = await docs.get(`ccon:${connectionId}`);
    if (!doc) throw fail('connection_not_found', 404);
    if (doc.status !== 'active') return publicConnection(doc);
    const next = { ...doc, status: 'revoked', revokedAt: now(), revokeReason: reason };
    await docs.put(next);
    return publicConnection(next);
  }

  async function listConnections(tenantId) {
    const rows = await docs.find((d) => d.type === 'connect_connection' && d.tenantId === tenantId);
    return rows.map(publicConnection);
  }

  async function touch(token) {
    const doc = await findByToken(token);
    if (doc) await docs.put({ ...doc, lastUsedAt: now() });
  }

  /**
   * Resolves the connection and fresh snapshot for one call. Free tools pass
   * module null and only need an active membership in an active order.
   */
  async function authorize(token, { module = null, sourceModules = [] } = {}) {
    const connection = await resolveGrant(token);
    if (!connection) return { allowed: false, reason: 'connection_revoked' };
    let snapshot;
    try {
      snapshot = await consoleClient.getSnapshot(connection.tenantId);
    } catch {
      return { allowed: false, reason: 'entitlements_unavailable', connection };
    }
    if (module === null) {
      const reason = freeToolDenial(snapshot, connection);
      return reason
        ? { allowed: false, reason, connection }
        : { allowed: true, connection, snapshot };
    }
    const decision = checkAccess({ snapshot, connection, module, sourceModules });
    return { ...decision, connection, snapshot };
  }

  /**
   * Runs a billable specialist tool: authorize → reserve → execute → commit
   * (usable result) or release (error, empty result). Denials and exhausted
   * quota return a neutral status and never run the tool.
   */
  async function runTool(token, { tool, module, sourceModules = [], operationId, execute }) {
    const access = await authorize(token, { module, sourceModules });
    if (!access.allowed) return { status: 'nicht_berechtigt', reason: access.reason };
    const { connection, snapshot } = access;
    const reservation = await journal.reserve({
      tenantId: connection.tenantId,
      orderId: snapshot.orderId,
      quota: snapshot.quota,
      connectionId: connection.id,
      provider: connection.provider,
      tool,
      operationId,
    });
    if (reservation.status === 'exhausted') {
      return { status: 'kontingent_erschoepft', nextWindowStart: reservation.nextWindowStart };
    }
    if (reservation.status !== 'reserved') return { status: 'bereits_verarbeitet' };
    const started = Date.parse(now());
    try {
      const result = await execute({ tenantId: connection.tenantId, snapshot, connection });
      const usable = result && ['belegt', 'teilweise_belegt'].includes(result.status);
      await journal.commit(reservation.reservationId, {
        outcome: usable ? 'usable' : 'empty',
        latencyMs: Date.parse(now()) - started,
      });
      await touch(token);
      return result;
    } catch (error) {
      await journal.release(reservation.reservationId, { reason: 'tool_error' });
      throw error;
    }
  }

  async function usageStatus(token) {
    const access = await authorize(token);
    if (!access.allowed) return { status: 'nicht_berechtigt', reason: access.reason };
    return journal.status(access.connection.tenantId, access.snapshot.quota);
  }

  return {
    registerClient,
    getClient,
    connect,
    resolveGrant,
    revokeConnection,
    listConnections,
    authorize,
    runTool,
    usageStatus,
    journal,
  };
}

module.exports = { createConnectCore, createMemoryDocStore, providerForRedirect, GRANT_PREFIX };
