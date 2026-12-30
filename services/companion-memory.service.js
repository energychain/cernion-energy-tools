'use strict';

/**
 * Companion Memory Service: the application memory of the CET Companion.
 *
 * After each settled screen change a person's companion sends a screenshot of the connected
 * application together with what was done before it (clicks, typed text, keys). Stored per tenant
 * and connection: metadata in PouchDB (data/companion-memory, doc prefix "cob:"), the image as a
 * file below COMPANION_MEMORY_FILES_PATH. A background pass later builds a catalog of the
 * application's screens from it. Deletable per connection; removed after
 * COMPANION_MEMORY_RETENTION_DAYS (default 30). Off with COMPANION_MEMORY=false.
 *
 * Actions:
 *   record   POST   /api/companion-memory/observations
 *   list     GET    /api/companion-memory/observations?connectionKey=…
 *   image    GET    /api/companion-memory/observations/:id/image (only the person who recorded it)
 *   forget   DELETE /api/companion-memory/observations?connectionKey=…
 *   sweep    (internal) removes observations past the retention period
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { MoleculerClientError } = require('moleculer').Errors;
const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { getTenantId } = require('../src/tenant-context');
const memory = require('../src/companion/memory');

const OPENAPI_TAG = 'Companion';
const CONNECTION_KEY = { type: 'string', min: 1, max: 300, trim: true };
const SWEEP_MS = 6 * 60 * 60 * 1000;
const FIND_LIMIT = 10000;

function companionEnabled() {
  return String(process.env.COMPANION_ENABLED || '').toLowerCase() === 'true';
}

// The caller: tenant and person. Every action is limited to the caller's tenant.
function caller(ctx) {
  if (!companionEnabled() || !memory.enabled()) {
    throw new MoleculerClientError('Companion memory is not enabled.', 404, 'MEMORY_DISABLED');
  }
  if (!ctx.meta?.authUser && !ctx.meta?.apiToken) {
    throw new MoleculerClientError('Authentication required.', 401, 'AUTH_REQUIRED');
  }
  const tenantId = getTenantId(ctx);
  if (!tenantId) throw new MoleculerClientError('Tenant required.', 403, 'TENANT_REQUIRED');
  return {
    tenantId,
    actorId: ctx.meta?.authUser?.userId || ctx.meta?.apiToken?.userId || null,
  };
}

const CONNECTION_QUERY = {
  name: 'connectionKey',
  in: 'query',
  required: true,
  schema: { type: 'string', example: 'rds.example.test / ||Abrechnung' },
};

module.exports = {
  name: 'companion-memory',

  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'COMPANION_MEMORY_DB_PATH',
      defaultDbPath: './data/companion-memory',
      indexes: [['tenantId', 'connectionKey', 'createdAt'], ['createdAt']],
    }),
  ],

  settings: {
    filesPath: process.env.COMPANION_MEMORY_FILES_PATH || './data/companion-memory-files',
  },

  actions: {
    record: {
      rest: 'POST /observations',
      params: {
        connectionKey: CONNECTION_KEY,
        image: { type: 'string', min: 1, max: memory.MAX_IMAGE_BASE64 },
        mimeType: { type: 'enum', values: Object.keys(memory.MIME_EXT) },
        screen: {
          type: 'object',
          props: {
            width: { type: 'number', integer: true, positive: true, max: 10000 },
            height: { type: 'number', integer: true, positive: true, max: 10000 },
          },
        },
        actions: {
          type: 'array',
          optional: true,
          max: memory.MAX_ACTIONS,
          items: {
            type: 'object',
            props: {
              type: { type: 'enum', values: memory.ACTION_TYPES },
              point: {
                type: 'object',
                optional: true,
                props: { x: { type: 'number', min: 0 }, y: { type: 'number', min: 0 } },
              },
              button: { type: 'enum', values: ['left', 'right'], optional: true },
              text: { type: 'string', optional: true, max: 200 },
              key: { type: 'string', optional: true, max: 40 },
              direction: { type: 'enum', values: ['up', 'down'], optional: true },
            },
          },
        },
        caseId: { type: 'string', optional: true, max: 120 },
        sessionId: { type: 'string', optional: true, max: 64 },
      },
      openapi: {
        summary: 'Record what the companion saw on a connection (application memory)',
        description:
          "After each settled screen change the companion sends a screenshot of the connected application and what was done before it (clicks with their point, typed text, keys, scrolls). Stored per tenant and connection for the background pass that learns the application's screens, fields and navigation; deletable per connection (DELETE) and removed after the retention period. Images up to about 760 KB base64.",
        tags: [OPENAPI_TAG],
      },
      async handler(ctx) {
        const { tenantId, actorId } = caller(ctx);
        const { connectionKey, image, mimeType, screen } = ctx.params;
        const id = crypto.randomUUID();
        const bytes = Buffer.from(image, 'base64');
        const dir = memory.connectionDir(this.settings.filesPath, tenantId, connectionKey);
        await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
        const file = `${id}.${memory.MIME_EXT[mimeType]}`;
        await fs.promises.writeFile(path.join(dir, file), bytes, { mode: 0o600 });
        const doc = {
          _id: memory.observationId(id),
          type: 'companion_observation',
          tenantId,
          actorId,
          connectionKey,
          file,
          mimeType,
          size: bytes.length,
          screen,
          actions: memory.cleanActions(ctx.params.actions),
          ...(ctx.params.caseId ? { caseId: ctx.params.caseId } : {}),
          ...(ctx.params.sessionId ? { sessionId: ctx.params.sessionId } : {}),
          createdAt: new Date().toISOString(),
          analysedAt: null,
        };
        await this.db.put(doc);
        return { recorded: true, id };
      },
    },

    list: {
      rest: 'GET /observations',
      params: { connectionKey: CONNECTION_KEY },
      openapi: {
        summary: 'What the application memory holds for one connection',
        description:
          'Count, oldest and newest time and the latest observations (without images) of the caller’s tenant on this connection.',
        tags: [OPENAPI_TAG],
        parameters: [CONNECTION_QUERY],
      },
      async handler(ctx) {
        const { tenantId } = caller(ctx);
        const docs = await this.observations(tenantId, ctx.params.connectionKey);
        return {
          count: docs.length,
          oldest: docs[0]?.createdAt || null,
          newest: docs.at(-1)?.createdAt || null,
          retentionDays: memory.retentionDays(),
          recent: docs.slice(-memory.MAX_LISTED).reverse().map(memory.publicObservation),
        };
      },
    },

    // One screenshot again, e.g. for the retrospective after exploring: only for the person
    // whose companion recorded it.
    image: {
      rest: 'GET /observations/:id/image',
      params: { id: { type: 'uuid' } },
      openapi: {
        summary: 'One recorded screenshot (only for the person who recorded it)',
        description:
          'The image (base64) of one observation with its screen size and time. Only the person whose companion recorded it gets it; for anyone else it does not exist.',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
      },
      async handler(ctx) {
        const { tenantId, actorId } = caller(ctx);
        const doc = await this.ownObservation(ctx.params.id, tenantId, actorId);
        const dir = memory.connectionDir(this.settings.filesPath, doc.tenantId, doc.connectionKey);
        let bytes;
        try {
          bytes = await fs.promises.readFile(path.join(dir, doc.file));
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
          throw new MoleculerClientError('Not found.', 404, 'NOT_FOUND');
        }
        return {
          id: ctx.params.id,
          mimeType: doc.mimeType,
          screen: doc.screen,
          createdAt: doc.createdAt,
          image: bytes.toString('base64'),
        };
      },
    },

    forget: {
      rest: 'DELETE /observations',
      params: { connectionKey: CONNECTION_KEY },
      openapi: {
        summary: 'Delete the application memory of one connection',
        description:
          'Removes every observation (metadata and image) of the caller’s tenant on this connection.',
        tags: [OPENAPI_TAG],
        parameters: [CONNECTION_QUERY],
      },
      async handler(ctx) {
        const { tenantId } = caller(ctx);
        const docs = await this.observations(tenantId, ctx.params.connectionKey);
        for (const doc of docs) await this.removeObservation(doc);
        return { deleted: docs.length };
      },
    },

    sweep: {
      visibility: 'protected',
      async handler() {
        return { removed: await this.sweepExpired() };
      },
    },
  },

  methods: {
    // The observations of one tenant's connection, oldest first.
    async observations(tenantId, connectionKey) {
      const { docs } = await this.db.find({
        selector: { tenantId, connectionKey, type: 'companion_observation' },
        limit: FIND_LIMIT,
      });
      return docs.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    },

    // An observation of this tenant recorded by this person, or a 404 (no hint that it exists).
    async ownObservation(id, tenantId, actorId) {
      let doc = null;
      try {
        doc = await this.db.get(memory.observationId(id));
      } catch (err) {
        if (err.status !== 404) throw err;
      }
      if (!doc || doc.tenantId !== tenantId || !actorId || doc.actorId !== actorId) {
        throw new MoleculerClientError('Not found.', 404, 'NOT_FOUND');
      }
      return doc;
    },

    async removeObservation(doc) {
      const dir = memory.connectionDir(this.settings.filesPath, doc.tenantId, doc.connectionKey);
      await fs.promises.rm(path.join(dir, doc.file), { force: true });
      await this.db.remove(doc);
    },

    async sweepExpired(now = Date.now()) {
      const { docs } = await this.db.find({
        selector: { type: 'companion_observation' },
        limit: FIND_LIMIT,
      });
      let removed = 0;
      for (const doc of docs.filter((item) => memory.expired(item, now))) {
        await this.removeObservation(doc);
        removed += 1;
      }
      return removed;
    },
  },

  started() {
    this.sweepTimer = setInterval(() => {
      this.sweepExpired().catch((err) =>
        this.logger.warn(`Companion memory sweep failed: ${err.message}`)
      );
    }, SWEEP_MS);
    this.sweepTimer.unref?.();
  },

  stopped() {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
  },
};
