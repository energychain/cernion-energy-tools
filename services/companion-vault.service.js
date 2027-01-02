'use strict';

/**
 * CET Companion Vault
 *
 * Connection profiles of a tenant (the applications the companion connects to) and each person's
 * credentials for a profile, sealed with AES-256-GCM (src/secret-box.js). The key comes from
 * CET_COMPANION_VAULT_KEY; without it (or with one shorter than 32 characters) the vault is off:
 * profiles can be listed, nothing secret is stored or released, and the status says why.
 *
 * Credentials never appear in a response, a log line or an error message – with one exception:
 * the redemption of a session code by the companion server (token with scope companion-vault,
 * user id svc:…, same tenant), server to server. A person asks for a code for one of their own
 * cases and a profile; the code works once, within five minutes. Every store, change, deletion,
 * issue, redemption and refused redemption is audited (who, when, profile, case – no secret).
 *
 * Profiles are maintained by tenant administrators (ROLE_TENANT_ADMIN), who see "set / not set"
 * for credentials at most – their own, like every person. Off unless COMPANION_ENABLED=true.
 */

const crypto = require('node:crypto');
const { Errors } = require('moleculer');
const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { getTenantId } = require('../src/tenant-context');
const { extractCallerRoles } = require('../src/auth-role-helpers');
const { sealSecret, openSecret, isSealed } = require('../src/secret-box');
const { loadOwnCase } = require('../src/companion/case-access');
const vault = require('../src/companion/vault');

const { MoleculerClientError, MoleculerError } = Errors;
const TAG = 'Companion Vault';
const AUDIT_LIST_LIMIT = 200;
const PROFILE_ID = { type: 'uuid' };

const enabled = () => String(process.env.COMPANION_ENABLED || '').toLowerCase() === 'true';
const nowIso = () => new Date().toISOString();

function clientError(err) {
  if (err instanceof vault.VaultInputError)
    return new MoleculerClientError(err.message, err.status, err.code);
  return err;
}

// The caller: tenant, user id and role-like values. Every route needs an authenticated caller of
// a tenant.
function callerOf(ctx) {
  if (!enabled())
    throw new MoleculerClientError('Companion is not enabled.', 404, 'COMPANION_DISABLED');
  const auth = ctx.meta?.authUser || ctx.meta?.apiToken;
  const userId = auth?.userId || null;
  const tenantId = getTenantId(ctx);
  if (!auth || !userId || !tenantId)
    throw new MoleculerClientError('A token of a CET person is required.', 403, 'PERSON_REQUIRED');
  const roles = extractCallerRoles(ctx);
  return {
    tenantId,
    userId,
    roles,
    service: vault.isCompanionService(ctx.meta),
    clearance: Array.isArray(auth.sensitivityFlags) ? auth.sensitivityFlags : [],
  };
}

// A person (not the companion server's own token).
function personOf(ctx) {
  const caller = callerOf(ctx);
  if (vault.isServiceUser(caller.userId))
    throw new MoleculerClientError('A token of a CET person is required.', 403, 'PERSON_REQUIRED');
  return caller;
}

function adminOf(ctx) {
  const caller = personOf(ctx);
  if (!caller.roles.includes(vault.TENANT_ADMIN_ROLE))
    throw new MoleculerClientError('Tenant administrator required.', 403, 'TENANT_ADMIN_REQUIRED');
  return caller;
}

const profileDocId = (tenantId, profileId) =>
  `profile:${encodeURIComponent(tenantId)}:${profileId}`;
const credentialDocId = (tenantId, profileId, userId) =>
  `credential:${encodeURIComponent(tenantId)}:${profileId}:${vault.personKey(userId)}`;
const sessionDocId = (hash) => `session:${hash}`;

const PROFILE_BODY = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    hostname: { type: 'string' },
    port: { type: 'integer' },
    remoteApp: { type: 'string' },
    remoteAppDir: { type: 'string' },
    remoteAppArgs: { type: 'string' },
    domain: { type: 'string' },
    loadBalanceInfo: { type: 'string' },
    connectionKey: { type: 'string' },
    gateway: {
      type: 'object',
      properties: { hostname: { type: 'string' }, port: { type: 'integer' } },
    },
  },
};
// Profile fields are checked in src/companion/vault.js (the validator would echo values back).
const PROFILE_PARAMS = {
  name: { type: 'any', optional: true },
  hostname: { type: 'any', optional: true },
  port: { type: 'any', optional: true },
  remoteApp: { type: 'any', optional: true },
  remoteAppDir: { type: 'any', optional: true },
  remoteAppArgs: { type: 'any', optional: true },
  domain: { type: 'any', optional: true },
  loadBalanceInfo: { type: 'any', optional: true },
  connectionKey: { type: 'any', optional: true },
  gateway: { type: 'any', optional: true },
};
const pathId = [
  { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
];

const AUDIT_INTERNAL_FIELDS = new Set(['_id', '_rev', 'type', 'tenantId']);

function auditEntry(doc) {
  return Object.fromEntries(Object.entries(doc).filter(([key]) => !AUDIT_INTERNAL_FIELDS.has(key)));
}

module.exports = {
  name: 'companion-vault',

  // REST paths below are relative to /api/companion/vault.
  settings: { rest: '/companion/vault' },

  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'COMPANION_VAULT_DB_PATH',
      defaultDbPath: './data/companion-vault',
      indexes: [
        ['type', 'tenantId'],
        ['type', 'tenantId', 'userId'],
        ['type', 'tenantId', 'profileId'],
      ],
    }),
  ],

  started() {
    const { reason } = vault.vaultKey();
    if (reason) this.logger.warn(`Companion vault is off (${reason}): set ${vault.KEY_ENV}.`);
  },

  actions: {
    status: {
      rest: 'GET /status',
      openapi: {
        summary: 'Whether the companion vault can store and release credentials',
        description:
          'enabled=false with a reason (key_missing, key_too_short) when the vault key is not configured; profiles stay readable then, nothing secret is stored or released.',
        tags: [TAG],
      },
      handler(ctx) {
        callerOf(ctx);
        const { reason } = vault.vaultKey();
        const allowlist = vault.allowedHosts().length ? 'set' : 'not_set';
        return reason ? { enabled: false, reason, allowlist } : { enabled: true, allowlist };
      },
    },

    listProfiles: {
      rest: 'GET /profiles',
      openapi: {
        summary:
          "The tenant's connection profiles, with whether the caller's own credentials are set",
        description:
          'Every person sees id, name and "set / not set" for their own credentials; tenant administrators also see the connection details. Credentials are never shown.',
        tags: [TAG],
      },
      async handler(ctx) {
        const caller = personOf(ctx);
        const admin = caller.roles.includes(vault.TENANT_ADMIN_ROLE);
        const profiles = await this.findDocs({ type: 'profile', tenantId: caller.tenantId });
        const own = await this.findDocs({
          type: 'credential',
          tenantId: caller.tenantId,
          userId: caller.userId,
        });
        const set = new Set(own.filter((doc) => isSealed(doc.sealed)).map((doc) => doc.profileId));
        return {
          profiles: profiles
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((doc) => vault.profileView(doc, { admin, credentials: set.has(doc.profileId) })),
        };
      },
    },

    createProfile: {
      rest: 'POST /profiles',
      params: PROFILE_PARAMS,
      openapi: {
        summary: 'Create a connection profile (tenant administrator)',
        tags: [TAG],
        requestBody: { required: true, content: { 'application/json': { schema: PROFILE_BODY } } },
      },
      async handler(ctx) {
        const caller = adminOf(ctx);
        let fields;
        try {
          fields = vault.profileFields(ctx.params);
        } catch (err) {
          throw clientError(err);
        }
        this.requireAllowedHosts(fields);
        const profileId = crypto.randomUUID();
        const at = nowIso();
        const doc = {
          _id: profileDocId(caller.tenantId, profileId),
          type: 'profile',
          tenantId: caller.tenantId,
          profileId,
          ...fields,
          createdAt: at,
          updatedAt: at,
          updatedBy: caller.userId,
        };
        await this.db.put(doc);
        await this.audit(caller, 'profile_created', { profileId });
        return vault.profileView(doc, { admin: true });
      },
    },

    updateProfile: {
      rest: 'PATCH /profiles/:id',
      params: { id: PROFILE_ID, ...PROFILE_PARAMS },
      openapi: {
        summary: 'Change a connection profile (tenant administrator)',
        tags: [TAG],
        parameters: pathId,
        requestBody: { required: true, content: { 'application/json': { schema: PROFILE_BODY } } },
      },
      async handler(ctx) {
        const caller = adminOf(ctx);
        const current = await this.profileOf(caller.tenantId, ctx.params.id);
        let fields;
        try {
          fields = vault.profileFields(ctx.params, current);
        } catch (err) {
          throw clientError(err);
        }
        this.requireAllowedHosts(fields);
        const doc = { ...current, ...fields, updatedAt: nowIso(), updatedBy: caller.userId };
        await this.db.put(doc);
        await this.audit(caller, 'profile_changed', { profileId: current.profileId });
        return vault.profileView(doc, { admin: true });
      },
    },

    deleteProfile: {
      rest: 'DELETE /profiles/:id',
      params: { id: PROFILE_ID },
      openapi: {
        summary:
          "Delete a connection profile with every person's credentials for it (tenant administrator)",
        tags: [TAG],
        parameters: pathId,
      },
      async handler(ctx) {
        const caller = adminOf(ctx);
        const current = await this.profileOf(caller.tenantId, ctx.params.id);
        const credentials = await this.findDocs({
          type: 'credential',
          tenantId: caller.tenantId,
          profileId: current.profileId,
        });
        await this.db.bulkDocs(
          [current, ...credentials].map((doc) => ({ _id: doc._id, _rev: doc._rev, _deleted: true }))
        );
        await this.audit(caller, 'profile_deleted', {
          profileId: current.profileId,
          credentialsRemoved: credentials.length,
        });
        return { deleted: true, credentialsRemoved: credentials.length };
      },
    },

    setCredentials: {
      rest: 'PUT /profiles/:id/credentials',
      params: {
        id: PROFILE_ID,
        username: { type: 'any', optional: true },
        password: { type: 'any', optional: true },
        domain: { type: 'any', optional: true },
      },
      openapi: {
        summary: "Store the caller's own credentials for a profile, sealed",
        description:
          'Only the person themselves can store, change or delete their credentials; the response says "set", never the values. Needs the vault key (503 VAULT_DISABLED otherwise).',
        tags: [TAG],
        parameters: pathId,
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['username', 'password'],
                properties: {
                  username: { type: 'string' },
                  password: { type: 'string', format: 'password' },
                  domain: { type: 'string' },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const caller = personOf(ctx);
        const key = this.requireKey();
        const profile = await this.profileOf(caller.tenantId, ctx.params.id);
        let secret;
        try {
          secret = vault.credentialFields(ctx.params);
        } catch (err) {
          throw clientError(err);
        }
        const _id = credentialDocId(caller.tenantId, profile.profileId, caller.userId);
        const existing = await this.db.get(_id).catch(() => null);
        await this.db.put({
          _id,
          ...(existing ? { _rev: existing._rev } : {}),
          type: 'credential',
          tenantId: caller.tenantId,
          profileId: profile.profileId,
          userId: caller.userId,
          sealed: sealSecret(secret, { keyMaterial: key, keyRef: vault.KEY_ENV }),
          updatedAt: nowIso(),
        });
        await this.audit(caller, existing ? 'credentials_changed' : 'credentials_stored', {
          profileId: profile.profileId,
        });
        return { id: profile.profileId, credentials: 'set' };
      },
    },

    deleteCredentials: {
      rest: 'DELETE /profiles/:id/credentials',
      params: { id: PROFILE_ID },
      openapi: {
        summary: "Delete the caller's own credentials for a profile",
        tags: [TAG],
        parameters: pathId,
      },
      async handler(ctx) {
        const caller = personOf(ctx);
        const profile = await this.profileOf(caller.tenantId, ctx.params.id);
        const existing = await this.db
          .get(credentialDocId(caller.tenantId, profile.profileId, caller.userId))
          .catch(() => null);
        if (existing) {
          await this.db.remove(existing);
          await this.audit(caller, 'credentials_deleted', { profileId: profile.profileId });
        }
        return { id: profile.profileId, credentials: 'not_set' };
      },
    },

    issueSession: {
      rest: 'POST /sessions',
      params: { profileId: PROFILE_ID, caseId: { type: 'string', min: 1, max: 120 } },
      openapi: {
        summary:
          "A one-time code for a companion session on one of the caller's cases and a profile",
        description:
          'The code is shown once and works once, within five minutes; only its hash is stored. The companion server redeems it (POST /sessions/redeem). At most five open codes per person.',
        tags: [TAG],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['profileId', 'caseId'],
                properties: {
                  profileId: { type: 'string', format: 'uuid' },
                  caseId: { type: 'string' },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const caller = personOf(ctx);
        this.requireKey();
        const profile = await this.profileOf(caller.tenantId, ctx.params.profileId);
        await loadOwnCase(
          this.broker,
          {
            tenantId: caller.tenantId,
            actorId: caller.userId,
            roles: caller.roles,
            clearance: caller.clearance,
          },
          ctx.params.caseId
        );
        const now = Date.now();
        const open = (
          await this.findDocs({ type: 'session', tenantId: caller.tenantId, userId: caller.userId })
        ).filter((doc) => !doc.redeemedAt && Date.parse(doc.expiresAt) > now);
        if (open.length >= vault.MAX_OPEN_CODES)
          throw new MoleculerClientError(
            'Too many open session codes.',
            429,
            'VAULT_TOO_MANY_CODES'
          );
        const { code, hash } = vault.newCode();
        const expiresAt = new Date(now + vault.CODE_TTL_MS).toISOString();
        await this.db.put({
          _id: sessionDocId(hash),
          type: 'session',
          tenantId: caller.tenantId,
          userId: caller.userId,
          profileId: profile.profileId,
          caseId: ctx.params.caseId,
          expiresAt,
          redeemedAt: null,
          createdAt: nowIso(),
        });
        await this.audit(caller, 'session_issued', {
          profileId: profile.profileId,
          caseId: ctx.params.caseId,
        });
        return { code, expiresAt, profileId: profile.profileId, caseId: ctx.params.caseId };
      },
    },

    redeemSession: {
      rest: 'POST /sessions/redeem',
      params: { code: { type: 'string', min: 16, max: 100 } },
      openapi: {
        summary:
          "Redeem a session code: the companion server gets the connection and the person's credentials",
        description:
          "Only for the companion server: a token with scope companion-vault and a service user id (svc:…) of the code's tenant. The code works once; a second redemption, an expired code, another tenant or another caller is refused (403/404/410) and audited. Server to server only: the response carries the credentials (null when the person has not stored any).",
        tags: [TAG],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['code'],
                properties: { code: { type: 'string' } },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const caller = callerOf(ctx);
        const key = this.requireKey();
        const session = await this.db
          .get(sessionDocId(vault.hashCode(ctx.params.code)))
          .catch(() => null);
        const refusal = vault.redemptionRefusal(session, caller);
        if (refusal) return this.refuse(caller, session, refusal);
        const redeemedAt = nowIso();
        try {
          // Single use: of two redemptions at the same time only one stores its mark.
          await this.db.put({ ...session, redeemedAt, redeemedBy: caller.userId });
        } catch (err) {
          if (err.status === 409) return this.refuse(caller, session, 'already_redeemed');
          throw err;
        }
        const profile = await this.profileOf(session.tenantId, session.profileId);
        // The allowlist may have been narrowed since the profile was stored: the code is used up.
        if (vault.hostRefusal(profile, vault.allowedHosts()))
          return this.refuse(caller, session, 'host_not_allowed');
        const stored = await this.db
          .get(credentialDocId(session.tenantId, session.profileId, session.userId))
          .catch(() => null);
        let credentials = null;
        if (stored && isSealed(stored.sealed)) {
          try {
            credentials = openSecret(stored.sealed, { keyMaterial: key });
          } catch {
            await this.audit(caller, 'session_refused', {
              profileId: session.profileId,
              caseId: session.caseId,
              person: session.userId,
              reason: 'credentials_unreadable',
            });
            throw new MoleculerError(
              'Stored credentials cannot be opened with the configured key.',
              500,
              'VAULT_KEY_MISMATCH'
            );
          }
        }
        await this.audit(caller, 'session_redeemed', {
          profileId: session.profileId,
          caseId: session.caseId,
          person: session.userId,
          credentials: credentials ? 'set' : 'not_set',
        });
        return {
          tenantId: session.tenantId,
          userId: session.userId,
          caseId: session.caseId,
          profile: vault.connectionOf(profile),
          credentials,
          sessionUntil: new Date(Date.parse(redeemedAt) + vault.SESSION_MAX_MS).toISOString(),
        };
      },
    },

    listAudit: {
      rest: 'GET /audit',
      openapi: {
        summary: "The vault's audit entries of the tenant (tenant administrator), newest first",
        description:
          'Who stored, changed, deleted, issued, redeemed or was refused, when, for which profile and case. Never a secret.',
        tags: [TAG],
      },
      async handler(ctx) {
        const caller = adminOf(ctx);
        const entries = await this.findDocs({ type: 'audit', tenantId: caller.tenantId });
        return {
          entries: entries
            .sort((a, b) => b.at.localeCompare(a.at))
            .slice(0, AUDIT_LIST_LIMIT)
            .map(auditEntry),
        };
      },
    },
  },

  methods: {
    // Only hosts of the operator's allowlist can become a target; without the list, none.
    requireAllowedHosts(fields) {
      const refusal = vault.hostRefusal(fields, vault.allowedHosts());
      if (!refusal) return;
      throw new MoleculerClientError(
        refusal === 'allowlist_unset'
          ? `No target hosts are allowed: ${vault.ALLOWED_HOSTS_ENV} is not set.`
          : `${refusal} is not on the operator's list of allowed target hosts.`,
        422,
        'VAULT_HOST_NOT_ALLOWED'
      );
    },

    requireKey() {
      const { key, reason } = vault.vaultKey();
      if (!key)
        throw new MoleculerClientError(
          `Companion vault is off (${reason}).`,
          503,
          'VAULT_DISABLED'
        );
      return key;
    },

    async findDocs(selector) {
      const { docs } = await this.db.find({ selector, limit: 10000 });
      return docs;
    },

    async profileOf(tenantId, profileId) {
      const doc = await this.db.get(profileDocId(tenantId, profileId)).catch(() => null);
      if (!doc)
        throw new MoleculerClientError('Profile not found.', 404, 'VAULT_PROFILE_NOT_FOUND');
      return doc;
    },

    // One audit entry: who, when, what, for which profile/case – never a secret.
    async audit(caller, event, details = {}) {
      const at = nowIso();
      await this.db.put({
        _id: `audit:${encodeURIComponent(caller.tenantId)}:${at}:${crypto.randomBytes(4).toString('hex')}`,
        type: 'audit',
        tenantId: caller.tenantId,
        at,
        actor: caller.userId,
        event,
        ...details,
      });
    },

    async refuse(caller, session, reason) {
      await this.audit(caller, 'session_refused', {
        reason,
        ...(session && session.tenantId === caller.tenantId
          ? { profileId: session.profileId, caseId: session.caseId, person: session.userId }
          : {}),
      });
      const status =
        {
          not_companion_service: 403,
          host_not_allowed: 403,
          other_tenant: 404,
          unknown_code: 404,
        }[reason] || 410;
      throw new MoleculerClientError(
        status === 410 ? 'Session code expired or already used.' : 'Session code not accepted.',
        status,
        'VAULT_CODE_REFUSED'
      );
    },
  },
};
