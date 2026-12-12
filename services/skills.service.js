'use strict';

/**
 * Skills store and delivery endpoints (docs/skills/contract.md, epic #172, issue #174).
 *
 * The separate Skill Builder delivers reviewed SKILL.md files here; CET has no approval step.
 * Global skills may be delivered by platform administration (ROLE_ADMIN), tenant skills also by
 * the tenant's own administration. Every tenant principal reads the global skills and the
 * skills of its own tenant. The store is the source of truth; every change is announced as
 * `skills.changed` so search indexes can follow.
 */

const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { principal } = require('../src/domain-router-policy');
const { parseSkillDelivery, skillError, validateName } = require('../src/skills/skill-format');
const store = require('../src/skills/skill-store');

const TAG = 'Skills';
const DAY_MS = 24 * 60 * 60 * 1000;
const TENANT_ID_PATTERN = /^[A-Za-z0-9._@:-]{1,64}$/;

function caller(ctx) {
  try {
    return principal(ctx);
  } catch {
    throw skillError(
      'SKILL_FORBIDDEN',
      'An authenticated tenant principal with an energy role is required.',
      403
    );
  }
}

const isPlatformAdmin = (p) => p.roles.includes('ROLE_ADMIN');

function assertTenantId(tenantId) {
  if (typeof tenantId !== 'string' || !TENANT_ID_PATTERN.test(tenantId)) {
    throw skillError('SKILL_REQUEST_INVALID', 'tenantId is not valid.', 400);
  }
}

function assertName(name) {
  try {
    validateName(name);
  } catch {
    throw skillError('SKILL_NOT_FOUND', 'Skill not found.', 404);
  }
}

function canWrite(p, scope, tenantId) {
  if (isPlatformAdmin(p)) return true;
  return scope === 'tenant' && p.roles.includes('ROLE_TENANT_ADMIN') && p.tenantId === tenantId;
}

function assertWrite(p, scope, tenantId) {
  if (!canWrite(p, scope, tenantId)) {
    throw skillError(
      'SKILL_FORBIDDEN',
      scope === 'global'
        ? 'Global skills require platform administration (ROLE_ADMIN).'
        : 'Tenant skills require platform administration or the administration of this tenant.',
      403
    );
  }
}

const canReadTenant = (p, tenantId) => isPlatformAdmin(p) || p.tenantId === tenantId;

const deliveryParams = {
  name: { type: 'string' },
  skill: { type: 'any', optional: true },
  references: { type: 'any', optional: true },
  contentHash: { type: 'any', optional: true },
  builder: { type: 'any', optional: true },
};

const deliveryBody = {
  required: true,
  content: {
    'application/json': {
      schema: {
        type: 'object',
        required: ['skill'],
        properties: {
          skill: { type: 'string', description: 'Full SKILL.md text (frontmatter + Markdown).' },
          references: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Optional reference files: "references/<name>.md" → Markdown.',
          },
          contentHash: {
            type: 'string',
            description: 'Optional sha256 computed by the builder (contract section 3.2).',
          },
          builder: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Optional provenance for the audit trail (release, approval reference).',
          },
        },
      },
      example: {
        skill:
          "---\nname: example-missing-meter-reading\ndescription: Guides the clarification of a missing meter reading. Use when a reading is missing.\nmetadata:\n  version: '1'\n---\n\n## Goal\n…\n",
        references: { 'references/deadlines.md': '# Deadlines\n…' },
        builder: { release: 'builder-1.0.0' },
      },
    },
  },
};

const nameParameter = {
  name: 'name',
  in: 'path',
  required: true,
  schema: { type: 'string', pattern: '^[a-z0-9]+(-[a-z0-9]+)*$', maxLength: 64 },
};
const tenantParameter = {
  name: 'tenantId',
  in: 'path',
  required: true,
  schema: { type: 'string', maxLength: 64 },
};
const versionParameter = {
  name: 'version',
  in: 'query',
  required: false,
  schema: { type: 'integer', minimum: 1 },
};

module.exports = {
  name: 'skills',

  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'SKILLS_DB_PATH',
      defaultDbPath: './data/skills',
    }),
  ],

  settings: {
    retiredRetentionDays: Number(process.env.SKILLS_RETIRED_RETENTION_DAYS || 90),
  },

  async started() {
    this.purgeTimer = setInterval(() => {
      this.purgeExpired().catch((error) =>
        this.logger.warn(`Skill retention cleanup failed: ${error.message}`)
      );
    }, DAY_MS);
    this.purgeTimer.unref?.();
  },

  async stopped() {
    clearInterval(this.purgeTimer);
  },

  actions: {
    putGlobal: {
      rest: 'PUT /skills/global/:name',
      params: deliveryParams,
      openapi: {
        summary: 'Deliver a global skill (new skill or new version)',
        description:
          'SKILL.md in the Agent Skills format, see docs/skills/contract.md. Requires ROLE_ADMIN. ' +
          '201 = stored, 200 = same version and content already stored.',
        tags: [TAG],
        parameters: [nameParameter],
        requestBody: deliveryBody,
      },
      handler(ctx) {
        return this.deliver(ctx, 'global', null);
      },
    },

    putTenant: {
      rest: 'PUT /skills/tenants/:tenantId/:name',
      params: { ...deliveryParams, tenantId: { type: 'string' } },
      openapi: {
        summary: 'Deliver a tenant skill (new skill or new version)',
        description:
          'SKILL.md in the Agent Skills format, see docs/skills/contract.md. Requires ROLE_ADMIN ' +
          'or ROLE_TENANT_ADMIN of this tenant.',
        tags: [TAG],
        parameters: [tenantParameter, nameParameter],
        requestBody: deliveryBody,
      },
      handler(ctx) {
        return this.deliver(ctx, 'tenant', ctx.params.tenantId);
      },
    },

    retireGlobal: {
      rest: 'DELETE /skills/global/:name',
      params: { name: { type: 'string' } },
      openapi: {
        summary: 'Retire a global skill',
        description: 'It is no longer used at once and removed after the retention period.',
        tags: [TAG],
        parameters: [nameParameter],
      },
      handler(ctx) {
        return this.retire(ctx, 'global', null);
      },
    },

    retireTenant: {
      rest: 'DELETE /skills/tenants/:tenantId/:name',
      params: { name: { type: 'string' }, tenantId: { type: 'string' } },
      openapi: {
        summary: 'Retire a tenant skill',
        tags: [TAG],
        parameters: [tenantParameter, nameParameter],
      },
      handler(ctx) {
        return this.retire(ctx, 'tenant', ctx.params.tenantId);
      },
    },

    purgeTenantSkills: {
      rest: 'DELETE /skills/tenants/:tenantId',
      params: { tenantId: { type: 'string' } },
      openapi: {
        summary: 'Remove all skills of a tenant at once (offboarding)',
        description: 'Requires ROLE_ADMIN. Store and search index are cleared immediately.',
        tags: [TAG],
        parameters: [tenantParameter],
      },
      async handler(ctx) {
        const p = caller(ctx);
        assertTenantId(ctx.params.tenantId);
        if (!isPlatformAdmin(p)) {
          throw skillError('SKILL_FORBIDDEN', 'Offboarding requires ROLE_ADMIN.', 403);
        }
        const removed = await store.purgeTenant(this.db, ctx.params.tenantId, {
          actor: { actorId: p.actorId, tenantId: p.tenantId },
        });
        for (const skill of removed) this.announce({ ...skill, status: 'removed' });
        return { tenantId: ctx.params.tenantId, removed: removed.length };
      },
    },

    list: {
      rest: 'GET /skills',
      params: {
        scope: { type: 'enum', values: ['global', 'registry', 'tenant'], optional: true },
        domain: { type: 'string', optional: true },
        includeRetired: { type: 'boolean', optional: true, convert: true },
        tenantId: { type: 'string', optional: true },
        allTenants: { type: 'boolean', optional: true, convert: true },
      },
      openapi: {
        summary: 'List the skills visible to the caller',
        description:
          'Global and registry skills plus the skills of the own tenant. ROLE_ADMIN may pass ' +
          'tenantId or allTenants=true.',
        tags: [TAG],
        parameters: [
          {
            name: 'scope',
            in: 'query',
            schema: { type: 'string', enum: ['global', 'registry', 'tenant'] },
          },
          { name: 'domain', in: 'query', schema: { type: 'string' } },
          { name: 'includeRetired', in: 'query', schema: { type: 'boolean' } },
          { name: 'tenantId', in: 'query', schema: { type: 'string' } },
          { name: 'allTenants', in: 'query', schema: { type: 'boolean' } },
        ],
      },
      async handler(ctx) {
        const p = caller(ctx);
        const { scope, domain, includeRetired, allTenants } = ctx.params;
        let tenantId = p.tenantId;
        if (ctx.params.tenantId && ctx.params.tenantId !== p.tenantId) {
          if (!isPlatformAdmin(p)) {
            throw skillError('SKILL_FORBIDDEN', 'Other tenants require ROLE_ADMIN.', 403);
          }
          assertTenantId(ctx.params.tenantId);
          tenantId = ctx.params.tenantId;
        }
        if (allTenants && !isPlatformAdmin(p)) {
          throw skillError('SKILL_FORBIDDEN', 'allTenants requires ROLE_ADMIN.', 403);
        }
        const items = (
          await store.listVisible(this.db, {
            tenantId,
            allTenants: Boolean(allTenants),
            includeRetired: Boolean(includeRetired),
          })
        )
          .filter((item) => !scope || item.scope === scope)
          .filter((item) => !domain || item.domains.includes(domain));
        return { tenantId, items };
      },
    },

    audit: {
      rest: 'GET /skills/audit',
      params: {
        limit: { type: 'number', integer: true, min: 1, max: 500, optional: true, convert: true },
      },
      openapi: {
        summary: 'Audit trail of skill deliveries, retirements and purges',
        description: 'Requires ROLE_ADMIN.',
        tags: [TAG],
        parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', maximum: 500 } }],
      },
      async handler(ctx) {
        const p = caller(ctx);
        if (!isPlatformAdmin(p)) {
          throw skillError('SKILL_FORBIDDEN', 'The audit trail requires ROLE_ADMIN.', 403);
        }
        return { items: await store.auditEntries(this.db, { limit: ctx.params.limit || 100 }) };
      },
    },

    getGlobal: {
      rest: 'GET /skills/global/:name',
      params: {
        name: { type: 'string' },
        version: { type: 'number', integer: true, min: 1, optional: true, convert: true },
      },
      openapi: {
        summary: 'Read a global skill (current version or ?version=)',
        tags: [TAG],
        parameters: [nameParameter, versionParameter],
      },
      async handler(ctx) {
        caller(ctx);
        return this.read('global', null, ctx.params);
      },
    },

    getTenant: {
      rest: 'GET /skills/tenants/:tenantId/:name',
      params: {
        name: { type: 'string' },
        tenantId: { type: 'string' },
        version: { type: 'number', integer: true, min: 1, optional: true, convert: true },
      },
      openapi: {
        summary: 'Read a tenant skill (current version or ?version=)',
        tags: [TAG],
        parameters: [tenantParameter, nameParameter, versionParameter],
      },
      async handler(ctx) {
        const p = caller(ctx);
        if (!canReadTenant(p, ctx.params.tenantId)) {
          throw skillError('SKILL_NOT_FOUND', 'Skill not found.', 404);
        }
        return this.read('tenant', ctx.params.tenantId, ctx.params);
      },
    },

    // ── Internal (not reachable through the gateway) ──────────────────────────────────────

    /** Active skills a tenant may use: global, registry and the tenant's own (summaries). */
    visibleFor: {
      visibility: 'protected',
      params: { tenantId: { type: 'string', optional: true } },
      async handler(ctx) {
        return store.listVisible(this.db, { tenantId: ctx.params.tenantId || null });
      },
    },

    /** Every active skill of the instance (summaries), for rebuilding search indexes. */
    allActive: {
      visibility: 'protected',
      async handler() {
        return store.listVisible(this.db, { allTenants: true });
      },
    },

    /** Global skills incl. retired ones, with hashes, for the Skill Registry catalog. */
    globalHeads: {
      visibility: 'protected',
      async handler() {
        const heads = await store.listScope(this.db, 'global');
        return heads.map((head) => ({ ...store.summaryOf(head), header: head.header }));
      },
    },

    /** One stored version of a global skill (any status), for the Skill Registry. */
    globalVersion: {
      visibility: 'protected',
      params: { name: 'string', version: { type: 'number', integer: true, min: 1 } },
      async handler(ctx) {
        return store.getSkill(this.db, { scope: 'global', ...ctx.params });
      },
    },

    /** Full current version of one skill, for use in chat. Tenant visibility is checked. */
    forUse: {
      visibility: 'protected',
      params: {
        scope: { type: 'enum', values: ['global', 'registry', 'tenant'] },
        name: { type: 'string' },
        tenantId: { type: 'string', optional: true },
        forTenantId: { type: 'string', optional: true },
      },
      async handler(ctx) {
        const { scope, name, tenantId, forTenantId } = ctx.params;
        if (scope === 'tenant' && tenantId !== forTenantId) return null;
        if (scope === 'registry') return this.registrySkillForUse(ctx, name);
        const skill = await store.getSkill(this.db, { scope, tenantId, name });
        return skill && skill.status === store.STATUS_ACTIVE ? skill : null;
      },
    },

    /** Summary of one active skill (for the search index), or null. */
    summary: {
      visibility: 'protected',
      params: {
        scope: { type: 'enum', values: ['global', 'registry', 'tenant'] },
        name: { type: 'string' },
        tenantId: { type: 'string', optional: true },
      },
      async handler(ctx) {
        const head = await store.getHead(this.db, ctx.params);
        return head && head.status === store.STATUS_ACTIVE ? store.summaryOf(head) : null;
      },
    },

    /** Applies a verified Skill Registry catalog (customer role, skill-registry-client). */
    syncRegistryCatalog: {
      visibility: 'protected',
      params: { entries: { type: 'array' }, complete: { type: 'boolean', optional: true } },
      async handler(ctx) {
        const changes = await store.syncRegistryCatalog(this.db, ctx.params.entries, {
          complete: ctx.params.complete !== false,
        });
        for (const change of changes) this.announce(change);
        return {
          changes: changes.length,
          skills: (await store.listScope(this.db, 'registry')).length,
        };
      },
    },
  },

  methods: {
    async deliver(ctx, scope, tenantId) {
      const p = caller(ctx);
      if (scope === 'tenant') assertTenantId(tenantId);
      assertWrite(p, scope, tenantId);
      const { name, skill, references, contentHash, builder } = ctx.params;
      if (typeof skill !== 'string') {
        throw skillError('SKILL_REQUEST_INVALID', 'skill (SKILL.md text) is required.', 400);
      }
      if (contentHash !== undefined && typeof contentHash !== 'string') {
        throw skillError('SKILL_REQUEST_INVALID', 'contentHash must be a string.', 400);
      }
      const parsed = parseSkillDelivery({
        scope,
        name,
        skill,
        references,
        contentHash,
        builder,
      });
      const outcome = await store.deliverSkill(this.db, parsed, {
        tenantId,
        actor: { actorId: p.actorId, tenantId: p.tenantId },
      });
      ctx.meta.$statusCode = outcome.status;
      if (outcome.changed) {
        this.announce({ scope, tenantId, name, version: parsed.version, status: 'active' });
      }
      return outcome.result;
    },

    async retire(ctx, scope, tenantId) {
      const p = caller(ctx);
      if (scope === 'tenant') assertTenantId(tenantId);
      assertName(ctx.params.name);
      assertWrite(p, scope, tenantId);
      const outcome = await store.retireSkill(
        this.db,
        { scope, tenantId, name: ctx.params.name },
        { actor: { actorId: p.actorId, tenantId: p.tenantId } }
      );
      if (outcome.changed) {
        this.announce({ scope, tenantId, name: ctx.params.name, status: 'retired' });
      }
      return outcome.result;
    },

    async read(scope, tenantId, { name, version }) {
      assertName(name);
      if (scope === 'tenant') assertTenantId(tenantId);
      const skill = await store.getSkill(this.db, { scope, tenantId, name, version });
      if (!skill) throw skillError('SKILL_NOT_FOUND', 'Skill not found.', 404);
      return skill;
    },

    /** A registry skill's body comes from the registry client (fetched on use, cached). */
    async registrySkillForUse(ctx, name) {
      const head = await store.getHead(this.db, { scope: 'registry', name });
      if (!head || head.status !== store.STATUS_ACTIVE) return null;
      const body = await ctx
        .call('skill-registry-client.body', {
          name,
          version: head.version,
          contentHash: head.contentHash,
          headerHash: head.headerHash,
        })
        .catch(() => null);
      if (!body) return null;
      return store.fullOf(head, {
        version: head.version,
        contentHash: head.contentHash,
        headerHash: head.headerHash,
        header: head.header,
        skill: body.skill,
        references: body.references,
        deliveredAt: head.updatedAt,
      });
    },

    announce(change) {
      this.broker.emit('skills.changed', { tenantId: null, ...change });
    },

    async purgeExpired(now = Date.now()) {
      const days = this.settings.retiredRetentionDays;
      if (!Number.isFinite(days) || days < 0) return [];
      const cutoff = new Date(now - days * DAY_MS).toISOString();
      const removed = await store.purgeRetired(this.db, cutoff);
      for (const skill of removed) this.announce({ ...skill, status: 'removed' });
      return removed;
    },
  },
};
