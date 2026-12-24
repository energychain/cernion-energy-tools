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
 *   setupGet/Put           GET|PUT /packages/setup/:packageId       (tenant admin, own tenant)
 *   meGet/meReset          GET|DELETE /packages/me/:packageId       (the caller's own expertise)
 *   models, assignment     (internal) model ids of task packages, a tenant's assignment
 *   setupEnabled, chat     (internal) whether a tenant enabled a package; one conversation turn
 *   registryEntries, registryFiles (internal) for the registry role (skill-registry service)
 *
 * Conversations: a task package with a conversation (conversation.yaml) answers in the chat under
 * its model id through the generic package turn (src/package-turn/). Cases and expertise are
 * stored per tenant, package, user and conversation; the tenant setup holds no conversation
 * content, and the buyer who configures it sees no employee data.
 */

const { Errors } = require('moleculer');
const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { principal } = require('../src/domain-router-policy');
const { BUILTIN_DIR, createPackageCatalog, packageDirs } = require('../src/case-packages/catalog');
const { sanitizeSetup, SetupError } = require('../src/case-packages/setup');
const { createPackageRuntime } = require('../src/case-packages/runtime');
const { initialExpertise } = require('../src/case-engines/expertise');
const { runPackageTurn } = require('../src/package-turn/turn');

const TAG = 'Packages';
const ADMIN_ROLES = ['ROLE_TENANT_ADMIN', 'ROLE_ADMIN'];
const ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const MAX_ASSIGNED = 50;

// Key segment for an identifier: an encoding that cannot collide and keeps ':' out of the key.
const part = (value) => Buffer.from(String(value), 'utf8').toString('base64url');

const key = {
  pkg: (id, version) => `package:${id}:${version}`,
  assignment: (tenantId) => `assignment:${tenantId}`,
  setup: (tenantId, packageId) => `setup:${tenantId}:${packageId}`,
  case: (tenantId, packageId, actorId, conversationId) =>
    `case:${tenantId}:${packageId}:${part(actorId)}:${part(conversationId || 'default')}`,
  expertise: (tenantId, packageId, actorId) =>
    `expertise:${tenantId}:${packageId}:${part(actorId)}`,
};

function setupView(doc) {
  if (!doc) return { enabled: false, configured: false };
  const { _id, _rev, type: _type, tenantId: _tenantId, packageId: _packageId, ...setup } = doc;
  return { ...setup, configured: true };
}

const PACKAGE_PARAM = { packageId: { type: 'string', pattern: ID_PATTERN } };
const PACKAGE_PATH = [
  { name: 'packageId', in: 'path', required: true, schema: { type: 'string' } },
];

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
  if (!p?.roles.some((role) => roles.includes(role)))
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

    setupGet: {
      rest: 'GET /packages/setup/:packageId',
      params: PACKAGE_PARAM,
      openapi: {
        tags: [TAG],
        summary: 'Setup of a package for the caller’s tenant',
        description:
          'Tenant administration only. enabled, tenantName, knowledgeBaseIds and what the package lets a tenant add: extraChecklist, rules (dated), roles (handover names), params (tenant values). No conversation content.',
        parameters: PACKAGE_PATH,
        responses: responses('The setup (enabled=false when not configured).'),
      },
      async handler(ctx) {
        const p = caller(ctx, ADMIN_ROLES);
        this.chatPackage(ctx.params.packageId, { requireChat: false });
        return setupView(await this.getDoc(key.setup(p.tenantId, ctx.params.packageId)));
      },
    },

    setupPut: {
      rest: 'PUT /packages/setup/:packageId',
      params: { ...PACKAGE_PARAM, $$strict: false },
      openapi: {
        tags: [TAG],
        summary: 'Replace the setup of a package for the caller’s tenant',
        parameters: PACKAGE_PATH,
        responses: responses('The stored setup.', {
          422: { description: 'The setup does not fit the package.' },
        }),
      },
      async handler(ctx) {
        const p = caller(ctx, ADMIN_ROLES);
        const { packageId, ...input } = ctx.params;
        const pkg = this.chatPackage(packageId, { requireChat: false });
        let setup;
        try {
          setup = sanitizeSetup(input, pkg);
        } catch (error) {
          if (error instanceof SetupError) fail(error.message, 422, 'PACKAGE_SETUP_INVALID');
          throw error;
        }
        const id = key.setup(p.tenantId, packageId);
        await this.putDoc(id, {
          type: 'setup',
          tenantId: p.tenantId,
          packageId,
          ...setup,
          updatedAt: new Date().toISOString(),
          updatedBy: p.actorId,
        });
        return setupView(await this.getDoc(id));
      },
    },

    meGet: {
      rest: 'GET /packages/me/:packageId',
      params: PACKAGE_PARAM,
      openapi: {
        tags: [TAG],
        summary: 'The caller’s own expertise profile for a package',
        description:
          'Level (junior, fortgeschritten, experte), answer preference and turn count. Only the user sees it; no case content.',
        parameters: PACKAGE_PATH,
        responses: responses('The expertise profile.'),
      },
      async handler(ctx) {
        const p = await this.turnPrincipal(ctx);
        const doc = await this.getDoc(key.expertise(p.tenantId, ctx.params.packageId, p.actorId));
        const { level, preference, turns, updatedAt } = { ...initialExpertise(), ...doc };
        return { level, preference, turns, updatedAt };
      },
    },

    meReset: {
      rest: 'DELETE /packages/me/:packageId',
      params: PACKAGE_PARAM,
      openapi: {
        tags: [TAG],
        summary: 'Reset the caller’s own expertise profile for a package',
        parameters: PACKAGE_PATH,
        responses: responses('Reset.'),
      },
      async handler(ctx) {
        const p = await this.turnPrincipal(ctx);
        const doc = await this.getDoc(key.expertise(p.tenantId, ctx.params.packageId, p.actorId));
        if (doc) await this.db.remove(doc);
        return initialExpertise();
      },
    },

    setupEnabled: {
      visibility: 'public',
      params: { tenantId: { type: 'string', min: 1 }, ...PACKAGE_PARAM },
      async handler(ctx) {
        const doc = await this.getDoc(key.setup(ctx.params.tenantId, ctx.params.packageId));
        return { enabled: doc?.enabled === true };
      },
    },

    // The triggers (typical inputs) of the chat packages the tenant may use: assigned (or no
    // assignment) and enabled in the setup. Feeds the graded offer "continue as a case" in the
    // main chat; carries descriptions for a language-model signal, never keywords.
    triggers: {
      visibility: 'public',
      params: { tenantId: { type: 'string', min: 1 } },
      async handler(ctx) {
        const { tenantId } = ctx.params;
        const assigned = await this.assignedPackages(tenantId);
        const offered = [];
        for (const entry of this.catalog.list()) {
          if (entry.kind !== 'task' || !entry.chat) continue;
          if (assigned && !assigned.includes(entry.id)) continue;
          const setup = await this.getDoc(key.setup(tenantId, entry.id));
          if (setup?.enabled !== true) continue;
          const pkg = this.catalog.get(entry.id);
          for (const trigger of pkg.triggers)
            offered.push({
              packageId: entry.id,
              modelId: entry.modelId,
              packageTitle: pkg.manifest.title,
              id: trigger.id,
              label: trigger.label,
              casetype: trigger.casetype,
              casetypeLabel: pkg.casetypes[trigger.casetype]?.label || trigger.casetype,
              inputKind: trigger.inputKind,
              description: trigger.description,
              examples: trigger.examples || [],
            });
        }
        return offered;
      },
    },

    chat: {
      visibility: 'public',
      params: {
        ...PACKAGE_PARAM,
        message: { type: 'string', min: 1 },
        recentMessages: { type: 'array', optional: true },
        conversationId: { type: 'string', optional: true },
        openWebuiUserId: { type: 'string', optional: true },
        openWebuiUserEmail: { type: 'string', optional: true },
        openWebuiOrgId: { type: 'string', optional: true },
        client: { type: 'string', optional: true },
      },
      async handler(ctx) {
        return this.packageTurn(ctx, await this.turnPrincipal(ctx), ctx.params);
      },
    },

    // The same turn for a principal the main chat has already resolved: starts a package case
    // after the explicit confirmation of a trigger offer (src/workbench-package-suggestion.js).
    // Local services only; not reachable through REST or other nodes.
    chatFor: {
      visibility: 'protected',
      params: {
        ...PACKAGE_PARAM,
        tenantId: { type: 'string', min: 1 },
        actorId: { type: 'string', min: 1 },
        message: { type: 'string', min: 1 },
        conversationId: { type: 'string', optional: true },
      },
      async handler(ctx) {
        const { tenantId, actorId } = ctx.params;
        return this.packageTurn(ctx, { tenantId, actorId }, ctx.params);
      },
    },

    models: {
      visibility: 'public',
      handler() {
        return this.catalog
          .list()
          .filter((entry) => entry.kind === 'task' && entry.modelId)
          .map((entry) => ({
            id: entry.id,
            version: entry.version,
            modelId: entry.modelId,
            chat: entry.chat,
          }));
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
    // A task package of the catalog (newest version); with requireChat it must have a conversation.
    chatPackage(packageId, { requireChat }) {
      const pkg = this.catalog.get(packageId);
      if (pkg?.kind !== 'task') fail('Package not found.', 404, 'PACKAGE_NOT_FOUND');
      if (requireChat && !pkg.conversation)
        fail('This package has no conversation.', 404, 'PACKAGE_NOT_FOUND');
      return pkg;
    },

    runtimeOf(packageId) {
      this.runtimes ??= new Map();
      const pkg = this.catalog.get(packageId);
      const cached = this.runtimes.get(packageId);
      if (cached?.pkg === pkg) return cached;
      const runtime = createPackageRuntime(pkg);
      this.runtimes.set(packageId, runtime);
      return runtime;
    },

    async getDoc(id) {
      try {
        return await this.db.get(id);
      } catch (error) {
        if (error.status === 404) return null;
        throw error;
      }
    },

    async putDoc(id, fields) {
      const existing = await this.getDoc(id);
      const { _id, _rev, ...rest } = fields;
      await this.db.put({ _id: id, ...(existing ? { _rev: existing._rev } : {}), ...rest });
    },

    // The user of the turn: through the gateway the chat user mapping (as in the Workbench),
    // otherwise the authenticated caller.
    // One package turn for a resolved principal: assignment and setup are checked here.
    async packageTurn(ctx, p, params) {
      const { packageId } = params;
      this.chatPackage(packageId, { requireChat: true });
      const assigned = await this.assignedPackages(p.tenantId);
      if (assigned && !assigned.includes(packageId))
        fail('This package is not assigned to the tenant.', 403, 'PACKAGE_NOT_ASSIGNED');
      const setup = setupView(await this.getDoc(key.setup(p.tenantId, packageId)));
      if (setup.enabled !== true)
        fail('This package is not enabled for the tenant.', 403, 'PACKAGE_NOT_ENABLED');
      const caseId = key.case(p.tenantId, packageId, p.actorId, params.conversationId);
      const expertiseId = key.expertise(p.tenantId, packageId, p.actorId);
      const result = await runPackageTurn(
        { message: params.message, recentMessages: params.recentMessages },
        {
          runtime: this.runtimeOf(packageId),
          llm: require('../src/llm-client'),
          llmOptions: { tenantId: p.tenantId, broker: this.broker },
          setup,
          logger: this.logger,
          searchKnowledge: setup.knowledgeBaseIds?.length
            ? (question) => this.searchKnowledge(ctx, setup.knowledgeBaseIds, question)
            : null,
          store: {
            loadCase: () => this.getDoc(caseId),
            saveCase: (state) => this.putDoc(caseId, { type: 'case', ...state }),
            loadExpertise: () => this.getDoc(expertiseId),
            saveExpertise: (state) => this.putDoc(expertiseId, { type: 'expertise', ...state }),
          },
        }
      );
      return { ...result, tenantId: p.tenantId };
    },

    async turnPrincipal(ctx) {
      if (ctx.meta?.apiToken?.type === 'gateway') {
        const workbench = this.broker.getLocalService?.('workbench');
        if (!workbench?.resolveTurnPrincipal)
          fail('User mapping not available.', 403, 'PACKAGES_FORBIDDEN');
        const { p } = await workbench.resolveTurnPrincipal(ctx, {
          channel: ctx.params.client || ctx.meta.apiToken.client,
          openWebuiOrgId: ctx.params.openWebuiOrgId,
          openWebuiUserId: ctx.params.openWebuiUserId,
          openWebuiUserEmail: ctx.params.openWebuiUserEmail,
        });
        return p;
      }
      try {
        return principal(ctx);
      } catch {
        return fail('Authenticated user required.', 403, 'PACKAGES_FORBIDDEN');
      }
    },

    // Read-only search in the tenant's knowledge bases; the gateway checks access again.
    async searchKnowledge(ctx, knowledgeBaseIds, question) {
      const shadow = Object.create(ctx);
      shadow.meta = { ...ctx.meta };
      const result = await shadow.call(
        'knowledge-gateway.searchReadOnly',
        { question, knowledgeBaseIds, topK: 4, wholeSections: true },
        { timeout: 8000 }
      );
      return (result?.results || []).map((r) => ({
        title: r.documentTitle || r.title || r.document?.title,
        content: r.content || r.text,
        citation: r.citationId || r.citation,
      }));
    },

    async assignedPackages(tenantId) {
      const doc = await this.db.get(key.assignment(tenantId)).catch(() => null);
      return doc ? doc.packages : null;
    },
  },
};
