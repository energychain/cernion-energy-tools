'use strict';

const crypto = require('crypto');
const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { MoleculerClientError } = require('moleculer').Errors;
const { getTenantId } = require('../src/tenant-context');
const {
  hasFullAccessPrincipal,
  callerHasAnyRole,
  extractCallerRoles,
} = require('../src/auth-role-helpers');
const {
  evaluateWorkflowCompletionPlausibility,
} = require('../src/workflow-completion-plausibility');

const OPENAPI_TAG = 'HITL';
const DOC_PREFIX = 'hi:';
const DEFAULT_DUE_DAYS = 7;
const DEFAULT_SUMMARY_WINDOW_DAYS = 30;
const DEFAULT_HEATMAP_WINDOW_DAYS = 14;
const MAX_BULK_IDS = 100;

function nowIso() {
  return new Date().toISOString();
}

function normalizeStatus(status) {
  const value = String(status || '')
    .trim()
    .toLowerCase();
  if (!value) return 'pending';
  return value;
}

function normalizeValue(value) {
  return String(value || '')
    .trim()
    .toLowerCase();
}

function trimString(value) {
  return String(value || '').trim();
}

function uniqueStrings(values = []) {
  return Array.from(new Set(values.map((value) => trimString(value)).filter(Boolean)));
}

function sanitizeNotificationError(error) {
  const raw = String(error?.message || 'notification_dispatch_failed');
  return raw.replace(/\s+/g, ' ').trim().slice(0, 240);
}

function toBucketKey(date) {
  return new Date(date).toISOString().slice(0, 10);
}

module.exports = {
  name: 'hitl',

  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'HITL_DB_PATH',
      defaultDbPath: './data/hitl',
      indexes: [['tenantId'], ['status'], ['kind']],
    }),
  ],

  settings: {
    expiryCheckIntervalMs: Number(process.env.HITL_EXPIRY_CHECK_INTERVAL_MS || 60_000),
  },

  created() {
    this.expiryTimer = null;
  },

  async started() {
    this.expiryTimer = setInterval(() => {
      this.expireDueItems().catch((err) =>
        this.logger.warn(`[hitl] expireDueItems failed: ${err.message}`)
      );
    }, this.settings.expiryCheckIntervalMs);
  },

  async stopped() {
    if (this.expiryTimer) {
      clearInterval(this.expiryTimer);
      this.expiryTimer = null;
    }
  },

  actions: {
    create: {
      rest: 'POST /items',
      params: {
        kind: { type: 'string', min: 2 },
        payload: { type: 'object', optional: true, default: {} },
        responsibleRole: { type: 'string', optional: true },
        requiredResolverRoles: { type: 'array', optional: true, default: [], items: 'string' },
        // Role a governance item escalates to when its due date passes (RFP FR-GAT-002).
        escalationRole: { type: 'string', optional: true },
        // Levels the tenant allows before the item expires (from its organisation model).
        maxEscalations: { type: 'number', integer: true, min: 0, max: 10, optional: true },
        personaId: { type: 'string', optional: true },
        originService: { type: 'string', optional: true },
        originAction: { type: 'string', optional: true },
        severity: { type: 'string', optional: true, default: 'warning' },
        requiredScope: { type: 'string', optional: true, default: 'full-access' },
        dueAt: { type: 'string', optional: true },
        routingContext: { type: 'object', optional: true, default: {} },
        // A governance decision (gate, approval of a learned check): only the named role
        // decides, never an admin bypass, and every decision needs a reason (RFP FR-ORG-004,
        // FR-GAT-003, FR-GAT-004).
        governance: { type: 'boolean', optional: true, default: false },
      },
      openapi: {
        summary: 'Create HITL item',
        tags: [OPENAPI_TAG],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['kind'],
                properties: {
                  kind: { type: 'string', example: 'cya-consensus-failed' },
                  payload: { type: 'object', example: { sessionId: 'S-123' } },
                  responsibleRole: { type: 'string', example: 'ROLE_NETZPLANUNG' },
                  requiredResolverRoles: {
                    type: 'array',
                    items: { type: 'string' },
                    example: ['ROLE_KAUFMAENNISCHE_LEITUNG', 'ROLE_NETZPLANUNG'],
                  },
                  personaId: { type: 'string', example: 'tenant-a/thorsten-human' },
                  originService: { type: 'string', example: 'cya' },
                  originAction: { type: 'string', example: 'refine' },
                  severity: { type: 'string', example: 'warning' },
                  requiredScope: { type: 'string', example: 'full-access' },
                  dueAt: {
                    type: 'string',
                    format: 'date-time',
                    example: '2026-05-12T12:00:00.000Z',
                  },
                },
              },
              examples: {
                default: {
                  value: {
                    kind: 'cya-consensus-failed',
                    payload: { sessionId: 'S-123' },
                    responsibleRole: 'ROLE_NETZPLANUNG',
                    requiredResolverRoles: ['ROLE_KAUFMAENNISCHE_LEITUNG', 'ROLE_NETZPLANUNG'],
                    personaId: 'tenant-a/thorsten-human',
                    originService: 'cya',
                    originAction: 'refine',
                    severity: 'warning',
                    requiredScope: 'full-access',
                  },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const tenantId = getTenantId(ctx);
        const id = crypto.randomUUID();
        const createdAt = nowIso();
        const dueAt =
          ctx.params.dueAt ||
          new Date(Date.now() + DEFAULT_DUE_DAYS * 24 * 60 * 60 * 1000).toISOString();

        const personaRouting = await this.resolvePersonaRouting(ctx, tenantId, ctx.params);

        const item = {
          _id: `${DOC_PREFIX}${id}`,
          id,
          type: 'hitl-item',
          tenantId,
          status: 'pending',
          workflowCompletionState: 'pending',
          kind: ctx.params.kind,
          severity: ctx.params.severity,
          requiredScope: ctx.params.requiredScope,
          payload: ctx.params.payload || {},
          responsibleRole:
            personaRouting?.responsibleRole || trimString(ctx.params.responsibleRole) || null,
          requiredResolverRoles:
            personaRouting?.requiredResolverRoles ||
            uniqueStrings(ctx.params.requiredResolverRoles),
          personaId: personaRouting?.personaId || null,
          personaName: personaRouting?.personaName || null,
          personaType: personaRouting?.personaType || null,
          personaResolution: personaRouting || null,
          routingContext: personaRouting?.routingContext || ctx.params.routingContext || null,
          originService: ctx.params.originService || null,
          originAction: ctx.params.originAction || null,
          governance: ctx.params.governance === true,
          escalationRole: trimString(ctx.params.escalationRole) || null,
          maxEscalations: Number.isInteger(ctx.params.maxEscalations)
            ? ctx.params.maxEscalations
            : null,
          dueAt,
          createdAt,
          updatedAt: createdAt,
          resolvedAt: null,
          workflowCompletedAt: null,
          workflowAuditTrail: [],
          agent_interventions: [
            {
              at: createdAt,
              action: 'created',
              actor: 'system',
              comment: 'HITL item created',
            },
          ],
        };

        const putResult = await this.db.put(item);
        item._rev = putResult.rev;

        const notificationSummary = await this.dispatchHitlApprovalNotification(
          ctx,
          tenantId,
          item
        );
        if (notificationSummary) {
          item.notification = notificationSummary;
          item.updatedAt = nowIso();
          const updatedResult = await this.db.put(item);
          item._rev = updatedResult.rev;
        }

        this.broker.emit('hitl.item.created', {
          eventId: crypto.randomUUID(),
          itemId: id,
          tenantId,
          kind: item.kind,
          status: item.status,
          severity: item.severity,
          dueAt: item.dueAt,
          originService: item.originService,
          originAction: item.originAction,
          responsibleRole: item.responsibleRole,
          requiredResolverRoles: item.requiredResolverRoles,
          personaId: item.personaId,
          personaName: item.personaName,
          personaType: item.personaType,
          routingContext: item.routingContext,
          notificationDispatchId: item.notification?.dispatchId || null,
          notificationStatus: item.notification?.status || null,
          timestamp: createdAt,
        });

        return { success: true, item: this.toPublic(item) };
      },
    },

    list: {
      rest: 'GET /items',
      params: {
        status: { type: 'string', optional: true },
        kind: { type: 'string', optional: true },
        originService: { type: 'string', optional: true },
        originAction: { type: 'string', optional: true },
        severity: { type: 'string', optional: true },
        overdueOnly: { type: 'boolean', optional: true, convert: true, default: false },
        limit: { type: 'number', optional: true, convert: true, default: 50, max: 200 },
      },
      openapi: {
        summary: 'List HITL items',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'status', in: 'query', schema: { type: 'string', example: 'pending' } },
          {
            name: 'kind',
            in: 'query',
            schema: { type: 'string', example: 'finance-hypothetical-review' },
          },
          {
            name: 'originService',
            in: 'query',
            schema: { type: 'string', example: 'finance-agent' },
          },
          {
            name: 'originAction',
            in: 'query',
            schema: { type: 'string', example: 'analyze' },
          },
          {
            name: 'severity',
            in: 'query',
            schema: { type: 'string', example: 'warning' },
          },
          {
            name: 'overdueOnly',
            in: 'query',
            schema: { type: 'boolean', default: false },
          },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 50, maximum: 200 } },
        ],
      },
      async handler(ctx) {
        const tenantId = getTenantId(ctx);
        const docs = await this.getTenantItems(tenantId);
        let filtered = this.filterItems(docs, ctx.params);

        filtered.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

        const limit = Math.min(ctx.params.limit || 50, 200);
        const items = filtered.slice(0, limit).map((doc) => this.toPublic(doc));

        return { success: true, count: items.length, items };
      },
    },

    summary: {
      rest: 'GET /summary',
      params: {
        sinceDays: {
          type: 'number',
          optional: true,
          convert: true,
          integer: true,
          default: DEFAULT_SUMMARY_WINDOW_DAYS,
          min: 1,
          max: 365,
        },
      },
      openapi: {
        summary: 'Summarize HITL queue and workload',
        tags: [OPENAPI_TAG],
        parameters: [
          {
            name: 'sinceDays',
            in: 'query',
            schema: { type: 'integer', default: DEFAULT_SUMMARY_WINDOW_DAYS, maximum: 365 },
          },
        ],
      },
      async handler(ctx) {
        const tenantId = getTenantId(ctx);
        const items = await this.getTenantItems(tenantId);
        return this.buildSummaryResponse(items, ctx.params.sinceDays);
      },
    },

    slaHeatmap: {
      rest: 'GET /sla-heatmap',
      params: {
        sinceDays: {
          type: 'number',
          optional: true,
          convert: true,
          integer: true,
          default: DEFAULT_HEATMAP_WINDOW_DAYS,
          min: 1,
          max: 90,
        },
      },
      openapi: {
        summary: 'Get HITL SLA heatmap buckets',
        tags: [OPENAPI_TAG],
        parameters: [
          {
            name: 'sinceDays',
            in: 'query',
            schema: { type: 'integer', default: DEFAULT_HEATMAP_WINDOW_DAYS, maximum: 90 },
          },
        ],
      },
      async handler(ctx) {
        const tenantId = getTenantId(ctx);
        const items = await this.getTenantItems(tenantId);
        return this.buildHeatmapResponse(items, ctx.params.sinceDays);
      },
    },

    get: {
      rest: 'GET /items/:id',
      params: {
        id: { type: 'string' },
      },
      openapi: {
        summary: 'Get HITL item',
        tags: [OPENAPI_TAG],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', example: '00000000-0000-4000-8000-000000000001' },
          },
        ],
      },
      async handler(ctx) {
        const tenantId = getTenantId(ctx);
        const item = await this.getItemById(ctx.params.id, tenantId);
        return { success: true, item: this.toPublic(item) };
      },
    },

    approve: {
      rest: 'POST /items/:id/approve',
      params: {
        id: { type: 'string' },
        comment: { type: 'string', optional: true },
        scope: { type: 'string', optional: true, max: 500 },
        followUp: { type: 'string', optional: true, max: 500 },
      },
      openapi: {
        summary: 'Approve HITL item',
        tags: [OPENAPI_TAG],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', example: '00000000-0000-4000-8000-000000000001' },
          },
        ],
        requestBody: {
          required: false,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  comment: { type: 'string', example: 'Looks good' },
                },
              },
              examples: {
                default: {
                  value: { comment: 'Looks good' },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const tenantId = getTenantId(ctx);
        const item = await this.getItemById(ctx.params.id, tenantId);
        const updated = await this.resolveItem(item, 'approved', ctx, {
          comment: ctx.params.comment || null,
          scope: ctx.params.scope,
          followUp: ctx.params.followUp,
        });
        return { success: true, item: this.toPublic(updated) };
      },
    },

    reject: {
      rest: 'POST /items/:id/reject',
      params: {
        id: { type: 'string' },
        comment: { type: 'string', optional: true },
        scope: { type: 'string', optional: true, max: 500 },
        followUp: { type: 'string', optional: true, max: 500 },
        feedbackToAgent: { type: 'string', optional: true },
      },
      openapi: {
        summary: 'Reject HITL item',
        tags: [OPENAPI_TAG],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', example: '00000000-0000-4000-8000-000000000001' },
          },
        ],
        requestBody: {
          required: false,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  comment: { type: 'string', example: 'Missing supporting evidence' },
                  feedbackToAgent: {
                    type: 'string',
                    example: 'Please provide legal reference to §21a EnWG.',
                  },
                },
              },
              examples: {
                default: {
                  value: {
                    comment: 'Missing supporting evidence',
                    feedbackToAgent: 'Please provide legal reference to §21a EnWG.',
                  },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const tenantId = getTenantId(ctx);
        const item = await this.getItemById(ctx.params.id, tenantId);
        const updated = await this.resolveItem(item, 'rejected', ctx, {
          comment: ctx.params.comment || null,
          scope: ctx.params.scope,
          followUp: ctx.params.followUp,
          feedbackToAgent: ctx.params.feedbackToAgent || null,
        });
        return { success: true, item: this.toPublic(updated) };
      },
    },

    escalate: {
      rest: 'POST /items/:id/escalate',
      params: {
        id: { type: 'string' },
        comment: { type: 'string', optional: true },
      },
      openapi: {
        summary: 'Escalate HITL item',
        tags: [OPENAPI_TAG],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', example: '00000000-0000-4000-8000-000000000001' },
          },
        ],
        requestBody: {
          required: false,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  comment: { type: 'string', example: 'Escalate to legal review' },
                },
              },
              examples: {
                default: {
                  value: { comment: 'Escalate to legal review' },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const tenantId = getTenantId(ctx);
        const item = await this.getItemById(ctx.params.id, tenantId);
        if (normalizeStatus(item.status) !== 'pending') {
          throw new MoleculerClientError(
            `Cannot escalate item with status '${item.status}'`,
            400,
            'HITL_INVALID_STATUS'
          );
        }

        const updatedAt = nowIso();
        const intervention = {
          at: updatedAt,
          action: 'escalated',
          ...this.buildInterventionActor(ctx),
          comment: ctx.params.comment || 'Escalated to second review level',
        };
        const updated = {
          ...item,
          escalationLevel: Number(item.escalationLevel || 0) + 1,
          updatedAt,
          agent_interventions: [...(item.agent_interventions || []), intervention],
        };

        await this.db.put(updated);
        return { success: true, item: this.toPublic(updated) };
      },
    },

    requestInfo: {
      rest: 'POST /items/:id/request-info',
      params: {
        id: { type: 'string' },
        reason: { type: 'string', min: 3 },
        question: { type: 'string', optional: true },
      },
      openapi: {
        summary: 'Ask for missing information on a HITL item (stays open)',
        tags: [OPENAPI_TAG],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['reason'],
                properties: { reason: { type: 'string' }, question: { type: 'string' } },
              },
              examples: {
                default: {
                  value: { reason: 'Beleg fehlt', question: 'Liegt die Fachantwort vor?' },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const item = await this.getItemById(ctx.params.id, getTenantId(ctx));
        const question = ctx.params.question || null;
        const updated = await this.recordOpenDecision(item, 'information_requested', ctx, {
          reason: ctx.params.reason,
          changes: { awaitingInformation: { reason: ctx.params.reason, question, at: nowIso() } },
          details: { question },
        });
        return { success: true, item: this.toPublic(updated) };
      },
    },

    defer: {
      rest: 'POST /items/:id/defer',
      params: {
        id: { type: 'string' },
        reason: { type: 'string', min: 3 },
        until: { type: 'string' },
      },
      openapi: {
        summary: 'Defer a HITL item to a review date with a reason (stays open)',
        tags: [OPENAPI_TAG],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['reason', 'until'],
                properties: {
                  reason: { type: 'string' },
                  until: { type: 'string', format: 'date-time' },
                },
              },
              examples: {
                default: { value: { reason: 'Auf Gremium warten', until: '2026-12-15T09:00:00Z' } },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const until = new Date(ctx.params.until);
        if (Number.isNaN(until.getTime()))
          throw new MoleculerClientError('until must be a date', 422, 'HITL_INVALID_DATE');
        const item = await this.getItemById(ctx.params.id, getTenantId(ctx));
        const updated = await this.recordOpenDecision(item, 'deferred', ctx, {
          reason: ctx.params.reason,
          changes: { deferredUntil: until.toISOString(), dueAt: until.toISOString() },
          details: { until: until.toISOString(), previousDueAt: item.dueAt || null },
        });
        return { success: true, item: this.toPublic(updated) };
      },
    },

    redirect: {
      rest: 'POST /items/:id/redirect',
      params: {
        id: { type: 'string' },
        reason: { type: 'string', min: 3 },
        toRole: { type: 'string', min: 2 },
      },
      openapi: {
        summary: 'Redirect a HITL item to another responsible role with a reason (stays open)',
        tags: [OPENAPI_TAG],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['reason', 'toRole'],
                properties: { reason: { type: 'string' }, toRole: { type: 'string' } },
              },
              examples: {
                default: { value: { reason: 'Vertragsfrage', toRole: 'ROLE_VENDOR_MANAGEMENT' } },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const item = await this.getItemById(ctx.params.id, getTenantId(ctx));
        const updated = await this.recordOpenDecision(item, 'redirected', ctx, {
          reason: ctx.params.reason,
          changes: {
            responsibleRole: ctx.params.toRole,
            requiredResolverRoles: [ctx.params.toRole],
          },
          details: {
            toRole: ctx.params.toRole,
            fromRole: item.responsibleRole || null,
            fromResolverRoles: item.requiredResolverRoles || [],
          },
        });
        return { success: true, item: this.toPublic(updated) };
      },
    },

    bulkApprove: {
      rest: 'POST /items/bulk-approve',
      params: {
        ids: { type: 'array', items: 'string', min: 1, max: MAX_BULK_IDS },
        comment: { type: 'string', optional: true },
      },
      openapi: {
        summary: 'Approve multiple HITL items',
        tags: [OPENAPI_TAG],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['ids'],
                properties: {
                  ids: {
                    type: 'array',
                    minItems: 1,
                    maxItems: MAX_BULK_IDS,
                    example: ['00000000-0000-4000-8000-000000000001'],
                    items: {
                      type: 'string',
                      example: '00000000-0000-4000-8000-000000000001',
                    },
                  },
                  comment: { type: 'string', example: 'Bulk approval by shift lead' },
                },
              },
              examples: {
                default: {
                  value: {
                    ids: ['00000000-0000-4000-8000-000000000001'],
                    comment: 'Bulk approval by shift lead',
                  },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        return this.bulkResolveItems(ctx, 'approved', { comment: ctx.params.comment || null });
      },
    },

    bulkReject: {
      rest: 'POST /items/bulk-reject',
      params: {
        ids: { type: 'array', items: 'string', min: 1, max: MAX_BULK_IDS },
        comment: { type: 'string', optional: true },
        feedbackToAgent: { type: 'string', optional: true },
      },
      openapi: {
        summary: 'Reject multiple HITL items',
        tags: [OPENAPI_TAG],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['ids'],
                properties: {
                  ids: {
                    type: 'array',
                    minItems: 1,
                    maxItems: MAX_BULK_IDS,
                    example: ['00000000-0000-4000-8000-000000000001'],
                    items: {
                      type: 'string',
                      example: '00000000-0000-4000-8000-000000000001',
                    },
                  },
                  comment: { type: 'string', example: 'Bulk rejection after policy review' },
                  feedbackToAgent: {
                    type: 'string',
                    example: 'Evidence package missing legal references.',
                  },
                },
              },
              examples: {
                default: {
                  value: {
                    ids: ['00000000-0000-4000-8000-000000000001'],
                    comment: 'Bulk rejection after policy review',
                    feedbackToAgent: 'Evidence package missing legal references.',
                  },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        return this.bulkResolveItems(ctx, 'rejected', {
          comment: ctx.params.comment || null,
          feedbackToAgent: ctx.params.feedbackToAgent || null,
        });
      },
    },

    bulkEscalate: {
      rest: 'POST /items/bulk-escalate',
      params: {
        ids: { type: 'array', items: 'string', min: 1, max: MAX_BULK_IDS },
        comment: { type: 'string', optional: true },
      },
      openapi: {
        summary: 'Escalate multiple HITL items',
        tags: [OPENAPI_TAG],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['ids'],
                properties: {
                  ids: {
                    type: 'array',
                    minItems: 1,
                    maxItems: MAX_BULK_IDS,
                    example: ['00000000-0000-4000-8000-000000000001'],
                    items: {
                      type: 'string',
                      example: '00000000-0000-4000-8000-000000000001',
                    },
                  },
                  comment: { type: 'string', example: 'Escalate batch to legal queue' },
                },
              },
              examples: {
                default: {
                  value: {
                    ids: ['00000000-0000-4000-8000-000000000001'],
                    comment: 'Escalate batch to legal queue',
                  },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        return this.bulkEscalateItems(ctx, ctx.params.comment || null);
      },
    },

    getWorkflowState: {
      rest: 'GET /items/:id/workflow-state',
      params: {
        id: { type: 'string' },
      },
      openapi: {
        summary: 'Get workflow completion state for HITL item',
        tags: [OPENAPI_TAG],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', example: '00000000-0000-4000-8000-000000000001' },
          },
        ],
      },
      async handler(ctx) {
        const tenantId = getTenantId(ctx);
        const item = await this.getItemById(ctx.params.id, tenantId);
        return {
          success: true,
          itemId: item.id,
          status: item.status,
          workflowCompletionState: item.workflowCompletionState || 'pending',
          workflowCompletedAt: item.workflowCompletedAt || null,
          resolvedAt: item.resolvedAt || null,
          workflowAuditTrail: item.workflowAuditTrail || [],
          interventionCount: (item.agent_interventions || []).length,
        };
      },
    },

    completionPlausibility: {
      rest: 'POST /items/:id/completion-plausibility',
      params: {
        id: { type: 'string' },
        rules: { type: 'array', optional: true, default: [], items: 'object' },
        fields: { type: 'object', optional: true, default: {} },
      },
      openapi: {
        summary: 'Preview pre-completion plausibility hints for a HITL item (read-only, advisory)',
        tags: [OPENAPI_TAG],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', example: '00000000-0000-4000-8000-000000000001' },
          },
        ],
        requestBody: {
          required: false,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  rules: {
                    type: 'array',
                    items: { type: 'object' },
                    example: [
                      { ruleId: 'summary_required', type: 'required', fieldKey: 'summary' },
                    ],
                  },
                  fields: { type: 'object', example: { summary: 'ok' } },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const tenantId = getTenantId(ctx);
        const item = await this.getItemById(ctx.params.id, tenantId);

        const result = evaluateWorkflowCompletionPlausibility({
          rules: ctx.params.rules,
          fields: ctx.params.fields,
        });

        return {
          success: true,
          itemId: item.id,
          status: result.status,
          hints: result.hints,
          counts: result.counts,
        };
      },
    },

    markWorkflowCompleted: {
      rest: 'POST /items/:id/mark-completed',
      params: {
        id: { type: 'string' },
        completionNotes: { type: 'string', optional: true },
        handoffPersonaId: { type: 'string', optional: true },
        plausibilityRules: { type: 'array', optional: true, default: [], items: 'object' },
        completionFields: { type: 'object', optional: true, default: {} },
      },
      openapi: {
        summary: 'Mark HITL workflow as completed',
        tags: [OPENAPI_TAG],
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', example: '00000000-0000-4000-8000-000000000001' },
          },
        ],
        requestBody: {
          required: false,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  completionNotes: { type: 'string', example: 'Workflow completed with approval' },
                  handoffPersonaId: { type: 'string', example: 'tenant-a/persona-b' },
                  plausibilityRules: {
                    type: 'array',
                    items: { type: 'object' },
                    example: [
                      { ruleId: 'summary_required', type: 'required', fieldKey: 'summary' },
                    ],
                  },
                  completionFields: { type: 'object', example: { summary: 'ok' } },
                },
              },
              examples: {
                default: {
                  value: {
                    completionNotes: 'Workflow completed with approval',
                    handoffPersonaId: null,
                  },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const tenantId = getTenantId(ctx);
        const item = await this.getItemById(ctx.params.id, tenantId);

        if (normalizeStatus(item.status) === 'pending') {
          throw new MoleculerClientError(
            'Cannot mark pending item as completed; must approve/reject first',
            400,
            'HITL_WORKFLOW_INVALID_STATE'
          );
        }

        const plausibility = evaluateWorkflowCompletionPlausibility({
          rules: ctx.params.plausibilityRules,
          fields: ctx.params.completionFields,
        });

        const completedAt = nowIso();
        const auditEntry = {
          at: completedAt,
          action: 'workflow_completed',
          actor: this.buildInterventionActor(ctx).actor || 'system',
          notes: ctx.params.completionNotes || null,
          handoffPersonaId: ctx.params.handoffPersonaId || null,
          plausibility: {
            status: plausibility.status,
            counts: plausibility.counts,
          },
        };

        const updated = {
          ...item,
          workflowCompletionState: 'completed',
          workflowCompletedAt: completedAt,
          updatedAt: completedAt,
          workflowAuditTrail: [...(item.workflowAuditTrail || []), auditEntry],
        };

        await this.db.put(updated);

        this.broker.emit('hitl.workflow.completed', {
          eventId: crypto.randomUUID(),
          itemId: updated.id,
          tenantId: updated.tenantId,
          completedAt,
          workflowCompletionState: 'completed',
          previousStatus: item.status,
          interventionCount: (updated.agent_interventions || []).length,
        });

        return {
          success: true,
          item: this.toPublic(updated),
          plausibility: {
            status: plausibility.status,
            hints: plausibility.hints,
            counts: plausibility.counts,
          },
        };
      },
    },
  },

  methods: {
    async getAllItems() {
      const result = await this.db.allDocs({
        include_docs: true,
        startkey: DOC_PREFIX,
        endkey: `${DOC_PREFIX}\ufff0`,
      });
      return result.rows.map((row) => row.doc).filter(Boolean);
    },

    async getTenantItems(tenantId) {
      const docs = await this.getAllItems();
      return docs.filter((doc) => doc.tenantId === tenantId);
    },

    isOverdue(item, atMs = Date.now()) {
      if (normalizeStatus(item?.status) !== 'pending') return false;
      const dueMs = Date.parse(item?.dueAt || '');
      return !Number.isNaN(dueMs) && dueMs <= atMs;
    },

    filterItems(items, filters) {
      const status = filters.status ? normalizeStatus(filters.status) : null;
      const kind = normalizeValue(filters.kind);
      const originService = normalizeValue(filters.originService);
      const originAction = normalizeValue(filters.originAction);
      const severity = normalizeValue(filters.severity);

      return items.filter((doc) => {
        if (status && normalizeStatus(doc.status) !== status) return false;
        if (kind && normalizeValue(doc.kind) !== kind) return false;
        if (originService && normalizeValue(doc.originService) !== originService) return false;
        if (originAction && normalizeValue(doc.originAction) !== originAction) return false;
        if (severity && normalizeValue(doc.severity) !== severity) return false;
        if (filters.overdueOnly && !this.isOverdue(doc)) return false;
        return true;
      });
    },

    async getItemById(id, tenantId) {
      let item;
      try {
        item = await this.db.get(`${DOC_PREFIX}${id}`);
      } catch (err) {
        if (err?.status === 404 || err?.name === 'not_found') {
          throw new MoleculerClientError('HITL item not found', 404, 'HITL_ITEM_NOT_FOUND');
        }
        throw err;
      }

      if (item.tenantId !== tenantId) {
        throw new MoleculerClientError('HITL item not found', 404, 'HITL_ITEM_NOT_FOUND');
      }

      return item;
    },

    // Resolver-role enforcement (#288): only when the item declares a requirement; full-access
    // and cross-tenant admins bypass, as in personal-agent.service.js.
    // Returns the authority check for the decision record (RFP FR-GAT-004, FR-ORG-004).
    assertResolver(item, ctx) {
      const requiredRoles = [
        ...new Set([
          ...(Array.isArray(item.requiredResolverRoles) ? item.requiredResolverRoles : []),
          ...(item.responsibleRole ? [item.responsibleRole] : []),
        ]),
      ];
      const callerRoles = extractCallerRoles(ctx);
      const authority = (check) => ({
        check,
        requiredRoles,
        matchedRoles: callerRoles.filter((role) => requiredRoles.includes(role)),
      });
      if (item.governance === true) {
        // Governance decisions: the named role decides; without one nobody does (fail closed),
        // and full access is no substitute for the professional right.
        if (!requiredRoles.length)
          throw new MoleculerClientError(
            'Governance item names no deciding role',
            403,
            'HITL_GOVERNANCE_ROLE_MISSING'
          );
        if (!callerHasAnyRole(ctx, requiredRoles))
          throw new MoleculerClientError(
            `Governance decision requires one of: ${requiredRoles.join(', ')}`,
            403,
            'HITL_RESOLVER_ROLE_REQUIRED',
            { requiredRoles }
          );
        return authority('governance_role');
      }
      if (
        requiredRoles.length > 0 &&
        !hasFullAccessPrincipal(ctx) &&
        !callerHasAnyRole(ctx, requiredRoles)
      ) {
        throw new MoleculerClientError(
          `Caller is not authorized to resolve this item — requires one of: ${requiredRoles.join(', ')}`,
          403,
          'HITL_RESOLVER_ROLE_REQUIRED',
          { requiredRoles }
        );
      }
      if (!requiredRoles.length) return authority('open');
      return authority(callerHasAnyRole(ctx, requiredRoles) ? 'role' : 'full_access');
    },

    // What a decision covers and what follows from it (FR-GAT-004): the item's scope, or its kind.
    decisionRecord(item, options = {}) {
      const text = (value) =>
        String(value || '')
          .trim()
          .slice(0, 500);
      return {
        scope: text(options.scope) || text(item.payload?.scope) || item.kind,
        followUp: text(options.followUp) || null,
      };
    },

    // Decisions that keep the item open (RFP FR-GAT-004): ask, defer, redirect. Each needs a reason
    // and is recorded in the intervention and workflow audit trails like a resolution.
    async recordOpenDecision(item, action, ctx, { reason, changes = {}, details = {} }) {
      if (normalizeStatus(item.status) !== 'pending') {
        throw new MoleculerClientError(
          `Cannot ${action} item with status '${item.status}'`,
          400,
          'HITL_INVALID_STATUS'
        );
      }
      const authority = this.assertResolver(item, ctx);
      const at = nowIso();
      const actor = this.buildInterventionActor(ctx);
      const intervention = {
        at,
        action,
        ...actor,
        comment: reason,
        authority,
        ...this.decisionRecord(item, details),
        ...details,
      };
      const auditEntry = {
        at,
        action: `decision_${action}`,
        actor: actor.actor || 'system',
        stepNumber: (item.agent_interventions || []).length + 1,
        reason,
        ...details,
      };
      const updated = {
        ...item,
        ...changes,
        updatedAt: at,
        agent_interventions: [...(item.agent_interventions || []), intervention],
        workflowAuditTrail: [...(item.workflowAuditTrail || []), auditEntry],
      };
      await this.db.put(updated);
      this.broker.emit('hitl.item.decision', {
        eventId: crypto.randomUUID(),
        itemId: updated.id,
        tenantId: updated.tenantId,
        action,
        reason,
        at,
        responsibleRole: updated.responsibleRole,
        ...details,
      });
      return updated;
    },

    toPublic(item) {
      const publicDoc = { ...item };
      delete publicDoc._rev;
      delete publicDoc._id;
      return publicDoc;
    },

    buildInterventionActor(ctx) {
      const authUser = ctx?.meta?.authUser || null;
      const actorId = authUser?.userId || ctx?.meta?.apiToken?.id || 'system';
      const actor = {
        actor: actorId,
      };

      if (authUser?.userId) {
        actor.userId = authUser.userId;
      }
      if (Array.isArray(authUser?.groups)) {
        actor.groups = authUser.groups;
      }
      actor.roles = extractCallerRoles(ctx);
      if (authUser?.idpClaims && typeof authUser.idpClaims === 'object') {
        actor.idpClaims = authUser.idpClaims;
      }

      return actor;
    },

    async dispatchHitlApprovalNotification(ctx, tenantId, item) {
      const shouldDispatch = Boolean(item?.personaId || item?.responsibleRole);
      if (!shouldDispatch) {
        return null;
      }

      const hitlItemId = item?.id || null;
      const recipientKey = trimString(item?.personaId || item?.responsibleRole || 'unknown');
      const idempotencyKey = `${tenantId}:${hitlItemId}:${recipientKey}`;
      const embedRef = `hitl_item_${hitlItemId}`;

      try {
        const response = await ctx.call(
          'notification.dispatchHitlApproval',
          {
            tenantId,
            hitlItemId,
            personaId: item?.personaId || null,
            responsibleRole: item?.responsibleRole || null,
            routingContext: item?.routingContext || null,
            embedRef,
            sourceService: item?.originService || 'hitl',
            sourceAction: item?.originAction || 'create',
            idempotencyKey,
          },
          { meta: { ...ctx.meta, tenantId, $gateway: false } }
        );

        return {
          dispatchId: response?.dispatch?.id || null,
          status: response?.dispatch?.status || 'queued',
          inboxMessageId: response?.dispatch?.inboxHandoff?.messageId || null,
          inboxStatus: response?.dispatch?.inboxHandoff?.status || null,
          warnings: Array.isArray(response?.dispatch?.warnings)
            ? response.dispatch.warnings.slice(0, 5)
            : [],
          idempotencyKey,
          embedRef,
          updatedAt: nowIso(),
        };
      } catch (error) {
        if (
          error?.code === 404 ||
          error?.type === 'SERVICE_NOT_FOUND' ||
          error?.type === 'SERVICE_NOT_AVAILABLE'
        ) {
          return {
            dispatchId: null,
            status: 'failed',
            inboxMessageId: null,
            inboxStatus: null,
            warnings: ['notification_dispatch_unavailable'],
            idempotencyKey,
            embedRef,
            updatedAt: nowIso(),
          };
        }

        this.logger.warn(`[hitl] notification dispatch failed for ${hitlItemId}: ${error.message}`);
        return {
          dispatchId: null,
          status: 'failed',
          inboxMessageId: null,
          inboxStatus: null,
          warnings: [sanitizeNotificationError(error)],
          idempotencyKey,
          embedRef,
          updatedAt: nowIso(),
        };
      }
    },

    async resolvePersonaInboxForHitlItem(ctx, item, status) {
      if (!item?.id || !item?.tenantId) {
        return;
      }

      try {
        await ctx.call(
          'persona-inbox.resolveByHitlItem',
          {
            tenantId: item.tenantId,
            hitlItemId: item.id,
            resolutionSource: `hitl:${status}`,
          },
          { meta: { ...ctx.meta, tenantId: item.tenantId, $gateway: false } }
        );
      } catch (error) {
        if (
          error?.code === 404 ||
          error?.type === 'SERVICE_NOT_FOUND' ||
          error?.type === 'SERVICE_NOT_AVAILABLE'
        ) {
          return;
        }
        this.logger.warn(`[hitl] persona inbox resolve failed for ${item.id}: ${error.message}`);
      }
    },

    async resolvePersonaRouting(ctx, tenantId, params = {}) {
      const routingContext =
        params.routingContext && typeof params.routingContext === 'object'
          ? params.routingContext
          : null;
      const candidateRoles = uniqueStrings([
        params.responsibleRole,
        routingContext?.responsibleRole,
        routingContext?.role,
        routingContext?.primaryRole,
        ...(Array.isArray(params.requiredResolverRoles) ? params.requiredResolverRoles : []),
        ...(Array.isArray(routingContext?.requiredResolverRoles)
          ? routingContext.requiredResolverRoles
          : []),
      ]);
      const explicitPersonaId = trimString(params.personaId || routingContext?.personaId);

      const resolveById = async (personaId) => {
        try {
          const result = await ctx.call(
            'agent-persona.get',
            {
              tenantId,
              id: personaId,
            },
            { meta: { tenantId } }
          );
          return result?.item || null;
        } catch (err) {
          if (err?.code === 404 || err?.type === 'PERSONA_NOT_FOUND') {
            return null;
          }
          if (err?.type === 'PERSONA_TENANT_FORBIDDEN') {
            return null;
          }
          throw err;
        }
      };

      const resolveByRole = async (role) => {
        try {
          const result = await ctx.call(
            'agent-persona.resolveByRole',
            {
              tenantId,
              role,
            },
            { meta: { tenantId } }
          );
          return Array.isArray(result?.items) ? result.items[0] || null : null;
        } catch (err) {
          if (err?.code === 404 || err?.type === 'PERSONA_NOT_FOUND') {
            return null;
          }
          if (err?.type === 'PERSONA_TENANT_FORBIDDEN') {
            return null;
          }
          throw err;
        }
      };

      if (explicitPersonaId) {
        const persona = await resolveById(explicitPersonaId);
        if (persona) {
          return {
            source: 'personaId',
            responsibleRole: candidateRoles[0] || trimString(params.responsibleRole) || null,
            requiredResolverRoles: candidateRoles,
            routingContext,
            personaId: persona.id,
            personaName: persona.personaName || null,
            personaType: persona.personaType || null,
          };
        }
      }

      for (const role of candidateRoles) {
        const persona = await resolveByRole(role);
        if (persona) {
          return {
            source: 'responsibleRole',
            responsibleRole: role,
            requiredResolverRoles: candidateRoles,
            routingContext,
            personaId: persona.id,
            personaName: persona.personaName || null,
            personaType: persona.personaType || null,
          };
        }
      }

      if (candidateRoles.length > 0) {
        return {
          source: 'responsibleRole',
          responsibleRole: candidateRoles[0] || trimString(params.responsibleRole) || null,
          requiredResolverRoles: candidateRoles,
          routingContext,
          personaId: null,
          personaName: null,
          personaType: null,
        };
      }

      return null;
    },

    async resolveItem(item, status, ctx, options = {}) {
      if (normalizeStatus(item.status) !== 'pending') {
        throw new MoleculerClientError(
          `Cannot resolve item with status '${item.status}'`,
          400,
          'HITL_INVALID_STATUS'
        );
      }

      // Resolver-role enforcement (#288, gap identified in #275's Bestandsanalyse):
      // requiredResolverRoles/responsibleRole were previously recorded but never
      // checked against the caller. Only enforced when the item actually declares
      // a requirement (empty/absent → unchanged permissive behavior, no breaking
      // change for existing items without role metadata). full-access/cross-tenant-
      // admin always bypasses, consistent with personal-agent.service.js's
      // hasFullAccessPrincipal bypass convention.
      const authority = this.assertResolver(item, ctx);
      if (
        item.governance === true &&
        !String(options.comment || options.feedbackToAgent || '').trim()
      )
        throw new MoleculerClientError(
          'A governance decision needs a reason',
          422,
          'HITL_REASON_REQUIRED'
        );

      const resolvedAt = nowIso();
      const comment = options.comment || options.feedbackToAgent || null;
      const intervention = {
        at: resolvedAt,
        action: status,
        ...this.buildInterventionActor(ctx),
        comment: comment || null,
        authority,
        ...this.decisionRecord(item, options),
      };
      if (options.feedbackToAgent) {
        intervention.feedbackToAgent = options.feedbackToAgent;
      }

      const auditEntry = {
        at: resolvedAt,
        action: `resolution_${status}`,
        actor: this.buildInterventionActor(ctx).actor || 'system',
        stepNumber: (item.agent_interventions || []).length + 1,
        duration_seconds: item.createdAt
          ? Math.round((Date.parse(resolvedAt) - Date.parse(item.createdAt)) / 1000)
          : null,
      };

      const updated = {
        ...item,
        status,
        updatedAt: resolvedAt,
        resolvedAt,
        agent_interventions: [...(item.agent_interventions || []), intervention],
        workflowAuditTrail: [...(item.workflowAuditTrail || []), auditEntry],
      };

      await this.db.put(updated);
      await this.resolvePersonaInboxForHitlItem(ctx, updated, status);

      this.broker.emit('hitl.item.resolved', {
        eventId: crypto.randomUUID(),
        itemId: updated.id,
        tenantId: updated.tenantId,
        kind: updated.kind,
        status: updated.status,
        resolvedAt,
        originService: updated.originService,
        originAction: updated.originAction,
        responsibleRole: updated.responsibleRole,
        requiredResolverRoles: updated.requiredResolverRoles,
        personaId: updated.personaId,
        personaName: updated.personaName,
        personaType: updated.personaType,
        routingContext: updated.routingContext,
        comment: comment || null,
        feedbackToAgent: options.feedbackToAgent || null,
        // Who decided, with their roles: consumers act on the decision in that person's name.
        resolvedBy: intervention.actor || null,
        resolverRoles: extractCallerRoles(ctx),
        payload: updated.payload,
      });

      return updated;
    },

    async buildSummaryResponse(items, sinceDays) {
      const generatedAt = nowIso();
      const windowStartMs = Date.now() - sinceDays * 24 * 60 * 60 * 1000;
      const relevant = items.filter((item) => {
        const reference = Date.parse(item.updatedAt || item.createdAt || '');
        return !Number.isNaN(reference) && reference >= windowStartMs;
      });
      const current = items;

      return {
        success: true,
        generatedAt,
        window: {
          sinceDays,
          dateFrom: new Date(windowStartMs).toISOString(),
          dateTo: generatedAt,
        },
        currentQueue: {
          total: current.length,
          pending: current.filter((item) => normalizeStatus(item.status) === 'pending').length,
          overdue: current.filter((item) => this.isOverdue(item)).length,
          approved: current.filter((item) => normalizeStatus(item.status) === 'approved').length,
          rejected: current.filter((item) => normalizeStatus(item.status) === 'rejected').length,
          expired: current.filter((item) => normalizeStatus(item.status) === 'expired').length,
        },
        byStatus: this.countByField(relevant, 'status', normalizeStatus),
        byKind: this.countByField(relevant, 'kind'),
        byOriginService: this.countByField(relevant, 'originService'),
        bySeverity: this.countByField(relevant, 'severity'),
      };
    },

    buildHeatmapResponse(items, sinceDays) {
      const generatedAt = nowIso();
      const bucketStarts = [];
      const start = new Date();
      start.setUTCHours(0, 0, 0, 0);
      start.setUTCDate(start.getUTCDate() - (sinceDays - 1));

      for (let offset = 0; offset < sinceDays; offset += 1) {
        const current = new Date(start);
        current.setUTCDate(start.getUTCDate() + offset);
        bucketStarts.push(current);
      }

      const buckets = bucketStarts.map((bucketStart) => {
        const bucketEnd = new Date(bucketStart);
        bucketEnd.setUTCHours(23, 59, 59, 999);
        const bucketDate = toBucketKey(bucketStart);
        const bucketEndMs = bucketEnd.getTime();

        const created = items.filter((item) => toBucketKey(item.createdAt) === bucketDate).length;
        const resolved = items.filter(
          (item) => item.resolvedAt && toBucketKey(item.resolvedAt) === bucketDate
        );

        return {
          date: bucketDate,
          created,
          approved: resolved.filter((item) => normalizeStatus(item.status) === 'approved').length,
          rejected: resolved.filter((item) => normalizeStatus(item.status) === 'rejected').length,
          expired: resolved.filter((item) => normalizeStatus(item.status) === 'expired').length,
          resolvedWithinSla: resolved.filter((item) => {
            const dueMs = Date.parse(item.dueAt || '');
            const resolvedMs = Date.parse(item.resolvedAt || '');
            return !Number.isNaN(dueMs) && !Number.isNaN(resolvedMs) && resolvedMs <= dueMs;
          }).length,
          pendingOpen: items.filter((item) => {
            const createdMs = Date.parse(item.createdAt || '');
            return (
              !Number.isNaN(createdMs) &&
              createdMs <= bucketEndMs &&
              normalizeStatus(item.status) === 'pending'
            );
          }).length,
          overdueOpen: items.filter((item) => {
            const createdMs = Date.parse(item.createdAt || '');
            const dueMs = Date.parse(item.dueAt || '');
            return (
              !Number.isNaN(createdMs) &&
              createdMs <= bucketEndMs &&
              normalizeStatus(item.status) === 'pending' &&
              !Number.isNaN(dueMs) &&
              dueMs <= bucketEndMs
            );
          }).length,
        };
      });

      return {
        success: true,
        generatedAt,
        window: {
          sinceDays,
          dateFrom: bucketStarts[0].toISOString(),
          dateTo: generatedAt,
        },
        buckets,
      };
    },

    countByField(items, field, normalizer = (value) => String(value || '').trim()) {
      const counts = new Map();
      for (const item of items) {
        const key = normalizer(item[field]);
        if (!key) continue;
        counts.set(key, (counts.get(key) || 0) + 1);
      }
      return [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
        .map(([value, count]) => ({ value, count }));
    },

    async bulkResolveItems(ctx, status, options) {
      const tenantId = getTenantId(ctx);
      const processed = [];
      const failed = [];

      for (const id of ctx.params.ids) {
        try {
          const item = await this.getItemById(id, tenantId);
          const updated = await this.resolveItem(item, status, ctx, options);
          processed.push(this.toPublic(updated));
        } catch (err) {
          failed.push({
            id,
            code: err?.type || err?.code || 'HITL_BULK_ITEM_FAILED',
            message: err?.message || 'Unknown HITL bulk processing error',
          });
        }
      }

      return {
        success: failed.length === 0,
        processed: ctx.params.ids.length,
        succeeded: processed.length,
        failed,
        items: processed,
      };
    },

    async bulkEscalateItems(ctx, comment) {
      const tenantId = getTenantId(ctx);
      const processed = [];
      const failed = [];

      for (const id of ctx.params.ids) {
        try {
          const item = await this.getItemById(id, tenantId);
          if (normalizeStatus(item.status) !== 'pending') {
            throw new MoleculerClientError(
              `Cannot escalate item with status '${item.status}'`,
              400,
              'HITL_INVALID_STATUS'
            );
          }
          const updatedAt = nowIso();
          const updated = {
            ...item,
            escalationLevel: Number(item.escalationLevel || 0) + 1,
            updatedAt,
            agent_interventions: [
              ...(item.agent_interventions || []),
              {
                at: updatedAt,
                action: 'escalated',
                ...this.buildInterventionActor(ctx),
                comment: comment || 'Escalated to second review level',
              },
            ],
          };
          await this.db.put(updated);
          processed.push(this.toPublic(updated));
        } catch (err) {
          failed.push({
            id,
            code: err?.type || err?.code || 'HITL_BULK_ITEM_FAILED',
            message: err?.message || 'Unknown HITL bulk processing error',
          });
        }
      }

      return {
        success: failed.length === 0,
        processed: ctx.params.ids.length,
        succeeded: processed.length,
        failed,
        items: processed,
      };
    },

    escalatesOnDue(item) {
      const max = Number.isInteger(item.maxEscalations)
        ? item.maxEscalations
        : Math.max(0, Number(process.env.HITL_MAX_ESCALATIONS) || 2);
      return (
        item.governance === true &&
        Boolean(item.escalationRole) &&
        Number(item.escalationLevel || 0) < max
      );
    },

    async escalateDueItem(item, updatedAt, dueMs) {
      const createdMs = Date.parse(item.createdAt || '');
      const windowMs =
        Number.isFinite(createdMs) && dueMs > createdMs ? dueMs - createdMs : 24 * 3600000;
      const updated = {
        ...item,
        escalationLevel: Number(item.escalationLevel || 0) + 1,
        requiredResolverRoles: uniqueStrings([
          ...(item.requiredResolverRoles || []),
          ...(item.responsibleRole ? [item.responsibleRole] : []),
          item.escalationRole,
        ]),
        dueAt: new Date(Date.now() + windowMs).toISOString(),
        updatedAt,
        agent_interventions: [
          ...(item.agent_interventions || []),
          {
            at: updatedAt,
            action: 'escalated',
            actor: 'system',
            comment: `Frist überschritten; eskaliert an ${item.escalationRole}`,
          },
        ],
      };
      await this.db.put(updated);
      this.broker.emit('hitl.item.escalated', {
        eventId: crypto.randomUUID(),
        itemId: updated.id,
        tenantId: updated.tenantId,
        kind: updated.kind,
        escalationLevel: updated.escalationLevel,
        escalationRole: updated.escalationRole,
        // The role the item now lies with, named as in a redirect (notices, Mitdenken 2.2c).
        toRole: updated.escalationRole,
        timestamp: updatedAt,
      });
    },

    async expireDueItems() {
      const docs = await this.getAllItems();
      const nowMs = Date.now();
      const due = docs.filter((item) => {
        const dueMs = Date.parse(item.dueAt || '');
        return normalizeStatus(item.status) === 'pending' && !Number.isNaN(dueMs) && dueMs <= nowMs;
      });
      // A governance item with an escalation role is escalated, never approved or dropped: the
      // escalation role may decide as well, the due date moves by the same window (FR-GAT-002).
      await Promise.all(
        due
          .filter((item) => this.escalatesOnDue(item))
          .map((item) => this.escalateDueItem(item, nowIso(), Date.parse(item.dueAt)))
      );

      for (const item of due.filter((row) => !this.escalatesOnDue(row))) {
        const updatedAt = nowIso();
        const updated = {
          ...item,
          status: 'expired',
          updatedAt,
          resolvedAt: updatedAt,
          agent_interventions: [
            ...(item.agent_interventions || []),
            {
              at: updatedAt,
              action: 'expired',
              actor: 'system',
              comment: 'SLA expired',
            },
          ],
        };
        await this.db.put(updated);
        await this.resolvePersonaInboxForHitlItem(
          {
            call: this.broker.call.bind(this.broker),
            meta: { tenantId: updated.tenantId },
          },
          updated,
          'expired'
        );
        this.broker.emit('hitl.item.expired', {
          eventId: crypto.randomUUID(),
          itemId: updated.id,
          tenantId: updated.tenantId,
          kind: updated.kind,
          status: updated.status,
          timestamp: updatedAt,
        });
      }
    },
  },
};
