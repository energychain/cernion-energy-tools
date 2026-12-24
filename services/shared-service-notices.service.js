'use strict';

const { createHash } = require('node:crypto');
const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { principal, deny } = require('../src/domain-router-policy');
const { getFunctionModel, getNeighbors, resolveFunctionId } = require('../src/function-model');
const { validateTenantId } = require('../src/tenant-context');
const { assertReadObservation } = require('../src/shared-service-agent-policy');
const { signalKey, operationInput } = require('../src/signal-projection');
const {
  noticeKey,
  eligibleNotices,
  renderNoticeBlock,
  resolvedNotice,
  noticeText,
  handoverText,
  replayText,
  PERSONAL_KINDS,
} = require('../src/shared-service-notices');

const personParams = {
  tenantId: { type: 'string', min: 1, max: 256 },
  actorId: { type: 'string', min: 1, max: 256 },
};
const events = [
  'shared-agent.proposal.created.v1',
  'signal.state.changed.v1',
  'function.activation.changed.v1',
  'shared-agent.gaps.changed.v1',
];

module.exports = {
  name: 'notices',
  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'SHARED_SERVICE_NOTICES_DB_PATH',
      defaultDbPath: './data/shared-service-notices',
    }),
  ],
  settings: {
    model: null,
    maxQueue: 50,
    maxHistory: 100,
    dedupLimit: 256,
    expireAfterTurns: 20,
    maxPerResponse: 3,
    // HITL items that came to a role (Mitdenken 2.2c): kept per tenant, adopted by a person
    // holding the role at their next turn.
    handoverKeep: 200,
    handoverDays: 14,
    coverageThreshold: 0.5,
  },
  created() {
    this.model = getFunctionModel({ model: this.settings.model });
    this.queue = Promise.resolve();
    this.failures = 0;
    if (
      !Number.isFinite(this.settings.coverageThreshold) ||
      this.settings.coverageThreshold < 0 ||
      this.settings.coverageThreshold > 1
    )
      throw new Error('Invalid notices coverage threshold');
    for (const name of [
      'maxQueue',
      'maxHistory',
      'dedupLimit',
      'expireAfterTurns',
      'maxPerResponse',
    ])
      if (
        !Number.isInteger(this.settings[name]) ||
        this.settings[name] < 1 ||
        this.settings[name] > 1000
      )
        throw new Error(`Invalid notices setting: ${name}`);
  },
  async stopped() {
    await this.queue;
  },
  actions: {
    discardDeletionNotices: {
      visibility: 'protected',
      params: { reason: { type: 'string', min: 1, max: 1200 } },
      async handler(ctx) {
        const p = principal(ctx);
        if (!p.roles.includes('ROLE_TENANT_ADMIN')) deny('Tenant administrator required');
        return this.serialize(async () => {
          const markerId = `memory-notice-cleanup:${p.tenantId}:873`;
          let marker;
          try {
            marker = await this.db.get(markerId);
          } catch (error) {
            if (error.status !== 404) throw error;
          }
          let discarded = 0;
          if (!marker) {
            for (const { doc } of (await this.db.allDocs({ include_docs: true })).rows) {
              if (doc.tenantId !== p.tenantId || !Array.isArray(doc.queue)) continue;
              const rejected = new Set();
              for (const item of [...doc.queue, ...(doc.history || [])]) {
                if (item.kind !== 'memory' || !item.change) continue;
                try {
                  const fact = (
                    await require('../src/tenant-memory-store').get(ctx, p, item.relationId)
                  ).payload;
                  if (
                    fact.status === 'deleted' ||
                    !fact.text?.trim() ||
                    fact.audit?.some((entry) => entry.admin && entry.kind === fact.status)
                  )
                    rejected.add(item.eventKey || item.ref);
                } catch (error) {
                  if (error.code === 404) rejected.add(item.eventKey || item.ref);
                  else throw error;
                }
              }
              if (!rejected.size) continue;
              await require('../src/tenant-memory-policy').audit(
                ctx,
                p,
                'admin_discard_memory_notices',
                {
                  migration: 'deletion-notices-v1',
                  reason: ctx.params.reason,
                  noticeKeys: [...rejected],
                  count: rejected.size,
                }
              );
              doc.queue = doc.queue.filter((item) => !rejected.has(item.eventKey || item.ref));
              doc.history = (doc.history || []).filter(
                (item) => !rejected.has(item.eventKey || item.ref)
              );
              await this.save(doc);
              discarded += rejected.size;
            }
            await this.db.put({
              _id: markerId,
              tenantId: p.tenantId,
              migration: 'deletion-notices-v1',
              actorId: p.actorId,
              at: new Date().toISOString(),
              discarded,
            });
          }
          const result = {
            migration: 'deletion-notices-v1',
            discarded,
            alreadyApplied: Boolean(marker),
          };
          await require('../src/tenant-memory-policy').audit(
            ctx,
            p,
            'admin_discard_memory_notices_complete',
            {
              ...result,
              reason: ctx.params.reason,
            }
          );
          return result;
        });
      },
    },
    enqueueQuota: {
      visibility: 'protected',
      params: personParams,
      async handler(ctx) {
        const p = this.self(ctx);
        if (!p.roles.some((role) => ['ROLE_TENANT_ADMIN', 'ROLE_ADMIN'].includes(role)))
          deny('Admin required');
        const daily = require('../src/rate-quota-store').buildQuotaSnapshot(p.tenantId).usage
          .llm_tokens_per_day;
        if (!daily.limit || daily.used / daily.limit < 0.8) return { queued: false };
        return this.serialize(async () => {
          const doc = await this.read(p.tenantId, p.actorId);
          const key = noticeKey('quota', [daily.window, '80']);
          if (doc.seen.includes(key)) return { queued: false };
          doc.seen = [...doc.seen, key].slice(-this.settings.dedupLimit);
          const sequence = ++doc.sequence;
          doc.queue.push({
            kind: 'quota',
            ref: `Q-${sequence}`,
            sequence,
            turn: doc.turn,
            eventKey: key,
            text: `Euer Tageskontingent ist zu ${Math.round((daily.used / daily.limit) * 100)} % verbraucht (${daily.used.toLocaleString('de-DE')} von ${daily.limit.toLocaleString('de-DE')} Tokens). Du kannst Nutzung und Grenze über die Kontingentabfrage prüfen.`,
          });
          doc.queue = doc.queue.slice(-this.settings.maxQueue);
          await this.save(doc);
          return { queued: true };
        });
      },
    },
    enqueueMemory: {
      visibility: 'protected',
      params: {
        ...personParams,
        relationId: { type: 'string' },
        factIds: { type: 'array', items: 'string' },
        confirmation: { type: 'boolean', optional: true },
        change: { type: 'boolean', optional: true },
      },
      async handler(ctx) {
        const p = principal(ctx, { tenantId: ctx.params.tenantId });
        const text = await require('../src/tenant-memory-store').relationText(
          ctx,
          p,
          ctx.params.relationId
        );
        if (ctx.params.confirmation || ctx.params.change) {
          const fact = (
            await require('../src/tenant-memory-store').get(ctx, p, ctx.params.relationId)
          ).payload;
          if (
            !fact.text?.trim() ||
            fact.status === 'deleted' ||
            (ctx.params.change &&
              fact.audit?.some((entry) => entry.admin && entry.kind === fact.status))
          )
            return { queued: false };
        } else if (!text?.trim()) return { queued: false };
        if (ctx.params.confirmation) {
          const doc = await require('../src/tenant-memory-store').get(
            ctx,
            p,
            ctx.params.relationId
          );
          if (doc.payload.type !== 'tenant_memory_fact') return { queued: false };
        }
        return this.serialize(async () => {
          const doc = await this.read(p.tenantId, ctx.params.actorId);
          const key = noticeKey('tenant-memory', [
            ctx.params.relationId,
            Boolean(ctx.params.confirmation),
            Boolean(ctx.params.change),
          ]);
          if (
            doc.seen.includes(key) ||
            (doc.memoryDelivered || []).includes(ctx.params.relationId) ||
            doc.history.some(
              (item) => item.kind === 'memory' && item.relationId === ctx.params.relationId
            )
          )
            return { queued: false };
          doc.seen = [...doc.seen, key].slice(-this.settings.dedupLimit);
          const sequence = ++doc.sequence;
          doc.queue.push({
            kind: 'memory',
            ref: `G-${sequence}`,
            sequence,
            turn: doc.turn,
            relationId: ctx.params.relationId,
            confirmation: Boolean(ctx.params.confirmation),
            change: Boolean(ctx.params.change),
            factIds: ctx.params.factIds,
            eventKey: key,
          });
          doc.queue = doc.queue.slice(-this.settings.maxQueue);
          await this.save(doc);
          return { queued: true };
        });
      },
    },
    // Mitdenken 3.1: a failed question of this person passed its replay after new tenant facts.
    // Shown at the person's next turn in any of their conversations. That crosses conversations,
    // which CTX-01 (conversation scope) otherwise avoids; it is allowed here because the notice
    // quotes only the person's own question and its date, never the replay's answer or the new
    // facts, and only to that person (same tenant, same actor, clearance at least as at asking).
    enqueueReplay: {
      visibility: 'protected',
      params: {
        ...personParams,
        caseId: { type: 'string', min: 1, max: 100 },
        askedAt: { type: 'string', min: 1, max: 40 },
        excerpt: { type: 'string', max: 200, optional: true },
        clearance: { type: 'array', items: 'string', optional: true, max: 50 },
      },
      handler(ctx) {
        const { tenantId, actorId, caseId, askedAt } = ctx.params;
        validateTenantId(tenantId);
        return this.serialize(async () => {
          const doc = await this.read(tenantId, actorId);
          const key = noticeKey('failure-replay', [caseId, askedAt]);
          if (doc.seen.includes(key)) return { queued: false };
          doc.seen = [...doc.seen, key].slice(-this.settings.dedupLimit);
          const sequence = ++doc.sequence;
          doc.queue.push({
            kind: 'replay',
            ref: `W-${sequence}`,
            sequence,
            turn: doc.turn,
            tenantId,
            actorId,
            caseId,
            askedAt,
            excerpt: ctx.params.excerpt || '',
            clearance: [...new Set(ctx.params.clearance || [])],
            eventKey: key,
          });
          doc.queue = doc.queue.slice(-this.settings.maxQueue);
          await this.save(doc);
          return { queued: true };
        });
      },
    },
    list: {
      rest: 'GET /',
      openapi: {
        summary: 'Read own visible next-turn notices',
        tags: ['Shared Service Notices'],
        parameters: [
          {
            name: 'tenantId',
            in: 'query',
            required: true,
            schema: { type: 'string', example: 'tenant-a' },
          },
          {
            name: 'actorId',
            in: 'query',
            required: true,
            schema: { type: 'string', example: 'actor-a' },
          },
        ],
      },
      params: personParams,
      handler(ctx) {
        const p = this.self(ctx);
        return this.serialize(async () => {
          const doc = await this.read(p.tenantId, p.actorId);
          await this.adoptHandovers(doc, p);
          return this.present(ctx, p, doc);
        });
      },
    },
    resolveRef: {
      params: { ...personParams, ref: { type: 'string', min: 1, max: 32 } },
      handler(ctx) {
        const p = this.self(ctx);
        return this.serialize(async () => {
          const doc = await this.read(p.tenantId, p.actorId);
          const item = [...doc.queue, ...doc.history].find((row) => row.ref === ctx.params.ref);
          const resolved = item && resolvedNotice(item, this.model);
          return resolved && (await this.canSee(ctx, p, resolved))
            ? this.publicNotice(resolved)
            : null;
        });
      },
    },
    // The preference also governs messages CET delivers into a chat (chat-deliveries, E1).
    preferenceOf: {
      visibility: 'protected',
      params: personParams,
      async handler(ctx) {
        const doc = await this.read(ctx.params.tenantId, ctx.params.actorId);
        return { preference: doc.preference || 'all' };
      },
    },
    setPreference: {
      rest: 'POST /preference',
      openapi: {
        summary: 'Set own next-turn notice preference',
        tags: ['Shared Service Notices'],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['tenantId', 'actorId', 'preference'],
                properties: {
                  tenantId: { type: 'string', example: 'tenant-a' },
                  actorId: { type: 'string', example: 'actor-a' },
                  preference: {
                    type: 'string',
                    enum: ['all', 'proposals_only', 'off'],
                    example: 'all',
                  },
                },
              },
              examples: {
                own: { value: { tenantId: 'tenant-a', actorId: 'actor-a', preference: 'all' } },
              },
            },
          },
        },
      },
      params: {
        ...personParams,
        preference: { type: 'enum', values: ['all', 'proposals_only', 'off'] },
      },
      handler(ctx) {
        const p = this.self(ctx);
        return this.serialize(async () => {
          const doc = await this.read(p.tenantId, p.actorId);
          doc.preference = ctx.params.preference;
          await this.save(doc);
          return { preference: doc.preference };
        });
      },
    },
    completeTurn: {
      visibility: 'protected',
      params: {
        ...personParams,
        turnRef: { type: 'string', min: 1, max: 256 },
        structured: { type: 'boolean', optional: true },
        fullQueue: { type: 'boolean', optional: true },
        currentFactIds: { type: 'array', items: 'string', optional: true },
      },
      handler(ctx) {
        const p = this.self(ctx);
        return this.serialize(async () => {
          const doc = await this.read(p.tenantId, p.actorId);
          if (doc.turnRefs.includes(ctx.params.turnRef))
            return { items: [], remaining: 0, block: '' };
          doc.turnRefs = [...doc.turnRefs, ctx.params.turnRef].slice(-this.settings.dedupLimit);
          await this.adoptHandovers(doc, p);
          const result = ctx.params.structured
            ? { items: [], remaining: 0, block: '' }
            : await this.present(ctx, p, doc);
          const selected = ctx.params.fullQueue
            ? result.items
            : result.items.slice(0, this.settings.maxPerResponse);
          const current = new Set(ctx.params.currentFactIds || []);
          const suppressed = doc.queue.filter(
            (item) => item.kind === 'memory' && item.factIds?.some((id) => current.has(id))
          );
          const refs = new Set([...selected, ...suppressed].map((item) => item.ref));
          doc.memoryDelivered = [
            ...new Set([
              ...(doc.memoryDelivered || []),
              ...doc.history
                .filter((item) => item.kind === 'memory')
                .map((item) => item.relationId),
              ...selected.filter((item) => item.kind === 'memory').map((item) => item.relationId),
              ...suppressed.map((item) => item.relationId),
            ]),
          ];
          doc.history = [...doc.history, ...doc.queue.filter((item) => refs.has(item.ref))].slice(
            -this.settings.maxHistory
          );
          doc.queue = doc.queue.filter((item) => !refs.has(item.ref));
          doc.turn++;
          doc.queue = doc.queue.filter(
            (item) => doc.turn - item.turn < this.settings.expireAfterTurns
          );
          await this.save(doc);
          return {
            items: selected,
            remaining: result.items.length - selected.length,
            block: renderNoticeBlock(selected, result.items.length - selected.length, this.model),
          };
        }).then(async (result) => {
          // Release the notice queue before entering the agent queue. Agent cycles
          // publish notices and must be able to complete while this turn waits.
          for (const item of result.items.filter((row) => row.kind === 'gap'))
            await ctx.call('shared-service-agent.markGapDelivered', {
              tenantId: p.tenantId,
              gapRef: item.objectRef,
              contentHash: item.contentHash,
            });
          return result;
        });
      },
    },
  },
  events: {
    'hitl.item.escalated': {
      handler(ctx) {
        const event = ctx.params || {};
        return this.serialize(() =>
          this.recordHandover(event, { role: event.toRole, action: 'escalated' })
        );
      },
    },
    'hitl.item.decision': {
      handler(ctx) {
        const event = ctx.params || {};
        if (event.action !== 'redirected') return null;
        return this.serialize(() =>
          this.recordHandover(event, {
            role: event.toRole,
            action: 'redirected',
            reason: String(event.reason || '').slice(0, 300),
          })
        );
      },
    },
    'function.coverage.changed.v1': {
      handler(ctx) {
        return this.serialize(() => this.coverage(ctx.params));
      },
    },
    ...Object.fromEntries(
      events.map((source) => [
        source,
        {
          handler(ctx) {
            return this.serialize(() => this.receive(source, ctx.params));
          },
        },
      ])
    ),
  },
  methods: {
    self(ctx) {
      const p = principal(ctx, ctx.params);
      if (p.actorId !== ctx.params.actorId) deny('Actor mismatch');
      return p;
    },
    serialize(work) {
      const next = this.queue.then(work);
      this.queue = next.catch((error) => {
        this.failures = Math.min(1000000, this.failures + 1);
        this.logger.warn('Notice processing failed', { errorClass: error.type || error.name });
      });
      return next;
    },
    async settle() {
      let prior;
      do {
        prior = this.queue;
        await prior;
      } while (prior !== this.queue);
    },
    personId(tenantId, actorId) {
      return `notice:${createHash('sha256')
        .update(JSON.stringify([tenantId, actorId]))
        .digest('hex')}`;
    },
    async read(tenantId, actorId) {
      try {
        return await this.db.get(this.personId(tenantId, actorId));
      } catch (error) {
        if (error.status !== 404) throw error;
        return {
          _id: this.personId(tenantId, actorId),
          tenantId,
          actorId,
          turn: 0,
          sequence: 0,
          preference: 'all',
          expireAfterTurns: this.settings.expireAfterTurns,
          queue: [],
          history: [],
          seen: [],
          turnRefs: [],
          coverage: {},
          activations: {},
        };
      }
    },
    async save(doc) {
      const result = await this.db.put(doc);
      doc._rev = result.rev;
    },
    handoverId(tenantId) {
      return `handover:${createHash('sha256')
        .update(JSON.stringify([tenantId]))
        .digest('hex')}`;
    },
    async readHandovers(tenantId) {
      try {
        return await this.db.get(this.handoverId(tenantId));
      } catch (error) {
        if (error.status !== 404) throw error;
        return { _id: this.handoverId(tenantId), tenantId, items: [] };
      }
    },
    // A HITL item came to a role. Persons are not known here (the organisation model names
    // functions only); whoever holds the role learns it at their next turn.
    async recordHandover(event, { role, action, reason = '' }) {
      if (!event.tenantId || !event.itemId || !role) return;
      validateTenantId(event.tenantId);
      const doc = await this.readHandovers(event.tenantId);
      const key = noticeKey('hitl-handover', [event.itemId, role, event.eventId || event.at]);
      if (doc.items.some((item) => item.key === key)) return;
      doc.items = [
        ...doc.items,
        {
          key,
          itemId: event.itemId,
          role,
          action,
          reason,
          at: event.timestamp || event.at || new Date().toISOString(),
        },
      ].slice(-this.settings.handoverKeep);
      await this.save(doc);
    },
    async adoptHandovers(doc, p) {
      if (!p.roles?.length) return;
      try {
        const cutoff = Date.now() - this.settings.handoverDays * 86400000;
        for (const entry of (await this.readHandovers(p.tenantId)).items) {
          if (!p.roles.includes(entry.role) || doc.seen.includes(entry.key)) continue;
          const at = Date.parse(entry.at);
          if (!Number.isFinite(at) || at < cutoff) continue;
          doc.seen = [...doc.seen, entry.key].slice(-this.settings.dedupLimit);
          const sequence = ++doc.sequence;
          doc.queue.push({
            kind: 'handover',
            ref: `E-${sequence}`,
            sequence,
            turn: doc.turn,
            itemId: entry.itemId,
            role: entry.role,
            action: entry.action,
            reason: entry.reason,
            eventKey: entry.key,
          });
        }
        doc.queue = doc.queue.slice(-this.settings.maxQueue);
      } catch (error) {
        this.logger.warn('Handover notices not adopted', { errorClass: error.name });
      }
    },
    // Shown only while the item is open and still lies with this role the person holds.
    async canSeeHandover(p, item) {
      const hitl = this.broker.getLocalService('hitl');
      if (!hitl?.getItemById || !p.roles.includes(item.role)) return false;
      const row = await hitl.getItemById(item.itemId, p.tenantId);
      const roles = [
        ...(Array.isArray(row?.requiredResolverRoles) ? row.requiredResolverRoles : []),
        ...(row?.responsibleRole ? [row.responsibleRole] : []),
      ];
      // Same reading as the HITL service: no status is an open item.
      const status =
        String(row?.status || '')
          .trim()
          .toLowerCase() || 'pending';
      if (status !== 'pending' || !roles.includes(item.role)) return false;
      item.text = handoverText(item, row);
      if (row.payload?.caseId) item.context = { kind: 'case', ref: row.payload.caseId };
      return true;
    },
    // Re-checked at delivery: the asker only, in their tenant, with no less clearance than when
    // they asked; a narrowed clearance keeps the notice back.
    canSeeReplay(p, item) {
      if (p.actorId !== item.actorId || p.tenantId !== item.tenantId) return false;
      if (!(item.clearance || []).every((flag) => (p.clearance || []).includes(flag))) return false;
      item.text = replayText(item);
      return Boolean(item.text);
    },
    async coverage(event) {
      if (!event.tenantId || !event.actorId || !Number.isFinite(event.score)) return;
      validateTenantId(event.tenantId);
      const candidates = resolveFunctionId(event.functionId, { model: this.model });
      const matches = this.model.functions.some((fn) => fn.functionId === event.functionId)
        ? candidates.filter((match) => match.functionId === event.functionId)
        : candidates;
      if (!matches.length) return;
      const doc = await this.read(event.tenantId, event.actorId);
      for (const match of matches) doc.coverage[match.functionId] = event.score;
      const current = new Set(this.model.functions.map((fn) => fn.functionId));
      doc.coverage = Object.fromEntries(
        Object.entries(doc.coverage).filter(([id]) => current.has(id))
      );
      await this.save(doc);
    },
    kinds(source, event, prior = {}) {
      if (source === events[3])
        return event.agentId && event.gapRef && event.contentHash
          ? [
              {
                kind: 'gap',
                objectRef: event.gapRef,
                agentId: event.agentId,
                contentHash: event.contentHash,
              },
            ]
          : [];
      if (source === events[0])
        return event.agentId && event.proposalRef
          ? [{ kind: 'proposal', objectRef: event.proposalRef, agentId: event.agentId }]
          : [];
      if (source === events[1])
        return ['warn', 'breach', 'ok'].includes(event.toState) &&
          event.fromState !== 'gap' &&
          event.toState !== event.fromState &&
          event.signalId
          ? [
              {
                kind: 'signal',
                objectRef: event.signalId,
                state: event.toState,
                context: event.context || null,
              },
            ]
          : [];
      const result = [];
      if (
        typeof event.responsibility?.cet === 'boolean' &&
        event.responsibility.cet !== (prior.cet || false)
      )
        result.push({ kind: 'responsibility', cet: event.responsibility.cet });
      if (
        ['established', 'inventory'].includes(event.attention?.tier) &&
        event.attention.tier !== prior.tier
      )
        result.push({ kind: 'tier', tier: event.attention.tier });
      return result;
    },
    async receive(source, event) {
      if (source === events[1]) {
        for (const functionId of event.functionIds || [])
          await this.receiveSignal(event, functionId);
        return;
      }
      return this.receiveFunction(source, event);
    },
    async receiveSignal(event, functionId) {
      return this.receiveFunction(events[1], { ...event, functionId });
    },
    resolveEventFunction(event) {
      const candidates = resolveFunctionId(event.functionId, { model: this.model });
      const matches = this.model.functions.some((fn) => fn.functionId === event.functionId)
        ? candidates.filter((match) => match.functionId === event.functionId)
        : candidates;
      return matches.length === 1 ? matches[0].functionId : null;
    },
    async receiveFunction(source, event) {
      if (!event.tenantId || !event.functionId) return;
      validateTenantId(event.tenantId);
      const functionId = this.resolveEventFunction(event);
      if (!functionId) return;
      const related = await this.relatedFunctions(functionId, event.tenantId);
      const docs = (await this.db.allDocs({ include_docs: true })).rows
        .map((row) => row.doc)
        .filter((doc) => doc.tenantId === event.tenantId);
      const recipients = new Set();
      if ([events[0], events[3]].includes(source)) {
        const agents = this.broker.getLocalService('shared-service-agent');
        const state = await agents?.readDocument(event.tenantId);
        const agent =
          state &&
          agents
            .resolvedAgents(state.agents)
            .find((row) => row.agentId === event.agentId && row.functionId === functionId);
        const association =
          source === events[0]
            ? agent?.proposals.find((item) => item.ref === event.proposalRef && !item.outcome)
            : agent?.gapLists?.find(
                (item) => item.ref === event.gapRef && item.contentHash === event.contentHash
              );
        const eligible =
          agent && agents.gapRecipients
            ? await agents.gapRecipients(state, agent, association?.context)
            : [];
        for (const actorId of association?.recipients || []) {
          if (!eligible.includes(actorId)) continue;
          recipients.add(actorId);
          if (!docs.some((doc) => doc.actorId === actorId))
            docs.push(await this.read(event.tenantId, actorId));
        }
      }
      for (const doc of docs)
        await this.recordForPerson(
          doc,
          source,
          event,
          functionId,
          related,
          recipients.has(doc.actorId)
        );
    },
    async relatedFunctions(functionId, tenantId) {
      const activation = this.broker.getLocalService('activation');
      const state = await activation?.readDocument?.(tenantId);
      const neighbors = getNeighbors(functionId, {
        model: this.model,
        overlay: state?.neighborCorrections || [],
        minWeight: activation?.settings.minWeight ?? this.model.parameters?.minWeight ?? 0,
      });
      return new Set([functionId, ...neighbors.map((edge) => edge.functionId)]);
    },
    async recordForPerson(doc, source, event, functionId, related, associatedRecipient = false) {
      const prior = doc.activations[functionId];
      const kinds = this.kinds(source, event, prior);
      if (source === events[2])
        doc.activations[functionId] = {
          cet: event.responsibility?.cet,
          tier: event.attention?.tier,
          transition: (prior?.transition || 0) + (kinds.length ? 1 : 0),
        };
      const covered = Object.entries(doc.coverage).some(
        ([id, score]) => related.has(id) && score >= this.settings.coverageThreshold
      );
      if (covered || associatedRecipient)
        for (const kind of kinds) this.addNotice(doc, source, event, functionId, kind);
      const current = new Set(this.model.functions.map((row) => row.functionId));
      doc.activations = Object.fromEntries(
        Object.entries(doc.activations).filter(([id]) => current.has(id))
      );
      await this.save(doc);
    },
    addNotice(doc, source, event, functionId, kind) {
      const reference =
        kind.kind === 'proposal'
          ? kind.objectRef
          : source === events[2]
            ? doc.activations[functionId].transition
            : event.eventId;
      const key = noticeKey(source, [functionId, kind, reference]);
      if (doc.seen.includes(key)) return;
      if (kind.kind === 'gap')
        doc.queue = doc.queue.filter(
          (row) => row.kind !== 'gap' || row.objectRef !== kind.objectRef
        );
      doc.seen = [...doc.seen, key].slice(-this.settings.dedupLimit);
      const sequence = ++doc.sequence;
      const prefix = { proposal: 'V', signal: 'S', responsibility: 'R', tier: 'R', gap: 'L' }[
        kind.kind
      ];
      const ref = `${prefix}-${sequence}`;
      doc.queue.push({
        ...kind,
        functionId,
        ref,
        sequence,
        turn: doc.turn,
        modelSourceHash: this.model.sourceHash,
        eventKey: key,
        source,
      });
      doc.queue = doc.queue.slice(-this.settings.maxQueue);
    },
    async canSee(ctx, p, item) {
      try {
        if (item.kind === 'handover') return await this.canSeeHandover(p, item);
        if (item.kind === 'replay') return this.canSeeReplay(p, item);
        if (item.kind === 'quota')
          return p.roles.some((role) => ['ROLE_TENANT_ADMIN', 'ROLE_ADMIN'].includes(role));
        if (item.kind === 'memory') {
          const memoryStore = require('../src/tenant-memory-store');
          if (item.change) {
            const fact = (await memoryStore.get(ctx, p, item.relationId)).payload;
            item.text =
              fact.text?.trim() &&
              !fact.audit?.some((entry) => entry.admin && entry.kind === fact.status) &&
              ['revoked', 'corrected'].includes(fact.status)
                ? `Deine Aussage wurde geändert: ${memoryStore.factText(fact)}`
                : '';
          } else if (item.confirmation) {
            const fact = (await memoryStore.get(ctx, p, item.relationId)).payload;
            item.text =
              memoryStore.active(fact) && fact.text?.trim()
                ? `Hab ich festgehalten: ${fact.text}`
                : '';
          } else item.text = await memoryStore.relationNotice(ctx, p, item.relationId, p.actorId);
          return Boolean(item.text);
        }
        if (item.kind === 'proposal') {
          // Apply the same recipient predicate as resolveProposal, using its persisted association.
          const agentService = this.broker.getLocalService('shared-service-agent');
          if (!agentService) return false;
          const doc = await agentService.readDocument(p.tenantId);
          const agent = agentService
            .resolvedAgents(doc.agents)
            .find((row) => row.agentId === item.agentId && row.functionId === item.functionId);
          const proposal = agent?.proposals.find((row) => row.ref === item.objectRef);
          if (!proposal || proposal.outcome || !proposal.recipients.includes(p.actorId))
            return false;
          item.text = proposal.summary || '';
          item.internalReview = Boolean(proposal.internalReview);
          return Boolean(item.text);
        }
        if (item.kind === 'gap') return await this.canSeeGap(ctx, p, item);
        if (item.kind === 'signal') return await this.canSeeSignal(ctx, p, item);
        const explanation = await ctx.call('activation.explain', {
          tenantId: p.tenantId,
          functionId: item.functionId,
        });
        return (
          explanation.activations?.some(
            (row) => row.tenantId === p.tenantId && row.functionId === item.functionId
          ) || false
        );
      } catch {
        return false;
      }
    },
    async canSeeGap(ctx, p, item) {
      const agents = this.broker.getLocalService('shared-service-agent');
      if (!agents) return false;
      const doc = await agents.readDocument(p.tenantId);
      const agent = agents
        .resolvedAgents(doc.agents)
        .find((row) => row.agentId === item.agentId && row.functionId === item.functionId);
      const gap = agent?.gapLists?.find((row) => row.ref === item.objectRef);
      if (
        !gap ||
        gap.state !== 'open' ||
        gap.contentHash !== item.contentHash ||
        gap.ignoredHash === gap.contentHash ||
        !gap.recipients.includes(p.actorId)
      )
        return false;
      if (
        agents.gapRecipients &&
        !(await agents.gapRecipients(doc, agent, gap.context)).includes(p.actorId)
      )
        return false;
      for (const part of gap.parts)
        for (const objectRef of part.signalRefs)
          if (!(await this.canSeeSignal(ctx, p, { ...item, objectRef, context: gap.context })))
            return false;
      return gap.parts.length > 0;
    },
    async canSeeSignal(ctx, p, item) {
      const signals = this.broker.getLocalService('signals');
      if (!signals) return false;
      const entry = signals
        .catalogEntries(item.functionId)
        .find((row) => item.objectRef.startsWith(`${row.operationId}:`));
      if (!entry || (entry.classification === 'contextual' && !item.context)) return false;
      const doc = await signals.db.get(`signals:${p.tenantId}`);
      if (
        !doc.states.some(
          (row) => row.signalId === item.objectRef && row.contextKey === signalKey(item.context)
        )
      )
        return false;
      const operation = signals.operations.find((row) => row.operationId === entry.operationId);
      const fn = signals.model.functions.find((row) => row.functionId === item.functionId);
      assertReadObservation(
        operation,
        fn,
        ctx,
        operationInput(entry, item.context, p.tenantId),
        this.broker
      );
      const stateText = {
        warn: 'Ein fachlicher Warnhinweis liegt vor.',
        breach: 'Eine fachliche Grenze ist verletzt.',
        ok: 'Der zuvor gemeldete Befund ist wieder unauffällig.',
      };
      // Ground the text in the function's localized label; a context-free
      // standing signal without one stays out of chat (#846 D).
      const { functionDisplayLabel } = require('../src/function-display-label');
      const label = fn ? fn.displayLabel || functionDisplayLabel(fn) : '';
      const subject = label && label !== functionDisplayLabel({}) ? label : '';
      const state = stateText[item.state] || '';
      item.text = state && subject ? `${subject}: ${state}` : item.context ? state : '';
      if (!item.context) return entry.classification === 'standing';
      if (item.context.kind !== 'case') return false;
      const journal = this.broker.getLocalService('journal');
      return journal
        ? await journal.referenceVisible(ctx, p, { kind: 'case', id: item.context.ref })
        : false;
    },
    publicNotice(item) {
      return { ...item };
    },
    async present(ctx, p, doc) {
      const items = [];
      const context = ctx.meta.noticeTurnContext;
      const coverage = require('../src/function-coverage');
      const relevant = context
        ? new Set(coverage.mapSignals(context, this.model, coverage.configuration()).functionIds)
        : null;
      for (const item of eligibleNotices(doc, this.model))
        if (
          !(
            item.kind === 'memory' &&
            item.factIds?.some((id) => (ctx.params.currentFactIds || []).includes(id))
          ) &&
          (PERSONAL_KINDS.includes(item.kind) ||
            ctx.params.fullQueue ||
            !context ||
            (relevant.has(item.functionId) &&
              (!item.context?.ref || item.context.ref === context.caseId))) &&
          (await this.canSee(ctx, p, item))
        ) {
          const publicItem = this.publicNotice(item);
          if (item.kind === 'gap') {
            const doc = await this.broker
              .getLocalService('shared-service-agent')
              .readDocument(p.tenantId);
            const gap = doc.agents
              .flatMap((row) => row.gapLists || [])
              .find((row) => row.ref === item.objectRef);
            publicItem.labels = gap.labels;
            publicItem.text = (gap.labels || [])
              .filter(
                (label) => !/^[a-z][A-Za-z0-9_.-]*[A-Z_.-][A-Za-z0-9_.-]*$/.test(String(label))
              )
              .join('; ');
            publicItem.context = gap.context;
          }
          if (publicItem.context?.kind === 'case') {
            const store = this.broker.getLocalService('workbench')?.store;
            if (store?.caseDisplayRef) {
              const ref = await store.caseDisplayRef({
                tenantId: p.tenantId,
                caseId: publicItem.context.ref,
              });
              if (/^F-\d+$/u.test(ref) && publicItem.text)
                publicItem.text = `Fall ${ref}: ${publicItem.text}`;
            }
          }
          if (noticeText(publicItem, this.model)) items.push(publicItem);
          else {
            doc.audit ||= [];
            if (!doc.audit.some((entry) => entry.eventKey === item.eventKey)) {
              doc.audit.push({
                kind: 'notice_withheld',
                eventKey: item.eventKey,
                ref: item.ref,
                reason: 'internal_or_non_german_content',
                delivered: false,
                at: new Date().toISOString(),
              });
              doc.audit = doc.audit.slice(-this.settings.maxHistory);
              await this.save(doc);
            }
          }
        }
      return { items, preference: doc.preference, block: renderNoticeBlock(items, 0, this.model) };
    },
  },
};
