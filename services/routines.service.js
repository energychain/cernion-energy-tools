'use strict';

/**
 * Routines Service — configured recurring work ("heute für gestern").
 *
 * A person asks CET to do something every working day for the day before: a routine names an
 * approved Companion flow, a schedule, a window and an evaluation question. A routine waits for
 * approval (HITL kind `routine-approval`, tenant admin) before it runs; pausing stops it at once.
 * When a routine is due, this service records the run and emits `routines.due` with the window;
 * its own handler runs it (src/routine-run.js): source flow check, run case, companion job.
 * The routine's source must be a flow the companion has confirmed as only reading, both when it
 * is set up and on every run.
 *
 * Switch: ROUTINES_ENABLED=true starts the minute tick (default off). Persistence: PouchDB at
 * data/routines (ROUTINES_DB_PATH), doc prefix "rt:".
 *
 * Actions (internal, called by CET's own turns):
 *   create  — store a routine for the calling person and request approval
 *   list    — the routines of the caller's tenant
 *   get     — one routine of the caller's tenant
 *   pause   — stop a routine (owner or tenant admin)
 *   resume  — resume a paused routine (active again only if it was approved)
 *   tick    — run the due check once (used by the timer and tests)
 */

const crypto = require('node:crypto');
const { MoleculerClientError } = require('moleculer').Errors;
const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { normalizeRoutine, runWindow, dueRoutines } = require('../src/routines');
const { sourceFlow, runRoutine } = require('../src/routine-run');
const { evaluateRun } = require('../src/routine-evaluate');

const APPROVAL_KIND = 'routine-approval';
const APPROVER_ROLE = 'ROLE_TENANT_ADMIN';
const TICK_MS = 60 * 1000;

function enabled() {
  return String(process.env.ROUTINES_ENABLED || '').toLowerCase() === 'true';
}

function caller(ctx) {
  const auth = ctx.meta?.authUser || ctx.meta?.apiToken || null;
  const actorId = auth?.userId || null;
  const tenantId = auth?.tenantId || ctx.meta?.tenantId || null;
  if (auth?.tenantId && ctx.meta?.tenantId && auth.tenantId !== ctx.meta.tenantId)
    throw new MoleculerClientError('Tenant mismatch.', 403, 'TENANT_MISMATCH');
  if (!tenantId || !actorId)
    throw new MoleculerClientError('A token of a CET person is required.', 403, 'PERSON_REQUIRED');
  return {
    tenantId,
    actorId,
    roles: Array.isArray(auth?.roles) ? auth.roles : [],
    clearance: Array.isArray(auth?.clearance) ? auth.clearance : [],
  };
}

function notFound() {
  return new MoleculerClientError('Routine not found.', 404, 'ROUTINE_NOT_FOUND');
}

module.exports = {
  name: 'routines',

  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'ROUTINES_DB_PATH',
      defaultDbPath: './data/routines',
      indexes: [
        ['type', 'tenantId'],
        ['type', 'status'],
      ],
    }),
  ],

  settings: {
    clock: null,
  },

  actions: {
    create: {
      visibility: 'protected',
      params: { routine: { type: 'object' } },
      async handler(ctx) {
        const { tenantId, actorId, roles, clearance } = caller(ctx);
        const result = normalizeRoutine(ctx.params.routine, {
          tenantId,
          actorId,
          roles,
          clearance,
          id: `rt:${crypto.randomUUID()}`,
          now: this.now(),
        });
        if (result.errors)
          throw new MoleculerClientError(
            `Routine invalid: ${result.errors.join('; ')}`,
            422,
            'ROUTINE_INVALID',
            { errors: result.errors }
          );
        // Only a flow confirmed as only reading may become a routine's source (fail closed).
        const { reason } = await sourceFlow(this.broker, result.routine);
        if (reason)
          throw new MoleculerClientError(
            `Routine source not usable: ${reason}`,
            422,
            'ROUTINE_SOURCE_NOT_USABLE',
            { reason }
          );
        const saved = await this.save(result.routine);
        const itemId = await this.requestApproval(ctx, saved);
        return itemId ? this.save({ ...saved, hitlItemId: itemId }) : saved;
      },
    },

    list: {
      visibility: 'protected',
      async handler(ctx) {
        const { tenantId } = caller(ctx);
        const { docs } = await this.db.find({ selector: { type: 'routine', tenantId } });
        return docs.map((doc) => this.view(doc));
      },
    },

    get: {
      visibility: 'protected',
      params: { id: { type: 'string', max: 64 } },
      async handler(ctx) {
        const { tenantId } = caller(ctx);
        return this.view(await this.own(ctx.params.id, tenantId));
      },
    },

    pause: {
      visibility: 'protected',
      params: { id: { type: 'string', max: 64 } },
      async handler(ctx) {
        const routine = await this.changeable(ctx);
        if (routine.status === 'paused') return this.view(routine);
        return this.view(await this.save({ ...routine, status: 'paused' }));
      },
    },

    resume: {
      visibility: 'protected',
      params: { id: { type: 'string', max: 64 } },
      async handler(ctx) {
        const routine = await this.changeable(ctx);
        if (routine.status !== 'paused') return this.view(routine);
        const status = routine.approvedBy ? 'active' : 'pending_approval';
        return this.view(await this.save({ ...routine, status }));
      },
    },

    tick: {
      visibility: 'protected',
      async handler() {
        return this.runDue();
      },
    },
  },

  events: {
    'hitl.item.resolved': {
      handler(ctx) {
        return this.decide(ctx.params);
      },
    },
    'routines.due': {
      handler(ctx) {
        return this.run(ctx.params).catch((error) =>
          this.logger.warn(`Routine run failed: ${error.message}`)
        );
      },
    },
    'companion.job.closed': {
      handler(ctx) {
        return this.evaluate(ctx.params).catch((error) =>
          this.logger.warn(`Routine evaluation failed: ${error.message}`)
        );
      },
    },
  },

  methods: {
    now() {
      return this.settings.clock ? this.settings.clock() : new Date();
    },

    view(routine) {
      const { _rev, ...rest } = routine;
      return { ...rest, id: routine._id };
    },

    async save(routine) {
      const doc = { ...routine, updatedAt: this.now().toISOString() };
      const { rev } = await this.db.put(doc);
      return { ...doc, _rev: rev };
    },

    async own(id, tenantId) {
      let routine;
      try {
        routine = await this.db.get(id);
      } catch {
        throw notFound();
      }
      if (routine.type !== 'routine' || routine.tenantId !== tenantId) throw notFound();
      return routine;
    },

    // The owner or a tenant admin may pause and resume a routine.
    async changeable(ctx) {
      const { tenantId, actorId, roles } = caller(ctx);
      const routine = await this.own(ctx.params.id, tenantId);
      if (routine.ownerId !== actorId && !roles.includes(APPROVER_ROLE))
        throw new MoleculerClientError(
          'Only the owner or a tenant admin may change this routine.',
          403,
          'ROUTINE_FORBIDDEN'
        );
      return routine;
    },

    // Approval as a HITL item for the tenant admin; without the HITL service the routine waits.
    async requestApproval(ctx, routine) {
      try {
        const created = await ctx.call(
          'hitl.create',
          {
            kind: APPROVAL_KIND,
            governance: true,
            originService: 'routines',
            originAction: 'create',
            severity: 'info',
            responsibleRole: APPROVER_ROLE,
            payload: {
              routineId: routine._id,
              title: routine.title,
              schedule: routine.schedule,
              window: routine.window.kind,
              flowId: routine.source.flowId,
              question: routine.evaluation.question.slice(0, 300),
              mode: routine.outcome.mode,
            },
          },
          { meta: { tenantId: routine.tenantId } }
        );
        return created?.item?.id || null;
      } catch (error) {
        this.logger.warn(`Routine approval request failed: ${error.message}`);
        return null;
      }
    },

    // Only the resolution of the very item requested for this routine, in its tenant, by a person
    // with the approving role, decides.
    async decide(event) {
      if (event?.kind !== APPROVAL_KIND || !event.itemId || !event.tenantId || !event.resolvedBy)
        return null;
      const roles = Array.isArray(event.resolverRoles) ? event.resolverRoles : [];
      if (!roles.includes(APPROVER_ROLE)) {
        this.logger.warn('Routine decision without the approving role ignored');
        return null;
      }
      const id = event.payload?.routineId;
      if (!id) return null;
      let routine;
      try {
        routine = await this.own(id, event.tenantId);
      } catch {
        return null;
      }
      if (routine.status !== 'pending_approval' || routine.hitlItemId !== event.itemId) return null;
      const approved = event.status === 'approved';
      return this.save({
        ...routine,
        status: approved ? 'active' : 'rejected',
        ...(approved ? { approvedBy: event.resolvedBy, approvedAt: this.now().toISOString() } : {}),
      });
    },

    // One run of a due routine; the outcome stays on the routine for the next look.
    async run({ routineId, tenantId, window }) {
      let routine;
      try {
        routine = await this.own(routineId, tenantId);
      } catch {
        return null;
      }
      if (routine.status !== 'active') return null;
      const result = await runRoutine(this.broker, routine, window, this.logger);
      const fresh = await this.own(routineId, tenantId);
      await this.save({
        ...fresh,
        lastOutcome: { window: window.from, at: this.now().toISOString(), ...result },
      });
      return result;
    },

    // The routine whose last run started this very job, in its tenant, for its owner and case.
    async runOf(event) {
      if (!event?.jobId || !event.tenantId || !event.caseId) return null;
      const { docs } = await this.db.find({
        selector: { type: 'routine', tenantId: event.tenantId, 'lastOutcome.jobId': event.jobId },
      });
      return (
        docs.find(
          (routine) =>
            routine.lastOutcome.caseId === event.caseId &&
            routine.ownerId === event.actorId &&
            !routine.lastOutcome.evaluation
        ) || null
      );
    },

    // Evaluates a run once its companion job has ended; the result stays on the routine.
    async evaluate(event) {
      const routine = await this.runOf(event);
      if (!routine) return null;
      const result = await evaluateRun(
        this.broker,
        routine,
        { ...event, window: routine.lastOutcome.window },
        this.logger
      );
      const fresh = await this.own(routine._id, routine.tenantId);
      if (fresh.lastOutcome?.jobId !== event.jobId) return result;
      await this.save({
        ...fresh,
        lastOutcome: {
          ...fresh.lastOutcome,
          evaluation: result.evaluation,
          evaluatedAt: this.now().toISOString(),
          ...(result.groups ? { groups: result.groups } : {}),
          ...(result.datasetIds ? { datasetIds: result.datasetIds } : {}),
        },
      });
      return result;
    },

    // Records each due routine's run and hands it on with its window.
    async runDue() {
      const now = this.now();
      const { docs } = await this.db.find({ selector: { type: 'routine', status: 'active' } });
      const due = dueRoutines(docs, now);
      for (const routine of due) {
        const window = runWindow(routine, now);
        await this.save({ ...routine, lastRunAt: now.toISOString(), lastWindow: window.from });
        this.broker.emit('routines.due', {
          routineId: routine._id,
          tenantId: routine.tenantId,
          ownerId: routine.ownerId,
          window,
        });
      }
      return { due: due.length };
    },
  },

  started() {
    if (!enabled()) return;
    this.tickTimer = setInterval(() => {
      this.runDue().catch((error) => this.logger.warn(`Routine tick failed: ${error.message}`));
    }, TICK_MS);
    this.tickTimer.unref?.();
  },

  stopped() {
    if (this.tickTimer) clearInterval(this.tickTimer);
  },
};
