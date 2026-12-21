'use strict';

/**
 * Chat deliveries (Mitdenken E1): CET delivers a message into an existing Open WebUI chat
 * without waiting for the person's next turn.
 *
 *   enqueue  (internal)  a message for one person in one of their own conversations
 *   cancel   (internal)  withdraw a pending message (the next turn already showed it)
 *   GET  /api/workbench/deliveries                    claim pending messages (gateway token)
 *   POST /api/workbench/deliveries/:deliveryId/ack    report the outcome (gateway token)
 *
 * Invariants:
 * - Only an Open WebUI gateway token claims and acknowledges. Tenant and organisation come from
 *   the token, never from the request; a delivery of another tenant or organisation is 404.
 * - Every delivery names one person (Open WebUI user id or e-mail) and the conversation the
 *   person had with CET. The writer in Open WebUI checks that the chat belongs to that person
 *   before it writes (integrations/open-webui/cet_chat_delivery.py) and acknowledges
 *   `rejected` otherwise.
 * - A claim leases a delivery; a writer that does not acknowledge in time leaves it to the next
 *   claim. Delivered, rejected, cancelled and expired deliveries are never handed out again.
 * - The person's notice preference `off` also stops deliveries.
 */

const crypto = require('node:crypto');
const { Errors } = require('moleculer');
const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');

const KINDS = require('../src/chat-delivery').DELIVERED_KINDS;
const REJECTIONS = ['chat_not_found', 'not_owner', 'busy_expired', 'write_failed'];
const ID = /^dlv_[a-f0-9]{32}$/;

const notFound = () => {
  throw new Errors.MoleculerClientError('Zustellung nicht gefunden.', 404, 'DELIVERY_NOT_FOUND');
};

const docId = (tenantId, deliveryId) => `delivery:${tenantId}:${deliveryId}`;

function view(doc) {
  return {
    deliveryId: doc.deliveryId,
    kind: doc.kind,
    conversationId: doc.conversationId,
    externalUserId: doc.externalUserId || null,
    externalUserEmail: doc.externalUserEmail || null,
    text: doc.text,
    createdAt: doc.createdAt,
  };
}

module.exports = {
  name: 'chat-deliveries',

  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'CHAT_DELIVERIES_DB_PATH',
      defaultDbPath: './data/chat-deliveries',
    }),
  ],

  settings: {
    rest: '/workbench',
    leaseMs: 120000,
    ttlMs: 6 * 3600000,
    claimLimit: 20,
  },

  actions: {
    enqueue: {
      visibility: 'protected',
      params: {
        tenantId: { type: 'string', min: 1, max: 256 },
        actorId: { type: 'string', min: 1, max: 256 },
        externalOrgId: { type: 'string', min: 1, max: 200 },
        externalUserId: { type: 'string', max: 256, optional: true },
        externalUserEmail: { type: 'string', max: 320, optional: true },
        conversationId: { type: 'string', min: 1, max: 256 },
        kind: { type: 'enum', values: KINDS },
        text: { type: 'string', min: 1, max: 4000 },
        dedupKey: { type: 'string', min: 1, max: 600 },
      },
      async handler(ctx) {
        const input = ctx.params;
        if (!input.externalUserId && !input.externalUserEmail) return { queued: false };
        if ((await this.preference(ctx, input)) === 'off') return { queued: false };
        const existing = await this.findByDedup(input.tenantId, input.dedupKey);
        if (existing) return { queued: false, deliveryId: existing.deliveryId };
        const deliveryId = `dlv_${crypto.randomBytes(16).toString('hex')}`;
        const now = Date.now();
        await this.db.put({
          _id: docId(input.tenantId, deliveryId),
          type: 'chat_delivery',
          deliveryId,
          tenantId: input.tenantId,
          actorId: input.actorId,
          client: 'open-webui',
          externalOrgId: input.externalOrgId,
          externalUserId: input.externalUserId || '',
          externalUserEmail: input.externalUserEmail || '',
          conversationId: input.conversationId,
          kind: input.kind,
          text: input.text,
          dedupKey: input.dedupKey,
          status: 'pending',
          leasedUntil: 0,
          attempts: 0,
          createdAt: new Date(now).toISOString(),
          expiresAt: now + this.settings.ttlMs,
        });
        return { queued: true, deliveryId };
      },
    },

    cancel: {
      visibility: 'protected',
      params: {
        tenantId: { type: 'string', min: 1, max: 256 },
        dedupKey: { type: 'string', min: 1, max: 600 },
      },
      async handler(ctx) {
        const doc = await this.findByDedup(ctx.params.tenantId, ctx.params.dedupKey);
        if (doc?.status !== 'pending') return { cancelled: false };
        return { cancelled: Boolean(await this.finish(doc, { status: 'cancelled' })) };
      },
    },

    claim: {
      rest: 'GET /deliveries',
      openapi: {
        tags: ['Chat Deliveries'],
        summary: 'Claim pending CET messages for chats of this Open WebUI organisation',
        responses: { 200: { description: 'OK' }, 403: { description: 'Gateway token required' } },
      },
      async handler(ctx) {
        const scope = this.gatewayScope(ctx);
        const now = Date.now();
        const rows = await this.db.allDocs({
          include_docs: true,
          startkey: `delivery:${scope.tenantId}:`,
          endkey: `delivery:${scope.tenantId}:￰`,
        });
        const items = [];
        for (const { doc } of rows.rows) {
          if (items.length >= this.settings.claimLimit) break;
          if (
            doc?.status !== 'pending' ||
            doc.externalOrgId !== scope.externalOrgId ||
            doc.leasedUntil > now
          )
            continue;
          if (!Number.isFinite(doc.expiresAt) || doc.expiresAt <= now) {
            await this.finish(doc, { status: 'expired' });
            continue;
          }
          try {
            await this.db.put({
              ...doc,
              leasedUntil: now + this.settings.leaseMs,
              attempts: doc.attempts + 1,
            });
            items.push(view(doc));
          } catch (error) {
            // Another writer claimed it meanwhile.
            if (error.status !== 409) throw error;
          }
        }
        return { items, leaseMs: this.settings.leaseMs };
      },
    },

    ack: {
      rest: 'POST /deliveries/:deliveryId/ack',
      openapi: {
        tags: ['Chat Deliveries'],
        summary: 'Report whether a claimed CET message was written into the chat',
        responses: { 200: { description: 'OK' }, 404: { description: 'Unknown delivery' } },
      },
      params: {
        deliveryId: { type: 'string', min: 1, max: 64 },
        outcome: { type: 'enum', values: ['delivered', 'rejected', 'retry'] },
        reason: { type: 'enum', values: REJECTIONS, optional: true },
        messageId: { type: 'string', max: 128, optional: true },
      },
      async handler(ctx) {
        const scope = this.gatewayScope(ctx);
        if (!ID.test(ctx.params.deliveryId)) notFound();
        const doc = await this.get(docId(scope.tenantId, ctx.params.deliveryId));
        if (!doc || doc.externalOrgId !== scope.externalOrgId) notFound();
        if (doc.status !== 'pending') return { deliveryId: doc.deliveryId, status: doc.status };
        if (ctx.params.outcome === 'retry') {
          await this.finish(doc, { status: 'pending', leasedUntil: 0 });
          return { deliveryId: doc.deliveryId, status: 'pending' };
        }
        const delivered = ctx.params.outcome === 'delivered';
        const saved = await this.finish(doc, {
          status: delivered ? 'delivered' : 'rejected',
          ...(delivered ? { messageId: ctx.params.messageId || '' } : {}),
          ...(delivered ? {} : { reason: ctx.params.reason || 'write_failed' }),
        });
        if (delivered && saved) await this.delivered(ctx, saved);
        return { deliveryId: doc.deliveryId, status: saved?.status || doc.status };
      },
    },
  },

  methods: {
    gatewayScope(ctx) {
      const token = ctx.meta?.apiToken;
      if (
        token?.type !== 'gateway' ||
        token.client !== 'open-webui' ||
        !token.tenantId ||
        !token.externalOrgId
      )
        require('../src/auth/token-policy').gatewayForbidden();
      return { tenantId: token.tenantId, externalOrgId: token.externalOrgId };
    },

    async get(id) {
      try {
        return await this.db.get(id);
      } catch (error) {
        if (error.status === 404) return null;
        throw error;
      }
    },

    async findByDedup(tenantId, dedupKey) {
      const rows = await this.db.allDocs({
        include_docs: true,
        startkey: `delivery:${tenantId}:`,
        endkey: `delivery:${tenantId}:￰`,
      });
      return rows.rows.map((row) => row.doc).find((doc) => doc?.dedupKey === dedupKey) || null;
    },

    // Writes a final state; a concurrent change wins and this write is dropped.
    async finish(doc, fields) {
      const next = { ...doc, ...fields, updatedAt: new Date().toISOString() };
      try {
        const { rev } = await this.db.put(next);
        return { ...next, _rev: rev };
      } catch (error) {
        if (error.status === 409) return null;
        throw error;
      }
    },

    async preference(ctx, { tenantId, actorId }) {
      try {
        return (await ctx.call('notices.preferenceOf', { tenantId, actorId })).preference;
      } catch (error) {
        this.logger.warn(`Chat delivery: notice preference unavailable: ${error.message}`);
        return 'all';
      }
    },

    // A delivered reflection addendum or completion is not shown again before the next answer.
    async delivered(ctx, doc) {
      if (!KINDS.includes(doc.kind)) return;
      try {
        await ctx.call('workbench.addendumDelivered', {
          tenantId: doc.tenantId,
          actorId: doc.actorId,
          conversationId: doc.conversationId,
          text: doc.text,
        });
      } catch (error) {
        this.logger.warn(`Chat delivery: addendum not cleared: ${error.message}`);
      }
    },
  },
};
