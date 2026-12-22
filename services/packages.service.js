'use strict';

/**
 * Packages: catalog, import and tenant assignment (docs/packages/contract.md).
 *
 * The catalog holds the built-in packages (packages/, CET_PACKAGES_DIRS) and packages imported as
 * file maps. Every import goes through the platform contract check, including `extends`; a package
 * that fails is not stored. A stored version is immutable: new content needs a new version.
 *
 * A tenant assignment lists the package ids a tenant may use. A tenant without an assignment may
 * use every package whose setup it has completed (transition until assignments are managed in the
 * console).
 *
 * Actions
 *   list, get              GET  /packages/catalog, /packages/catalog/:id (tenant or platform admin)
 *   import                 POST /packages/import                   (platform admin)
 *   assignmentRead         GET  /packages/assignment               (tenant admin, own tenant)
 *   assignmentPut/Delete   PUT|DELETE /packages/assignments/:tenantId (platform admin)
 *   models, assignment     (internal) model ids of task packages, a tenant's assignment
 *   registryEntries, registryFiles (internal) for the registry role (skill-registry service)
 */

const { Errors } = require('moleculer');
const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { principal } = require('../src/domain-router-policy');
const { BUILTIN_DIR, createPackageCatalog, packageDirs } = require('../src/case-packages/catalog');

const TAG = 'Packages';
const ADMIN_ROLES = ['ROLE_TENANT_ADMIN', 'ROLE_ADMIN'];
const ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const MAX_ASSIGNED = 50;

const key = {
  pkg: (id, version) => `package:${id}:${version}`,
  assignment: (tenantId) => `assignment:${tenantId}`,
};

function fail(message, status, type, data) {
  throw new Errors.MoleculerClientError(message, status, type, data);
}

function caller(ctx, roles) {
  let p = null;
  try {
    p = principal(ctx);
  } catch {
    p = null;
  }
  if (!p || !p.roles.some((role) => roles.includes(role)))
    fail(`Requires ${roles.join(' or ')}.`, 403, 'PACKAGES_FORBIDDEN');
  return p;
}

function responses(ok, extra = {}) {
  return {
    200: { description: ok },
    403: { description: 'Not allowed for the caller.' },
    ...extra,
  };
}

module.exports = {
  name: 'packages',

  // REST paths below are complete (/packages/...); without this the gateway prefixes the service name.
  settings: { rest: '/' },

  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'PACKAGES_DB_PATH',
      defaultDbPath: './data/packages',
      indexes: [['type']],
    }),
  ],

  async started() {
    this.catalog = createPackageCatalog();
    for (const dir of this.settings.packageDirs || packageDirs())
      this.catalog.loadDirectory(dir, dir === BUILTIN_DIR ? 'builtin' : 'directory');
    const { docs } = await this.db.find({ selector: { type: 'package' } });
    // Bases first, then oldest version first, so `extends` resolves as it did at import time.
    docs.sort(
      (a, b) =>
        (a.kind === 'base' ? 0 : 1) - (b.kind === 'base' ? 0 : 1) ||
        String(a.importedAt).localeCompare(String(b.importedAt))
    );
    for (const doc of docs) {
      if (!doc?.files) continue;
      const result = this.catalog.add(doc.files, { source: 'import' });
      if (!result.ok)
        this.logger.warn(
          `[packages] stored package ${doc.packageId} ${doc.version} no longer passes the contract: ${result.errors.join('; ')}`
        );
    }
  },

  actions: {
    list: {
      rest: 'GET /packages/catalog',
      openapi: {
        tags: [TAG],
        summary: 'Package catalog',
        description:
          'Every package of this instance (newest version per id): id, version, kind (task|base), title, family, model id, base package, review status, content hash and source (builtin, directory, import).',
        responses: responses('The catalog.'),
      },
      handler(ctx) {
        caller(ctx, ADMIN_ROLES);
        return { packages: this.catalog.list() };
      },
    },

    get: {
      rest: 'GET /packages/catalog/:id',
      params: { id: { type: 'string' }, version: { type: 'string', optional: true } },
      openapi: {
        tags: [TAG],
        summary: 'One package: manifest after `extends`, case types, rule ids, roles, triggers',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'version', in: 'query', schema: { type: 'string' } },
        ],
        responses: responses('The package.', { 404: { description: 'Unknown package.' } }),
      },
      handler(ctx) {
        caller(ctx, ADMIN_ROLES);
        const pkg = this.catalog.get(ctx.params.id, ctx.params.version);
        if (!pkg) fail('Package not found.', 404, 'PACKAGE_NOT_FOUND');
        return {
          kind: pkg.kind,
          base: pkg.base,
          contentHash: pkg.contentHash,
          manifest: pkg.manifest,
          casetypes: Object.values(pkg.casetypes).map((c) => ({ id: c.id, title: c.title })),
          rules: pkg.rules.map((r) => r.id),
          roles: pkg.handover.roles,
          triggers: pkg.triggers.map((t) => ({ id: t.id, casetype: t.casetype })),
          tests: pkg.tests.length,
        };
      },
    },

    import: {
      rest: 'POST /packages/import',
      params: { files: { type: 'object' } },
      openapi: {
        tags: [TAG],
        summary: 'Import a package version (platform admin)',
        description:
          'Body: { files: { "package.yaml": "...", "casetypes/x.yaml": "...", ... } }. Only contract files are accepted (package.yaml, handover.yaml, README.md, casetypes/, rules/, triggers/, tests/ YAML). The whole package passes the contract check or nothing is stored; `extends` must name a base package of the same family already in the catalog. A stored version is immutable.',
        responses: responses('Imported (or unchanged when the same content was imported before).', {
          409: { description: 'The version exists with other content, or the model id is taken.' },
          422: { description: 'The package violates the contract; `data.errors` lists why.' },
        }),
      },
      async handler(ctx) {
        const p = caller(ctx, ['ROLE_ADMIN']);
        const result = this.catalog.add(ctx.params.files, { source: 'import' });
        if (!result.ok) {
          const conflict = result.errors.some((e) =>
            /exists with other content|belongs to package/.test(e)
          );
          fail('Package rejected.', conflict ? 409 : 422, 'PACKAGE_REJECTED', {
            errors: result.errors,
          });
        }
        const { pkg } = result;
        const { id, version } = pkg.manifest;
        if (!result.unchanged) {
          try {
            await this.db.put({
              _id: key.pkg(id, version),
              type: 'package',
              packageId: id,
              version,
              kind: pkg.kind,
              contentHash: pkg.contentHash,
              files: ctx.params.files,
              importedAt: new Date().toISOString(),
              importedBy: p.actorId,
            });
          } catch (error) {
            if (error.status !== 409) throw error; // already stored by an earlier identical import
          }
        }
        return {
          id,
          version,
          kind: pkg.kind,
          contentHash: pkg.contentHash,
          base: pkg.base,
          unchanged: Boolean(result.unchanged),
        };
      },
    },

    assignmentRead: {
      rest: 'GET /packages/assignment',
      openapi: {
        tags: [TAG],
        summary: 'Packages assigned to the caller’s tenant',
        description:
          '`assigned: null` means the tenant has no assignment yet and may use every package whose setup it has completed.',
        responses: responses('The assignment.'),
      },
      async handler(ctx) {
        const p = caller(ctx, ADMIN_ROLES);
        return { tenantId: p.tenantId, assigned: await this.assignedPackages(p.tenantId) };
      },
    },

    assignmentPut: {
      rest: 'PUT /packages/assignments/:tenantId',
      params: {
        tenantId: { type: 'string', min: 1, max: 128 },
        packages: { type: 'array', items: 'string', max: MAX_ASSIGNED },
      },
      openapi: {
        tags: [TAG],
        summary: 'Set the packages of a tenant (platform admin)',
        description: 'Replaces the list. Every id must be a task package of the catalog.',
        parameters: [{ name: 'tenantId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: responses('The stored assignment.', {
          422: { description: 'Unknown package or a base package.' },
        }),
      },
      async handler(ctx) {
        const p = caller(ctx, ['ROLE_ADMIN']);
        const packages = [...new Set(ctx.params.packages)];
        const invalid = packages.filter((id) => this.catalog.get(id)?.kind !== 'task');
        if (invalid.length)
          fail(`Not a task package: ${invalid.join(', ')}`, 422, 'PACKAGE_ASSIGNMENT_INVALID');
        const _id = key.assignment(ctx.params.tenantId);
        const existing = await this.db.get(_id).catch(() => null);
        await this.db.put({
          _id,
          ...(existing ? { _rev: existing._rev } : {}),
          type: 'assignment',
          tenantId: ctx.params.tenantId,
          packages,
          updatedAt: new Date().toISOString(),
          updatedBy: p.actorId,
        });
        return { tenantId: ctx.params.tenantId, assigned: packages };
      },
    },

    assignmentDelete: {
      rest: 'DELETE /packages/assignments/:tenantId',
      params: { tenantId: { type: 'string', min: 1, max: 128 } },
      openapi: {
        tags: [TAG],
        summary: 'Remove the assignment of a tenant (platform admin)',
        parameters: [{ name: 'tenantId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: responses('Removed; the tenant is unassigned again.'),
      },
      async handler(ctx) {
        caller(ctx, ['ROLE_ADMIN']);
        const doc = await this.db.get(key.assignment(ctx.params.tenantId)).catch(() => null);
        if (doc) await this.db.remove(doc);
        return { tenantId: ctx.params.tenantId, assigned: null };
      },
    },

    models: {
      visibility: 'public',
      handler() {
        return this.catalog
          .list()
          .filter((entry) => entry.kind === 'task' && entry.modelId)
          .map((entry) => ({ id: entry.id, version: entry.version, modelId: entry.modelId }));
      },
    },

    assignment: {
      visibility: 'public',
      params: { tenantId: { type: 'string', min: 1 } },
      async handler(ctx) {
        const packages = await this.assignedPackages(ctx.params.tenantId);
        return packages ? { tenantId: ctx.params.tenantId, packages } : null;
      },
    },

    registryEntries: {
      visibility: 'public',
      handler() {
        return this.catalog.entries();
      },
    },

    registryFiles: {
      visibility: 'public',
      params: { id: { type: 'string' }, version: { type: 'string' } },
      handler(ctx) {
        const { id, version } = ctx.params;
        if (!ID_PATTERN.test(id) || !VERSION_PATTERN.test(version)) return null;
        const pkg = this.catalog.get(id, version);
        if (!pkg) return null;
        return {
          id,
          version,
          contentHash: pkg.contentHash,
          files: this.catalog.files(id, version),
        };
      },
    },
  },

  methods: {
    async assignedPackages(tenantId) {
      const doc = await this.db.get(key.assignment(tenantId)).catch(() => null);
      return doc ? doc.packages : null;
    },
  },
};
