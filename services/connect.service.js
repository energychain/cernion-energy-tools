'use strict';

/**
 * Cernion Connect Service (CC-03)
 *
 * Personal AI-platform connections (ChatGPT, Claude) for Stadtwerke that
 * bought Cernion Connect in the Tenant Console. Holds ProviderConnections
 * with their own grant tokens, the OAuth clients registered by the platforms
 * and the usage journal, and serves the HTTP handlers mounted by the API
 * gateway (OAuth under /connect, MCP under /api/connect/mcp).
 *
 * Off unless CONNECT_ENABLED=true. Needs CONNECT_CONSOLE_URL (and
 * CONNECT_CONSOLE_TOKEN when the console requires operator auth); without a
 * reachable console every call fails closed.
 *
 * Persistence: PouchDB at data/connect/ (doc prefixes ccon:, ccli:, cuse:).
 *
 * Actions:
 *   listConnections   GET  /api/connect/connections?tenantId=…   (full-access only)
 *   usageSummary      GET  /api/connect/usage?tenantId=…&period=YYYY-MM (full-access only)
 *   revokeConnection  POST /api/connect/connections/:id/revoke   (full-access only)
 */

const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { createConnectCore } = require('../src/connect/core');
const { createConsoleClient } = require('../src/connect/console-client');
const { createConnectOAuthHandlers } = require('../src/connect/oauth');
const { createConnectMcpHandlers } = require('../src/connect/mcp');
const { buildConnectTools } = require('../src/connect/tools');

const OPENAPI_TAG = 'Cernion Connect';

function unavailableConsole() {
  const fail = async () => {
    throw Object.assign(new Error('console_unavailable'), {
      code: 'console_unavailable',
      status: 503,
    });
  };
  return { getSnapshot: fail, redeemCode: fail };
}

function pouchDocStore(db) {
  return {
    async get(id) {
      try {
        return await db.get(id);
      } catch (err) {
        if (err.status === 404) return null;
        throw err;
      }
    },
    async put(doc) {
      if (!doc._rev) {
        const existing = await this.get(doc._id);
        if (existing) doc = { ...doc, _rev: existing._rev };
      }
      await db.put(doc);
    },
    async find(predicate) {
      const result = await db.allDocs({ include_docs: true });
      return result.rows.map((row) => row.doc).filter((doc) => doc && predicate(doc));
    },
  };
}

function requireFullAccess(ctx) {
  const scope = ctx.meta?.apiToken?.scope;
  const roles = ctx.meta?.authUser?.roles || [];
  if (scope !== 'full-access' && !roles.includes('ROLE_ADMIN')) {
    const { MoleculerClientError } = require('moleculer').Errors;
    throw new MoleculerClientError(
      'Cernion Connect administration requires full access',
      403,
      'FORBIDDEN'
    );
  }
}

module.exports = {
  name: 'connect',

  // REST paths of the actions are complete (/connect/...); without this the gateway would prefix
  // the service name a second time (/api/connect/connect/...).
  settings: { rest: '/' },

  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'CONNECT_DB_PATH',
      defaultDbPath: './data/connect',
      indexes: [['type'], ['tenantId']],
    }),
  ],

  created() {
    this.enabled = String(process.env.CONNECT_ENABLED || '').toLowerCase() === 'true';
    const consoleUrl = process.env.CONNECT_CONSOLE_URL;
    const consoleClient = consoleUrl
      ? createConsoleClient({ baseUrl: consoleUrl, token: process.env.CONNECT_CONSOLE_TOKEN })
      : unavailableConsole();
    this.core = createConnectCore({
      docs: pouchDocStore(this.db),
      consoleClient,
      allowOtherClients: process.env.CONNECT_ALLOW_OTHER_CLIENTS === 'true',
    });
    this.http = {
      oauth: createConnectOAuthHandlers({ core: this.core }),
      mcp: createConnectMcpHandlers({
        core: this.core,
        tools: buildConnectTools(this.core, {
          callAction: (action, params, opts) => this.broker.call(action, params, opts),
        }),
      }),
    };
  },

  actions: {
    listConnections: {
      rest: 'GET /connect/connections',
      params: { tenantId: { type: 'string', trim: true, min: 1 } },
      openapi: {
        tags: [OPENAPI_TAG],
        summary: 'List AI-platform connections of one tenant',
        description:
          'Cernion Connect (CC-03). Lists ChatGPT/Claude connections without tokens. Requires a full-access token.',
        parameters: [
          {
            name: 'tenantId',
            in: 'query',
            required: true,
            schema: { type: 'string', example: 'tenant-demo' },
            description: 'Tenant whose connections are listed.',
          },
        ],
        responses: {
          200: { description: 'Connections of the tenant.' },
          403: { description: 'Not full access.' },
        },
      },
      async handler(ctx) {
        requireFullAccess(ctx);
        return { success: true, data: await this.core.listConnections(ctx.params.tenantId) };
      },
    },

    usageSummary: {
      rest: 'GET /connect/usage',
      params: {
        tenantId: { type: 'string', trim: true, min: 1 },
        period: { type: 'string', pattern: /^(\d{4}-(0[1-9]|1[0-2])|term)$/ },
      },
      openapi: {
        tags: [OPENAPI_TAG],
        summary: 'Counted Connect calls of one tenant and period (billing basis)',
        description:
          'Cernion Connect (CC-04). Counted specialist calls per order, tool and platform, released calls by reason and open reservations; metadata only, no questions or answers. `final` is true once the month has ended without open reservations; the digest identifies the counted basis for an idempotent billing export. Requires a full-access token.',
        parameters: [
          {
            name: 'tenantId',
            in: 'query',
            required: true,
            schema: { type: 'string', example: 'tenant-demo' },
            description: 'Tenant whose usage is summarised.',
          },
          {
            name: 'period',
            in: 'query',
            required: true,
            schema: { type: 'string', example: '2027-01' },
            description: 'Billing month (YYYY-MM, Europe/Berlin) or "term" for term quotas.',
          },
        ],
        responses: {
          200: { description: 'Usage summary of the period.' },
          403: { description: 'Not full access.' },
        },
      },
      async handler(ctx) {
        requireFullAccess(ctx);
        const { tenantId, period } = ctx.params;
        return { success: true, data: await this.core.journal.summary(tenantId, period) };
      },
    },

    revokeConnection: {
      rest: 'POST /connect/connections/:id/revoke',
      params: { id: { type: 'string', trim: true, min: 1 } },
      openapi: {
        tags: [OPENAPI_TAG],
        summary: 'Revoke one AI-platform connection',
        description:
          'Cernion Connect (CC-03). Revokes a single ChatGPT or Claude connection; other platforms of the same person stay connected. Requires a full-access token.',
        responses: {
          200: { description: 'Connection revoked.' },
          403: { description: 'Not full access.' },
          404: { description: 'Unknown connection.' },
        },
      },
      async handler(ctx) {
        requireFullAccess(ctx);
        try {
          return { success: true, data: await this.core.revokeConnection(ctx.params.id) };
        } catch (err) {
          if (err.code === 'connection_not_found') {
            const { MoleculerClientError } = require('moleculer').Errors;
            throw new MoleculerClientError('Unknown connection', 404, 'NOT_FOUND');
          }
          throw err;
        }
      },
    },
  },

  methods: {
    /** HTTP handlers for the API gateway, or null while Connect is disabled. */
    httpHandlers() {
      return this.enabled ? this.http : null;
    },
  },
};
