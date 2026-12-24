'use strict';

/**
 * Customer role of the STROMDAO Skill Registry (docs/skills/contract.md section 5, issue #178).
 *
 * With SKILLS_REGISTRY_URL and SKILLS_REGISTRY_TOKEN the instance synchronises the verified
 * catalog (name, description, metadata) into the skill store every SKILLS_REGISTRY_SYNC_HOURS,
 * fetches a skill's body only when the chat activates it, caches it until the version changes,
 * and reports daily activation counts. Chat questions never leave the instance.
 *
 * Offline: cached bodies stay usable for SKILLS_REGISTRY_GRACE_DAYS after the last successful
 * sync. A revoked licence (401/403) removes the registry catalog and cache after the same grace
 * period. Without configuration the instance simply has no registry skills.
 */

const crypto = require('node:crypto');
const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { principal } = require('../src/domain-router-policy');
const { createRegistryClient } = require('../src/skills/registry-client');
const { parsePublicKeys } = require('../src/skills/skill-signature');
const { skillError } = require('../src/skills/skill-format');

const TAG = 'Skills';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_REPORTS = 1000;
const SEEN_DAYS = 30;

const dayOf = (time) => new Date(time).toISOString().slice(0, 10);
const hash = (value) => crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');

function admin(ctx) {
  let p = null;
  try {
    p = principal(ctx);
  } catch {
    p = null;
  }
  if (!p?.roles.includes('ROLE_ADMIN')) {
    throw skillError('SKILL_FORBIDDEN', 'Requires ROLE_ADMIN.', 403);
  }
}

module.exports = {
  name: 'skill-registry-client',
  dependencies: ['skills'],

  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'SKILLS_REGISTRY_CLIENT_DB_PATH',
      defaultDbPath: './data/skills-registry-client',
    }),
  ],

  settings: {
    url: process.env.SKILLS_REGISTRY_URL || '',
    token: process.env.SKILLS_REGISTRY_TOKEN || '',
    publicKeys: parsePublicKeys(process.env.SKILLS_REGISTRY_PUBLIC_KEYS),
    syncHours: Number(process.env.SKILLS_REGISTRY_SYNC_HOURS || 6),
    graceDays: Number(process.env.SKILLS_REGISTRY_GRACE_DAYS || 7),
  },

  created() {
    this.enabled = Boolean(this.settings.url && this.settings.token);
    this.now = () => Date.now();
    this.client = this.enabled
      ? createRegistryClient({
          url: this.settings.url,
          token: this.settings.token,
          publicKeys: this.settings.publicKeys,
        })
      : null;
  },

  async started() {
    if (!this.enabled) return;
    if (!Object.keys(this.settings.publicKeys).length)
      this.logger.warn(
        '[skill-registry-client] SKILLS_REGISTRY_PUBLIC_KEYS empty: nothing verifies.'
      );
    this.firstSync = this.sync().catch((error) =>
      this.logger.warn(`Skill Registry sync failed: ${error.message}`)
    );
    const syncEvery = Math.max(0.25, this.settings.syncHours) * HOUR_MS;
    this.syncTimer = setInterval(() => {
      this.sync().catch((error) =>
        this.logger.warn(`Skill Registry sync failed: ${error.message}`)
      );
    }, syncEvery);
    this.reportTimer = setInterval(() => {
      this.report().catch((error) =>
        this.logger.warn(`Skill activation report failed: ${error.message}`)
      );
    }, HOUR_MS);
    this.syncTimer.unref?.();
    this.reportTimer.unref?.();
  },

  async stopped() {
    clearInterval(this.syncTimer);
    clearInterval(this.reportTimer);
    await this.firstSync;
  },

  events: {
    async 'skills.activated'(ctx) {
      if (!this.enabled || ctx.params?.scope !== 'registry') return;
      try {
        await this.countActivation(ctx.params);
      } catch (error) {
        this.logger.warn(`Skill activation not counted: ${error.message}`);
      }
    },
  },

  actions: {
    /** Body of a registry skill version: cached, or fetched and verified (internal). */
    body: {
      visibility: 'protected',
      params: {
        name: 'string',
        version: { type: 'number', integer: true, min: 1 },
        contentHash: 'string',
        headerHash: 'string',
      },
      async handler(ctx) {
        if (!this.enabled) return null;
        const state = await this.state();
        if (!this.usable(state)) return null;
        const { name, version, contentHash, headerHash } = ctx.params;
        const id = `body:${name}:${version}`;
        const cached = await this.db.get(id).catch(() => null);
        if (cached && cached.contentHash === contentHash) {
          return { skill: cached.skill, references: cached.references };
        }
        const head = await ctx.call('skills.summary', { scope: 'registry', name });
        if (!head) return null;
        try {
          const body = await this.client.body({
            name,
            version,
            contentHash,
            headerHash,
          });
          await this.db.put({
            ...(cached ? { _rev: cached._rev } : {}),
            _id: id,
            type: 'registry-body',
            name,
            version,
            contentHash,
            skill: body.skill,
            references: body.references,
            fetchedAt: new Date(this.now()).toISOString(),
          });
          return body;
        } catch (error) {
          this.logger.warn(`Skill ${name} v${version} not available: ${error.message}`);
          return null;
        }
      },
    },

    status: {
      rest: 'GET /skills/registry/status',
      openapi: {
        summary: 'State of the Skill Registry connection (ROLE_ADMIN)',
        tags: [TAG],
      },
      async handler(ctx) {
        admin(ctx);
        if (!this.enabled) return { enabled: false };
        const state = await this.state();
        const { rows } = await this.db.allDocs({ startkey: 'body:', endkey: 'body:￿' });
        const pending = (await this.activationDocs()).filter(
          (doc) => doc.sentActivations !== doc.activations
        ).length;
        return {
          enabled: true,
          usable: this.usable(state),
          lastSyncAt: state.lastSyncAt || null,
          lastAttemptAt: state.lastAttemptAt || null,
          lastError: state.lastError || null,
          licenceRefusedAt: state.licenceRefusedAt || null,
          rejectedEntries: state.rejected || [],
          catalogSkills: state.catalogSkills ?? 0,
          cachedBodies: rows.length,
          pendingReports: pending,
          lastReportAt: state.lastReportAt || null,
        };
      },
    },

    packageCatalog: {
      rest: 'GET /skills/registry/packages',
      openapi: {
        summary: 'Verified package catalog of the registry (ROLE_ADMIN)',
        description:
          'Package versions the registry offers whose signature verifies; `rejected` lists ids that failed.',
        tags: [TAG],
      },
      async handler(ctx) {
        admin(ctx);
        if (!this.enabled) return { configured: false, entries: [], rejected: [] };
        return { configured: true, ...(await this.client.packages()) };
      },
    },

    packageImport: {
      rest: 'POST /skills/registry/packages/import',
      params: { id: { type: 'string' }, version: { type: 'string' } },
      openapi: {
        summary: 'Import one registry package version into the local catalog (ROLE_ADMIN)',
        description:
          'Fetches the file map, checks content hash and signature, then imports it through the platform contract check (packages.import). A base package named in `extends` must be imported first.',
        tags: [TAG],
      },
      async handler(ctx) {
        admin(ctx);
        if (!this.enabled)
          throw skillError('SKILL_REGISTRY_NOT_CONFIGURED', 'No Skill Registry configured.', 409);
        const { entries } = await this.client.packages();
        const entry = entries.find(
          (e) => e.id === ctx.params.id && e.version === ctx.params.version
        );
        if (!entry) throw skillError('PACKAGE_NOT_FOUND', 'Package not in the registry.', 404);
        const files = await this.client.packageFiles(entry);
        return ctx.call('packages.import', { files }, { meta: ctx.meta });
      },
    },

    syncNow: {
      rest: 'POST /skills/registry/sync',
      openapi: {
        summary: 'Synchronise the Skill Registry catalog now and send pending counts (ROLE_ADMIN)',
        tags: [TAG],
      },
      async handler(ctx) {
        admin(ctx);
        if (!this.enabled) return { enabled: false };
        await this.sync();
        await this.report();
        return this.broker.call('skill-registry-client.status', {}, { meta: ctx.meta });
      },
    },
  },

  methods: {
    async state() {
      return (await this.db.get('state').catch(() => null)) || { _id: 'state' };
    },

    async saveState(patch) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const current = await this.state();
        try {
          await this.db.put({ ...current, ...patch, _id: 'state' });
          return;
        } catch (error) {
          if (error.status !== 409) throw error;
        }
      }
    },

    async instanceId() {
      const doc = await this.db.get('instance').catch(() => null);
      if (doc) return doc.instanceId;
      const instanceId = crypto.randomUUID();
      await this.db.put({ _id: 'instance', instanceId }).catch(() => null);
      return (await this.db.get('instance')).instanceId;
    },

    /** Cached bodies are usable within the grace period after the last successful sync. */
    usable(state, now = this.now()) {
      const grace = this.settings.graceDays * DAY_MS;
      if (!state.lastSyncAt) return true; // first sync pending: fetches still verify each body
      return now - Date.parse(state.lastSyncAt) <= grace;
    },

    async sync() {
      const now = this.now();
      try {
        const catalog = await this.client.catalog();
        const result = await this.broker.call('skills.syncRegistryCatalog', {
          entries: catalog.entries,
          complete: catalog.complete,
        });
        if (catalog.rejected.length)
          this.logger.warn('Skill Registry entries failed verification', {
            rejected: catalog.rejected,
          });
        await this.saveState({
          lastSyncAt: new Date(now).toISOString(),
          lastAttemptAt: new Date(now).toISOString(),
          lastError: null,
          licenceRefusedAt: null,
          rejected: catalog.rejected,
          catalogSkills: result.skills,
        });
      } catch (error) {
        const state = await this.state();
        const refused = error.status === 401 || error.status === 403;
        const licenceRefusedAt = refused
          ? state.licenceRefusedAt || new Date(now).toISOString()
          : state.licenceRefusedAt || null;
        await this.saveState({
          lastAttemptAt: new Date(now).toISOString(),
          lastError: error.message,
          licenceRefusedAt,
        });
        const grace = this.settings.graceDays * DAY_MS;
        if (licenceRefusedAt && now - Date.parse(licenceRefusedAt) > grace)
          await this.dropRegistry();
        throw error;
      }
    },

    /** Removes the registry catalog and every cached body (licence ended). */
    async dropRegistry() {
      await this.broker.call('skills.syncRegistryCatalog', { entries: [], complete: true });
      const { rows } = await this.db.allDocs({
        startkey: 'body:',
        endkey: 'body:￿',
        include_docs: true,
      });
      await Promise.all(rows.map((row) => this.db.remove(row.doc)));
      await this.saveState({ catalogSkills: 0 });
    },

    /** Counts a registry skill once per conversation; distinct tenants as hashes. */
    async countActivation({ name, version, forTenantId, conversationId }) {
      const now = this.now();
      const conversationKey = conversationId || `${forTenantId}:${now}`;
      const seenId = `seen:${hash(conversationKey)}:${name}`;
      const seen = await this.db.get(seenId).catch(() => null);
      if (seen) return false;
      await this.db.put({ _id: seenId, type: 'registry-seen', day: dayOf(now) }).catch(() => null);
      const id = `act:${dayOf(now)}:${name}:${version}`;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const doc = (await this.db.get(id).catch(() => null)) || {
          _id: id,
          type: 'registry-activation',
          day: dayOf(now),
          name,
          version,
          activations: 0,
          tenants: [],
          sentActivations: 0,
        };
        const tenant = hash(forTenantId || 'unknown');
        try {
          await this.db.put({
            ...doc,
            activations: doc.activations + 1,
            tenants: doc.tenants.includes(tenant) ? doc.tenants : [...doc.tenants, tenant],
          });
          return true;
        } catch (error) {
          if (error.status !== 409) throw error;
        }
      }
      return false;
    },

    async activationDocs() {
      const { rows } = await this.db.allDocs({
        startkey: 'act:',
        endkey: 'act:￿',
        include_docs: true,
      });
      return rows.map((row) => row.doc).filter(Boolean);
    },

    /** Sends every changed day count; idempotent on the registry side. */
    async report() {
      const changed = (await this.activationDocs())
        .filter((doc) => doc.sentActivations !== doc.activations)
        .slice(0, MAX_REPORTS);
      if (changed.length) {
        await this.client.reportActivations(
          await this.instanceId(),
          changed.map((doc) => ({
            day: doc.day,
            name: doc.name,
            version: doc.version,
            activations: doc.activations,
            tenants: doc.tenants.length,
          }))
        );
        await Promise.all(
          changed.map(async (doc) => {
            const current = await this.db.get(doc._id).catch(() => null);
            if (current?.activations === doc.activations)
              await this.db.put({ ...current, sentActivations: doc.activations }).catch(() => null);
          })
        );
        await this.saveState({ lastReportAt: new Date(this.now()).toISOString() });
      }
      await this.pruneSeen();
      return changed.length;
    },

    async pruneSeen() {
      const cutoff = dayOf(this.now() - SEEN_DAYS * DAY_MS);
      const { rows } = await this.db.allDocs({
        startkey: 'seen:',
        endkey: 'seen:￿',
        include_docs: true,
      });
      const old = rows.map((row) => row.doc).filter((doc) => doc && doc.day < cutoff);
      await Promise.all(old.map((doc) => this.db.remove(doc).catch(() => null)));
    },
  },
};
