'use strict';

/**
 * STROMDAO Skill Registry role (docs/skills/contract.md section 5, epic #172, issue #177).
 *
 * Switched on with SKILLS_ROLE=registry and an Ed25519 signing key. The global skills of this
 * instance are the registry catalog. A licensed customer instance holds a token with the scope
 * `skills-registry` (read-only suffices; the licence is all or nothing): it reads the catalog and
 * single versions and reports its daily activation counts. Without the role every endpoint
 * answers 404, so a normal instance exposes nothing.
 *
 * Packages (docs/packages/contract.md) are distributed the same way: the registry lists every
 * package version of its catalog with content hash and signature, and serves the file map of one
 * version. A customer instance imports it through the same contract check as any other import.
 */

const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { principal } = require('../src/domain-router-policy');
const { extractCallerRoles } = require('../src/auth-role-helpers');
const { skillError, NAME_PATTERN } = require('../src/skills/skill-format');
const { loadPrivateKey, sign, signPackage } = require('../src/skills/skill-signature');

const TAG = 'Skill Registry';
const LICENCE_SCOPE = 'skills-registry';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_REPORTS = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function disabled() {
  return skillError('SKILL_REGISTRY_DISABLED', 'Not found.', 404);
}

function licensee(ctx) {
  const scopes = extractCallerRoles(ctx).map((value) => value.toLowerCase());
  const tenantId = ctx.meta?.apiToken?.tenantId || null;
  if (!scopes.includes(LICENCE_SCOPE) || !tenantId) {
    throw skillError('SKILL_LICENCE_REQUIRED', 'A Skill Registry licence token is required.', 403);
  }
  return { tenantId, tokenId: ctx.meta.apiToken.id || null };
}

function platformAdmin(ctx) {
  let p = null;
  try {
    p = principal(ctx);
  } catch {
    p = null;
  }
  if (!p?.roles.includes('ROLE_ADMIN')) {
    throw skillError('SKILL_FORBIDDEN', 'Requires ROLE_ADMIN.', 403);
  }
  return p;
}

function validDay(day, now) {
  if (typeof day !== 'string' || !DAY_PATTERN.test(day)) return false;
  const time = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== day) return false;
  return time <= now + DAY_MS && time >= now - 400 * DAY_MS;
}

function boundedInt(value, max) {
  return Number.isInteger(value) && value >= 0 && value <= max;
}

function validateReport(report, now) {
  if (!report || typeof report !== 'object') return false;
  return (
    validDay(report.day, now) &&
    typeof report.name === 'string' &&
    report.name.length <= 64 &&
    NAME_PATTERN.test(report.name) &&
    Number.isInteger(report.version) &&
    report.version >= 1 &&
    boundedInt(report.activations, 1_000_000) &&
    boundedInt(report.tenants, 100_000)
  );
}

module.exports = {
  name: 'skill-registry',

  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'SKILLS_REGISTRY_DB_PATH',
      defaultDbPath: './data/skills-registry',
    }),
  ],

  settings: {
    role: (process.env.SKILLS_ROLE || '').trim().toLowerCase(),
    signingKey: process.env.SKILLS_REGISTRY_SIGNING_KEY || '',
    keyId: process.env.SKILLS_REGISTRY_KEY_ID || '',
  },

  created() {
    this.enabled = false;
    if (this.settings.role !== 'registry') return;
    if (!this.settings.signingKey || !this.settings.keyId) {
      this.logger.warn(
        '[skill-registry] SKILLS_ROLE=registry without SKILLS_REGISTRY_SIGNING_KEY/KEY_ID; disabled.'
      );
      return;
    }
    try {
      this.privateKey = loadPrivateKey(this.settings.signingKey);
      this.enabled = true;
    } catch (error) {
      this.logger.warn(
        `[skill-registry] signing key unusable, registry disabled: ${error.message}`
      );
    }
  },

  actions: {
    catalog: {
      rest: 'GET /registry/catalog',
      params: { since: { type: 'string', optional: true } },
      openapi: {
        summary: 'Skill Registry catalog (licence token with scope skills-registry)',
        description:
          'Name, description, metadata, hashes and signature of every registry skill. Without ' +
          '`since` the catalog is complete and replaces the local one; with `since` only changes.',
        tags: [TAG],
        parameters: [{ name: 'since', in: 'query', schema: { type: 'string' } }],
      },
      async handler(ctx) {
        if (!this.enabled) throw disabled();
        licensee(ctx);
        const heads = await ctx.call('skills.globalHeads');
        const since = ctx.params.since || null;
        const changed = since ? heads.filter((head) => head.updatedAt > since) : heads;
        const cursor = [since || '', ...heads.map((head) => head.updatedAt)]
          .sort((a, b) => a.localeCompare(b))
          .at(-1);
        return {
          cursor,
          complete: !since,
          skills: changed.map((head) => this.catalogEntry(head)),
        };
      },
    },

    version: {
      rest: 'GET /registry/skills/:name/:version',
      params: {
        name: { type: 'string' },
        version: { type: 'number', integer: true, min: 1, convert: true },
      },
      openapi: {
        summary: 'Body and reference files of one registry skill version',
        tags: [TAG],
        parameters: [
          { name: 'name', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'version', in: 'path', required: true, schema: { type: 'integer' } },
        ],
      },
      async handler(ctx) {
        if (!this.enabled) throw disabled();
        licensee(ctx);
        const { name, version } = ctx.params;
        if (!NAME_PATTERN.test(name) || name.length > 64) {
          throw skillError('SKILL_NOT_FOUND', 'Skill not found.', 404);
        }
        const skill = await ctx.call('skills.globalVersion', { name, version });
        if (!skill) throw skillError('SKILL_NOT_FOUND', 'Skill not found.', 404);
        const entry = {
          name,
          version,
          headerHash: skill.headerHash,
          contentHash: skill.contentHash,
        };
        return {
          ...entry,
          skill: skill.skill,
          references: Object.fromEntries(skill.references.map((ref) => [ref.path, ref.text])),
          keyId: this.settings.keyId,
          signature: sign(entry, this.privateKey),
        };
      },
    },

    packages: {
      rest: 'GET /registry/packages',
      openapi: {
        summary: 'Package catalog of the registry (licence token with scope skills-registry)',
        description:
          'Every package version with id, kind, family, model id, base package, review status, content hash and Ed25519 signature over id, version and content hash.',
        tags: [TAG],
      },
      async handler(ctx) {
        if (!this.enabled) throw disabled();
        licensee(ctx);
        const entries = await ctx.call('packages.registryEntries');
        return {
          packages: entries.map((entry) => ({
            id: entry.id,
            version: entry.version,
            kind: entry.kind,
            title: entry.title,
            family: entry.family,
            modelId: entry.modelId,
            extends: entry.extends,
            contract: entry.contract,
            review: entry.review,
            contentHash: entry.contentHash,
            keyId: this.settings.keyId,
            signature: signPackage(entry, this.privateKey),
          })),
        };
      },
    },

    packageVersion: {
      rest: 'GET /registry/packages/:id/:version',
      params: { id: { type: 'string' }, version: { type: 'string' } },
      openapi: {
        summary: 'File map of one registry package version',
        tags: [TAG],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'version', in: 'path', required: true, schema: { type: 'string' } },
        ],
      },
      async handler(ctx) {
        if (!this.enabled) throw disabled();
        licensee(ctx);
        const found = await ctx.call('packages.registryFiles', {
          id: ctx.params.id,
          version: ctx.params.version,
        });
        if (!found) throw skillError('PACKAGE_NOT_FOUND', 'Package not found.', 404);
        return {
          ...found,
          keyId: this.settings.keyId,
          signature: signPackage(found, this.privateKey),
        };
      },
    },

    reportActivations: {
      rest: 'POST /registry/activations',
      params: { instanceId: { type: 'any' }, reports: { type: 'any' } },
      openapi: {
        summary: 'Daily skill activation counts of a licensed instance',
        description:
          'Idempotent per (instanceId, day, name, version): a resent report replaces the earlier ' +
          'one. No question text and no tenant ids, only counts.',
        tags: [TAG],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              example: {
                instanceId: '9f1c2b7e-1d2a-4c3b-9a8e-0b1c2d3e4f50',
                reports: [
                  {
                    day: '2026-12-12',
                    name: 'example-missing-meter-reading',
                    version: 3,
                    activations: 17,
                    tenants: 2,
                  },
                ],
              },
            },
          },
        },
      },
      async handler(ctx) {
        if (!this.enabled) throw disabled();
        const licence = licensee(ctx);
        const { instanceId, reports } = ctx.params;
        if (typeof instanceId !== 'string' || !UUID_PATTERN.test(instanceId)) {
          throw skillError('SKILL_REQUEST_INVALID', 'instanceId must be a UUID.', 400);
        }
        if (!Array.isArray(reports) || reports.length > MAX_REPORTS) {
          throw skillError(
            'SKILL_REQUEST_INVALID',
            `reports must be a list (max ${MAX_REPORTS}).`,
            400
          );
        }
        const now = Date.now();
        const invalid = reports.findIndex((report) => !validateReport(report, now));
        if (invalid !== -1) {
          throw skillError('SKILL_REQUEST_INVALID', `reports[${invalid}] is not valid.`, 400);
        }
        const receivedAt = new Date(now).toISOString();
        // One write per (instance, day, skill, version); the last report of a key wins.
        const byId = new Map(
          reports.map((report) => [
            `act:${instanceId.toLowerCase()}:${report.day}:${report.name}:${report.version}`,
            report,
          ])
        );
        await Promise.all(
          [...byId].map(async ([id, report]) => {
            const existing = await this.db.get(id).catch(() => null);
            await this.db.put({
              ...(existing ? { _rev: existing._rev } : {}),
              _id: id,
              type: 'skill-activation',
              instanceId: instanceId.toLowerCase(),
              licenseeTenantId: licence.tenantId,
              tokenId: licence.tokenId,
              day: report.day,
              name: report.name,
              version: report.version,
              activations: report.activations,
              tenants: report.tenants,
              receivedAt,
            });
          })
        );
        ctx.meta.$statusCode = 202;
        return { accepted: reports.length };
      },
    },

    activationSummary: {
      rest: 'GET /registry/activations/summary',
      params: { from: { type: 'string', optional: true }, to: { type: 'string', optional: true } },
      openapi: {
        summary: 'Activation counts per skill and version (ROLE_ADMIN)',
        tags: [TAG],
        parameters: [
          { name: 'from', in: 'query', schema: { type: 'string', format: 'date' } },
          { name: 'to', in: 'query', schema: { type: 'string', format: 'date' } },
        ],
      },
      async handler(ctx) {
        if (!this.enabled) throw disabled();
        platformAdmin(ctx);
        const { from = '0000-00-00', to = '9999-99-99' } = ctx.params;
        const { rows } = await this.db.allDocs({
          startkey: 'act:',
          endkey: 'act:￿',
          include_docs: true,
        });
        const bySkill = new Map();
        for (const { doc } of rows) {
          if (!doc || doc.day < from || doc.day > to) continue;
          const key = `${doc.name}@${doc.version}`;
          const item = bySkill.get(key) || {
            name: doc.name,
            version: doc.version,
            activations: 0,
            instances: new Set(),
            licensees: new Set(),
            lastDay: '',
          };
          item.activations += doc.activations;
          item.instances.add(doc.instanceId);
          item.licensees.add(doc.licenseeTenantId);
          if (doc.day > item.lastDay) item.lastDay = doc.day;
          bySkill.set(key, item);
        }
        const items = [...bySkill.values()]
          .map((item) => ({
            ...item,
            instances: item.instances.size,
            licensees: item.licensees.size,
          }))
          .sort((a, b) => b.activations - a.activations || a.name.localeCompare(b.name));
        return { from, to, items };
      },
    },
  },

  methods: {
    catalogEntry(head) {
      const header = head.header || {};
      const entry = {
        name: head.name,
        version: head.version,
        headerHash: head.headerHash,
        contentHash: head.contentHash,
      };
      return {
        ...entry,
        status: head.status,
        description: header.description ?? head.description,
        ...(header.license !== undefined ? { license: header.license } : {}),
        ...(header.compatibility !== undefined ? { compatibility: header.compatibility } : {}),
        metadata: header.metadata || {},
        keyId: this.settings.keyId,
        signature: sign(entry, this.privateKey),
        updatedAt: head.updatedAt,
      };
    },
  },
};
