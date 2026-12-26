'use strict';

// Self-improvement register (#1010). Step 1: failure signals are observed and kept. Step 2:
// similar signals become a FailureCase with a proposed level; nothing is fixed or published yet.
// Signals and cases hold no message text, only reason codes, sources and function ids, so they
// can later be anonymized without ever holding chat content.
const { randomUUID } = require('node:crypto');
const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { principal, deny } = require('../src/domain-router-policy');
const { KINDS } = require('../src/failure-signals');
const { questionExcerpt } = require('../src/shared-service-notices');
const cases = require('../src/failure-cases');

const RETENTION_MS = Number(process.env.FAILURE_SIGNAL_RETENTION_DAYS || 90) * 24 * 3600 * 1000;
const PRUNE_INTERVAL_MS = 6 * 3600 * 1000;
// Consecutive turns of one conversation before a repetition or a clarification loop is a signal.
const REPEAT_TURNS = 2;
const CLARIFICATION_TURNS = 3;
const TRAIL_TTL_MS = 24 * 3600 * 1000;
// Corrections that only set attention or close an item are no failure of CET.
const NON_FAILURE_TARGETS = new Set(['agent', 'gap']);
const DEGRADED_LIFECYCLES = new Set(['degraded', 'retired']);
// Bundling: signals of one key count within this window; an open case without new signals for
// STALE_MS becomes stale. Classification calls are capped per tenant and day.
const CASE_WINDOW_MS = 7 * 24 * 3600 * 1000;
const STALE_MS = 30 * 24 * 3600 * 1000;
const CLASSIFY_PER_DAY = Number(process.env.FAILURE_CASE_CLASSIFY_PER_DAY || 20);
const TERMINAL = new Set(['resolved_runtime', 'merged', 'rejected', 'stale']);
const RESOLVED = new Set(['resolved_runtime', 'merged', 'rejected']);
// Level B (step 3): shadow replays after new tenant data, capped per tenant and day and per case.
const REPLAYS_PER_DAY = Number(process.env.FAILURE_CASE_REPLAYS_PER_DAY || 10);
const REPLAYS_PER_EVENT = 3;
const REPLAY_ATTEMPTS = 3;
// Step 4: only catalog and code cases may ever leave the tenant, and only through the gate.
const PUBLISHABLE_LEVELS = new Set(['C', 'D']);
const ANONYMIZE_PER_DAY = Number(process.env.FAILURE_CASE_ANONYMIZE_PER_DAY || 10);
const BUNDLE_ATTEMPTS = 4;

const short = (value, max = 200) =>
  typeof value === 'string' && value ? value.slice(0, max) : undefined;
const admin = (p) => {
  if (!p.roles.some((role) => ['ROLE_ADMIN', 'ROLE_TENANT_ADMIN'].includes(role)))
    deny('Admin role required');
};
const prefix = (tenantId) => `fs:${encodeURIComponent(tenantId)}:`;
const bundleId = (tenantId, key) =>
  `case:${encodeURIComponent(tenantId)}:${encodeURIComponent(key)}`;
const trailId = (tenantId, conversationId) =>
  `trail:${encodeURIComponent(tenantId)}:${encodeURIComponent(conversationId)}`;

// The bundle a signal belongs to: the open one, or a new one once the window has passed.
function bundleBase(existing, signal, { _id, key }) {
  const expired =
    existing &&
    !existing.caseId &&
    Date.parse(signal.at) - Date.parse(existing.lastSignalAt) > CASE_WINDOW_MS;
  if (existing && !expired) return existing;
  return {
    _id,
    ...(existing ? { _rev: existing._rev } : {}),
    type: 'failure_case',
    tenantId: signal.tenantId,
    kind: signal.kind,
    dedupKey: key,
    createdAt: signal.at,
  };
}
// Opens a due bundle as a case, or reopens a fixed or stale case that fails again (never a
// duplicate); `changed` tells whether either happened.
function advanceCase(merged, signal, thresholds) {
  let doc = merged;
  let changed = false;
  if (!doc.caseId && doc.count >= cases.threshold(doc.kind, thresholds)) {
    doc = {
      ...doc,
      caseId: randomUUID(),
      status: 'open',
      level: cases.PRIOR_LEVEL[doc.kind] || 'C',
      levelReason: 'Vorschlag nach Signalart; Einstufung ausstehend.',
      summary: cases.readable(doc),
      reproduction: { steps: doc.steps, observed: cases.observed(doc), expected: '' },
      anonymization: { state: 'pending', checks: [] },
      refs: {},
      openedAt: signal.at,
    };
    changed = true;
  } else if (doc.caseId && TERMINAL.has(doc.status)) {
    doc = { ...doc, status: 'open', reopenedAt: signal.at };
    changed = true;
  }
  if (doc.caseId)
    doc.reproduction = { ...doc.reproduction, steps: doc.steps, observed: cases.observed(doc) };
  return { doc, changed };
}
// Unanswered turns and open questions in a row; a trail past its lifetime starts again.
function trailCounts(existing, outcome, now) {
  const fresh = existing && now - Date.parse(existing.at) < TRAIL_TTL_MS;
  const next = (failed, before) => {
    if (!failed) return 0;
    return fresh ? before + 1 : 1;
  };
  return {
    unanswered: next(outcome.unanswered, existing?.unanswered),
    clarifications: next(outcome.openQuestions, existing?.clarifications),
  };
}
function askedIn(question, asker) {
  if (!question) return {};
  if (!asker?.actorId) return { lastQuestion: question };
  return {
    lastQuestion: question,
    lastAsker: { actorId: asker.actorId, askedAt: asker.askedAt },
  };
}

module.exports = {
  name: 'failure-signals',
  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'FAILURE_SIGNALS_DB_PATH',
      defaultDbPath: './data/failure-signals',
    }),
  ],
  actions: {
    list: {
      rest: 'GET /signals',
      openapi: {
        summary: 'List failure signals of the tenant (admin)',
        tags: ['Self-improvement'],
        parameters: [
          { in: 'query', name: 'kind', schema: { type: 'string' } },
          { in: 'query', name: 'since', schema: { type: 'string' } },
          { in: 'query', name: 'limit', schema: { type: 'number' } },
        ],
      },
      params: {
        kind: { type: 'enum', values: KINDS, optional: true },
        since: { type: 'string', optional: true, max: 40 },
        limit: { type: 'number', integer: true, min: 1, max: 500, optional: true, default: 100 },
      },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        admin(p);
        return (await this.signals(p.tenantId, ctx.params.since))
          .filter((signal) => !ctx.params.kind || signal.kind === ctx.params.kind)
          .slice(0, ctx.params.limit);
      },
    },
    summary: {
      rest: 'GET /summary',
      openapi: {
        summary: 'Failure signals and cases per kind, level and status',
        tags: ['Self-improvement'],
        parameters: [{ in: 'query', name: 'since', schema: { type: 'string' } }],
      },
      params: { since: { type: 'string', optional: true, max: 40 } },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        const since = ctx.params.since || new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
        const signals = await this.signals(p.tenantId, since);
        const overview = await this.caseOverview(p.tenantId, since);
        return {
          since,
          total: signals.length,
          byKind: Object.fromEntries(
            KINDS.map((kind) => [kind, signals.filter((signal) => signal.kind === kind).length])
          ),
          cases: { total: overview.total, byLevel: overview.byLevel, byStatus: overview.byStatus },
        };
      },
    },
    cases: {
      rest: 'GET /cases',
      openapi: {
        summary: 'List failure cases of the tenant (admin)',
        tags: ['Self-improvement'],
        parameters: [
          { in: 'query', name: 'status', schema: { type: 'string' } },
          { in: 'query', name: 'level', schema: { type: 'string' } },
          { in: 'query', name: 'limit', schema: { type: 'number' } },
        ],
      },
      params: {
        status: { type: 'enum', values: cases.STATUSES, optional: true },
        level: { type: 'enum', values: cases.LEVELS, optional: true },
        limit: { type: 'number', integer: true, min: 1, max: 200, optional: true, default: 50 },
      },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        admin(p);
        return (await this.caseDocs(p.tenantId))
          .filter((doc) => !ctx.params.status || doc.status === ctx.params.status)
          .filter((doc) => !ctx.params.level || doc.level === ctx.params.level)
          .sort((a, b) => String(b.lastSignalAt).localeCompare(String(a.lastSignalAt)))
          .slice(0, ctx.params.limit)
          .map((doc) => this.caseView(doc));
      },
    },
    // One selected case as scalar display facts (#1039). Read only: no classification, replay,
    // gate, journal, event or write; unknown and foreign cases are denied alike.
    case: {
      visibility: 'protected',
      params: { caseId: { type: 'string', min: 1, max: 100 } },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        admin(p);
        const doc = (await this.caseDocs(p.tenantId)).find(
          (item) => item.caseId === ctx.params.caseId
        );
        if (!doc) deny('Failure case not available');
        return cases.selectedCase(doc, { functionLabels: this.functionLabels(doc.functionIds) });
      },
    },
    // The only way out of the tenant (for the development agent, step 5): cases that passed the
    // anonymization gate, reduced to their rewritten draft and catalog references.
    publicCases: {
      visibility: 'protected',
      params: { tenantId: { type: 'string', min: 1, max: 200 } },
      async handler(ctx) {
        return (await this.caseDocs(ctx.params.tenantId))
          .filter(
            (doc) =>
              doc.status === 'open' &&
              PUBLISHABLE_LEVELS.has(doc.level) &&
              doc.anonymization?.state === 'passed' &&
              doc.publication
          )
          .map((doc) => ({
            caseId: doc.caseId,
            kind: doc.kind,
            level: doc.level,
            functionIds: doc.functionIds || [],
            publication: doc.publication,
          }));
      },
    },
    // Step 8: metrics per period (counts only, no case content).
    metrics: {
      rest: 'GET /metrics',
      openapi: {
        summary: 'Self-improvement metrics per period: cases, levels, fixes without code',
        tags: ['Self-improvement'],
        parameters: [{ in: 'query', name: 'since', schema: { type: 'string' } }],
      },
      params: { since: { type: 'string', optional: true, max: 40 } },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        const since = ctx.params.since || new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
        const signals = await this.signals(p.tenantId, since);
        const docs = (await this.caseDocs(p.tenantId)).filter(
          (doc) => String(doc.openedAt) >= since || String(doc.resolvedAt || '') >= since
        );
        const count = (predicate) => docs.filter(predicate).length;
        const share = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 1000 : null);
        const runtime = count((doc) => doc.status === 'resolved_runtime');
        const merged = count((doc) => doc.status === 'merged');
        return {
          since,
          signals: signals.length,
          cases: docs.length,
          byLevel: Object.fromEntries(
            cases.LEVELS.map((level) => [level, count((doc) => doc.level === level)])
          ),
          levelShare: Object.fromEntries(
            cases.LEVELS.map((level) => [
              level,
              share(
                count((doc) => doc.level === level),
                docs.length
              ),
            ])
          ),
          byStatus: Object.fromEntries(
            cases.STATUSES.map((status) => [status, count((doc) => doc.status === status)])
          ),
          fixedWithoutCode: runtime,
          fixedWithoutCodeShare: share(runtime, runtime + merged),
          anonymization: {
            passed: count((doc) => doc.anonymization?.state === 'passed'),
            failed: count((doc) => doc.anonymization?.state === 'failed'),
          },
          // Filled by change proposals (steps 6 and 7); null until they exist.
          netRemovedGates: null,
          netRemovedRegex: null,
        };
      },
    },
    // Internal (protected): kind, reason and source types of the tenant's signals in [from, to),
    // oldest first, without conversation, turn, function or source references; read by the weekly
    // self-diagnosis (src/self-diagnosis.js). `turn` is a number valid only within this answer
    // (1, 2, ...): it groups the signals of one turn without naming the turn; a signal recorded
    // outside a turn has none.
    window: {
      visibility: 'protected',
      params: {
        tenantId: { type: 'string', min: 1, max: 200 },
        from: { type: 'string', max: 40 },
        to: { type: 'string', max: 40 },
      },
      async handler(ctx) {
        const { tenantId, from, to } = ctx.params;
        const turns = new Map();
        const turnOf = (ref) => {
          if (!ref) return {};
          if (!turns.has(ref)) turns.set(ref, turns.size + 1);
          return { turn: turns.get(ref) };
        };
        return (await this.signals(tenantId, from))
          .filter((signal) => String(signal.at) < to)
          .reverse()
          .map((signal) => ({
            at: signal.at,
            kind: signal.kind,
            ...(signal.reason ? { reason: signal.reason } : {}),
            ...turnOf(signal.turnRef),
            sources: (signal.sources || []).map((item) => item?.source).filter(Boolean),
          }));
      },
    },
    // Internal: later steps (runtime fixes, issues, PRs) move cases through this.
    setCaseStatus: {
      visibility: 'protected',
      params: {
        tenantId: { type: 'string', min: 1, max: 200 },
        caseId: { type: 'string', min: 1, max: 100 },
        status: { type: 'enum', values: cases.STATUSES },
        refs: { type: 'object', optional: true },
      },
      async handler(ctx) {
        const doc = (await this.caseDocs(ctx.params.tenantId)).find(
          (item) => item.caseId === ctx.params.caseId
        );
        if (!doc) deny('Unknown failure case');
        const refs = Object.fromEntries(
          Object.entries(ctx.params.refs || {})
            .filter(([key, value]) => ['skillId', 'issue', 'pr'].includes(key) && value != null)
            .map(([key, value]) => [key, String(value).slice(0, 200)])
        );
        const next = {
          ...doc,
          status: ctx.params.status,
          refs: { ...(doc.refs || {}), ...refs },
          updatedAt: new Date().toISOString(),
        };
        await this.db.put(next);
        await this.caseChanged(next);
        return this.caseView(next);
      },
    },
    // Internal entry for sources outside a turn (replay and harness runs, later steps).
    record: {
      visibility: 'protected',
      params: {
        tenantId: { type: 'string', min: 1, max: 200 },
        kind: { type: 'enum', values: KINDS },
        conversationId: { type: 'string', optional: true, max: 200 },
        turnRef: { type: 'string', optional: true, max: 120 },
        functionIds: { type: 'array', items: 'string', optional: true, max: 10 },
        sources: { type: 'array', optional: true, max: 10 },
        reason: { type: 'string', optional: true, max: 120 },
      },
      handler(ctx) {
        return this.record(ctx.params);
      },
    },
  },
  events: {
    'shared-service.correction.v1': {
      async handler(ctx) {
        const event = ctx.params || {};
        if (!event.tenantId || NON_FAILURE_TARGETS.has(event.target)) return;
        if (String(event.ref || '').startsWith('undo-')) return;
        await this.record({
          tenantId: event.tenantId,
          kind: 'user_correction',
          functionIds: [event.correction?.functionId || event.functionId].filter(Boolean),
          sources: [{ source: short(event.target, 80) || 'unknown' }],
          reason: short(event.correction?.kind, 120),
          origin: short(event.correctionId, 200),
        });
      },
    },
    // Level A (step 3): skill learning (#889) already redesigns a degraded skill and validates the
    // draft against the project evidence before activation; that validation is the replay. A
    // retired skill is the fix itself. Either outcome resolves the cases naming the skill.
    'project.skill.lifecycle.v1': {
      async handler(ctx) {
        const event = ctx.params || {};
        if (!event.tenantId || !event.skillId) return;
        if (DEGRADED_LIFECYCLES.has(event.lifecycle)) {
          if (event.lifecycle === 'retired' && (await this.skillResolved(event))) return;
          await this.record({
            tenantId: event.tenantId,
            kind: 'skill_degraded',
            sources: [
              {
                source: 'projectSkill',
                name: short(event.skillId, 120),
                ref: short(event.projectId, 200),
              },
            ],
            reason: short(event.reason, 120),
          });
          if (event.lifecycle === 'retired')
            await this.resolveSkillCases(ctx, event, [event.skillId], 'skill_retired');
        } else if (event.lifecycle === 'active' && event.derivedFrom?.length)
          await this.resolveSkillCases(ctx, event, event.derivedFrom, 'skill_redesigned');
      },
    },
  },
  created() {
    this.inflight = new Set();
    this.classifying = new Map();
    this.classifyBudget = new Map();
    this.replayBudget = new Map();
    this.anonymizeBudget = new Map();
  },
  started() {
    this.pruneTimer = setInterval(() => {
      this.prune().catch((error) => this.logger.warn('Failure signal retention deferred', error));
    }, PRUNE_INTERVAL_MS);
    this.pruneTimer.unref();
  },
  async stopped() {
    clearInterval(this.pruneTimer);
    await this.idle();
  },
  methods: {
    async record(input, { question, asker } = {}) {
      const at = new Date().toISOString();
      const signal = {
        _id: `${prefix(input.tenantId)}${at}:${randomUUID()}`,
        type: 'failure_signal',
        signalId: randomUUID(),
        tenantId: input.tenantId,
        kind: input.kind,
        ...(input.conversationId ? { conversationId: input.conversationId } : {}),
        ...(input.turnRef ? { turnRef: input.turnRef } : {}),
        functionIds: (input.functionIds || []).filter((id) => typeof id === 'string').slice(0, 10),
        sources: (input.sources || [])
          .map((item) => ({
            source: short(item?.source, 80),
            name: short(item?.name, 120),
            ref: short(item?.ref, 200),
          }))
          .filter((item) => item.source)
          .slice(0, 10),
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.streak ? { streak: input.streak } : {}),
        ...(input.origin ? { origin: input.origin } : {}),
        at,
      };
      await this.db.put(signal);
      const view = this.view(signal);
      await this.broker.emit('self-improvement.signal.v1', view);
      await this.bundle(view, question, asker).catch((error) =>
        this.logger.warn('Failure signal not bundled', error.message)
      );
      return view;
    },
    // Merge a signal into the bundle of its key; at the threshold the bundle becomes a case.
    async bundle(signal, question, asker) {
      const key = cases.dedupKey(signal);
      const _id = bundleId(signal.tenantId, key);
      for (let attempt = 0; attempt < BUNDLE_ATTEMPTS; attempt++) {
        const existing = await this.db.get(_id).catch(() => null);
        const base = bundleBase(existing, signal, { _id, key });
        const { doc, changed } = advanceCase(
          cases.merge(base, signal),
          signal,
          this.settings.caseThresholds
        );
        try {
          const { rev } = await this.db.put(doc);
          doc._rev = rev;
        } catch (error) {
          if (error.status === 409) continue;
          throw error;
        }
        if (question) await this.rememberQuestion(doc, signal, question, asker);
        if (changed) {
          await this.caseChanged(doc);
          const classified = this.classifyCase(doc.tenantId, _id);
          // A same-turn replay waits for the level; anonymization stays off its path.
          this.classifying.set(
            _id,
            classified.catch(() => null)
          );
          this.track(
            classified
              .then(() => this.anonymizeCase(doc.tenantId, _id))
              .finally(() => this.classifying.delete(_id))
          );
        }
        return doc;
      }
      throw new Error('Failure case update conflicted');
    },
    // Per tenant and day; resets on restart, which only ever allows fewer calls than intended.
    takeBudget(budget, tenantId, limit) {
      const key = `${tenantId}\u0000${new Date().toISOString().slice(0, 10)}`;
      const used = budget.get(key) || 0;
      if (used >= limit) return false;
      if (budget.size > 1000) budget.clear();
      budget.set(key, used + 1);
      return true;
    },
    // The latest failed question of a bundle, tenant-internal, only for its shadow replay; with
    // the person who asked it, who alone learns of a passed replay (Mitdenken 3.1).
    async rememberQuestion(doc, signal, question, asker) {
      const _id = `replay:${doc._id}`;
      const existing = await this.db.get(_id).catch(() => null);
      await this.db
        .put({
          _id,
          ...(existing ? { _rev: existing._rev } : {}),
          type: 'failure_replay_question',
          tenantId: doc.tenantId,
          question,
          // The replay reads with the conversation scope of the failed turn, like the turn did.
          ...(signal.conversationId ? { conversationId: signal.conversationId } : {}),
          ...(asker?.actorId
            ? {
                actorId: asker.actorId,
                principal: {
                  roles: [...(asker.principal?.roles || [])],
                  clearance: [...(asker.principal?.clearance || [])],
                },
                askedAt: asker.askedAt || signal.at,
              }
            : {}),
          at: signal.at,
        })
        .catch((error) => {
          if (error.status !== 409) throw error;
        });
    },
    async forgetQuestion(doc) {
      const existing = await this.db.get(`replay:${doc._id}`).catch(() => null);
      if (existing) await this.db.remove(existing).catch(() => {});
    },
    // New tenant facts: open level-B cases replay their question; a pass needs an answer that
    // came about and uses one of the new facts as evidence.
    // A case of the same turn qualifies only when its stored question is an earlier one: a
    // rejection followed by the right fact replays the rejected question, never this turn's own.
    async dataArrived(
      ctx,
      tenantId,
      factIds,
      since,
      { sameTurn = [], question, conversationId } = {}
    ) {
      const current = new Set(sameTurn);
      const candidates = (await this.caseDocs(tenantId)).filter(
        (doc) =>
          doc.status === 'open' &&
          doc.level === 'B' &&
          (doc.runtime?.attempts || 0) < REPLAY_ATTEMPTS &&
          (!since || String(doc.lastSignalAt) < since || current.has(doc._id))
      );
      // The replay budget goes first to cases of this conversation, then to the newest; in a
      // long-used tenant older open cases must not take it from the one the new facts address.
      const questions = new Map();
      for (const doc of candidates)
        questions.set(doc._id, await this.db.get(`replay:${doc._id}`).catch(() => null));
      const here = (doc) =>
        Boolean(conversationId) && questions.get(doc._id)?.conversationId === conversationId;
      const ranked = candidates
        .filter((doc) => questions.get(doc._id)?.question)
        .sort(
          (a, b) =>
            Number(here(b)) - Number(here(a)) ||
            String(b.lastSignalAt || '').localeCompare(String(a.lastSignalAt || ''))
        );
      const results = [];
      for (const doc of ranked.slice(0, REPLAYS_PER_EVENT)) {
        const stored = questions.get(doc._id);
        if (current.has(doc._id) && stored.question === question) continue;
        // The person's own correction resolving a case of this conversation is not limited by
        // the tenant's daily replay budget; per event and per case the limits still apply.
        if (!here(doc) && !this.takeBudget(this.replayBudget, tenantId, REPLAYS_PER_DAY)) {
          this.logger.info('Failure case replay skipped', { reason: 'daily_budget', tenantId });
          break;
        }
        const replay = await require('../src/failure-replay')
          .shadowReplay(ctx, {
            tenantId,
            question: stored.question,
            conversationId: stored.conversationId,
            newFactIds: factIds,
          })
          .catch((error) => ({
            passed: false,
            answered: false,
            error: String(error.type || error.name || 'replay_failed').slice(0, 80),
            at: new Date().toISOString(),
          }));
        const next = await this.storeReplay(doc._id, replay);
        // Names the outcome only: no question, answer or fact text.
        this.logger.info('Failure case replay', {
          tenantId,
          caseId: next?.caseId,
          sameConversation: here(doc),
          passed: Boolean(replay.passed),
          answered: Boolean(replay.answered),
          usedFacts: (replay.usedFacts || []).length,
          ...(replay.error ? { error: replay.error } : {}),
        });
        await this.caseChanged(next);
        if (replay.passed) {
          await this.announceReplay(next, stored, replay);
          await this.forgetQuestion(next);
          await this.journalResolution(ctx, next, {
            action: 'tenant_data_replay',
            summary:
              'Selbst erkannter Fehlerfall zur Laufzeit behoben: neue Tenant-Angaben, Wiederholungslauf bestanden.',
            refs: [{ kind: 'failureCase', id: next.caseId }],
          });
        }
        results.push(this.caseView(next));
      }
      return results;
    },
    // Mitdenken 3.1: the person who asked learns at their next turn that the question can now be
    // answered. Only their own question is quoted; the replay's answer is never passed on, since
    // the replay ran with the context of whoever supplied the new facts. The asker is only told
    // when their clearance at asking covers the sensitivity of the facts the answer used, so the
    // notice does not reveal that restricted knowledge exists. Never breaks the replay.
    async announceReplay(doc, stored, replay = {}) {
      if (!stored?.actorId || !doc?.caseId || !this.broker.getLocalService('notices')) return;
      const clearance = stored.principal?.clearance || [];
      if (!(replay.usedFlags || []).every((flag) => clearance.includes(flag))) return;
      try {
        await this.broker.call('notices.enqueueReplay', {
          tenantId: stored.tenantId,
          actorId: stored.actorId,
          caseId: doc.caseId,
          askedAt: stored.askedAt || stored.at,
          excerpt: questionExcerpt(stored.question),
          clearance,
        });
      } catch (error) {
        this.logger.warn('Replay notice not queued', { errorClass: error.type || error.name });
      }
    },
    // Records one replay attempt; a passed replay resolves the case at runtime.
    async storeReplay(_id, replay) {
      for (let attempt = 0; attempt < BUNDLE_ATTEMPTS; attempt++) {
        const latest = await this.db.get(_id);
        const next = {
          ...latest,
          runtime: {
            ...(latest.runtime || {}),
            level: 'B',
            action: 'tenant_data_replay',
            attempts: (latest.runtime?.attempts || 0) + 1,
            replay: { kind: 'shadow_replay', ...replay },
          },
          ...(replay.passed ? { status: 'resolved_runtime', resolvedAt: replay.at } : {}),
        };
        try {
          await this.db.put(next);
          return next;
        } catch (error) {
          if (error.status !== 409 || attempt === BUNDLE_ATTEMPTS - 1) throw error;
        }
      }
      return null;
    },
    async classifyCase(tenantId, _id) {
      if (!this.takeBudget(this.classifyBudget, tenantId, CLASSIFY_PER_DAY)) return null;
      const current = await this.db.get(_id);
      const proposal = await cases.classify(current, {
        tenantId,
        broker: this.broker,
        functionLabels: this.functionLabels(current.functionIds),
      });
      for (let attempt = 0; attempt < BUNDLE_ATTEMPTS; attempt++) {
        const latest = await this.db.get(_id);
        const next = {
          ...latest,
          level: proposal.level,
          levelReason: proposal.levelReason,
          summary: proposal.summary || latest.summary,
          hypothesis: proposal.hypothesis,
          classifiedBy: proposal.classifiedBy,
          reproduction: { ...latest.reproduction, expected: proposal.expected },
          classifiedAt: new Date().toISOString(),
        };
        try {
          await this.db.put(next);
          await this.caseChanged(next);
          return next;
        } catch (error) {
          if (error.status !== 409) throw error;
        }
      }
      return null;
    },
    functionLabels(ids = []) {
      if (!ids.length) return {};
      const wanted = new Set(ids);
      return Object.fromEntries(
        require('../src/function-model')
          .getFunctionModel()
          .functions.filter((fn) => wanted.has(fn.functionId))
          .map((fn) => [fn.functionId, fn.label])
      );
    },
    track(promise) {
      const tracked = promise
        .catch((error) => this.logger.warn('Failure case not classified', error.message))
        .finally(() => this.inflight.delete(tracked));
      this.inflight.add(tracked);
    },
    // Resolves once pending classifications have finished (tests, orderly shutdown).
    async idle() {
      while (this.inflight.size) await Promise.all([...this.inflight]);
    },
    async skillResolved(event) {
      return (await this.caseDocs(event.tenantId)).some(
        (doc) => doc.status === 'resolved_runtime' && doc.refs?.skillId === event.skillId
      );
    },
    // Resolve open cases that name one of the skills; the journal records the provenance.
    async resolveSkillCases(ctx, event, skillIds, action) {
      const ids = new Set(skillIds);
      const resolved = [];
      const open = (await this.caseDocs(event.tenantId)).filter(
        (doc) =>
          !RESOLVED.has(doc.status) &&
          doc.sources?.some((item) => item.source === 'projectSkill' && ids.has(item.name))
      );
      for (const candidate of open) {
        const at = new Date().toISOString();
        let next;
        for (let attempt = 0; attempt < BUNDLE_ATTEMPTS; attempt++) {
          const latest = await this.db.get(candidate._id);
          next = {
            ...latest,
            status: 'resolved_runtime',
            resolvedAt: at,
            refs: { ...(latest.refs || {}), skillId: event.skillId },
            runtime: {
              level: 'A',
              action,
              replay:
                action === 'skill_redesigned'
                  ? { kind: 'skill_validation', passed: true, at }
                  : { kind: 'none', passed: true, at },
            },
          };
          try {
            await this.db.put(next);
            break;
          } catch (error) {
            if (error.status !== 409 || attempt === BUNDLE_ATTEMPTS - 1) throw error;
          }
        }
        await this.caseChanged(next);
        await this.forgetQuestion(next);
        await this.journalResolution(ctx, next, {
          action: `${action}-${event.skillId}`,
          summary:
            action === 'skill_redesigned'
              ? 'Selbst erkannter Fehlerfall zur Laufzeit behoben: Check neu entworfen und automatisch gegen die Akte geprüft.'
              : 'Selbst erkannter Fehlerfall zur Laufzeit behoben: Check zurückgezogen.',
          refs: [
            { kind: 'failureCase', id: next.caseId },
            { kind: 'projectSkill', id: event.skillId, projectId: event.projectId },
          ],
          fallbackCapability: 'project_skill_learning',
        });
        resolved.push(this.caseView(next));
      }
      return resolved;
    },
    async journalResolution(ctx, doc, { action, summary, refs, fallbackCapability }) {
      if (!this.broker.getLocalService('journal')) return;
      const model = require('../src/function-model').getFunctionModel();
      const known = new Set(model.functions.map((fn) => fn.functionId));
      const functionId =
        (doc.functionIds || []).find((id) => known.has(id)) ||
        (fallbackCapability &&
          model.functions.find((fn) => fn.capabilities?.includes(fallbackCapability))?.functionId);
      if (!functionId) return;
      try {
        await ctx.call('journal.append', {
          entryId: `failure-case-${doc.caseId}-${action}`.slice(0, 256),
          functionId,
          kind: 'decided',
          summary: summary.slice(0, 280),
          refs,
        });
      } catch (error) {
        if (error.code !== 409 && error.status !== 409)
          this.logger.warn('Failure case resolution not journaled', error.message);
      }
    },
    caseChanged(doc) {
      return this.broker.emit('self-improvement.case.changed.v1', this.caseView(doc));
    },
    async caseDocs(tenantId) {
      const start = `case:${encodeURIComponent(tenantId)}:`;
      const result = await this.db.allDocs({
        include_docs: true,
        startkey: start,
        endkey: `${start}\uffff`,
      });
      return result.rows
        .map((row) => row.doc)
        .filter((doc) => doc.tenantId === tenantId && doc.type === 'failure_case' && doc.caseId);
    },
    // Counts and the latest cases, for the summary and the self-report (#700).
    async caseOverview(tenantId, since) {
      const docs = (await this.caseDocs(tenantId)).filter(
        (doc) => !since || String(doc.lastSignalAt) >= since || String(doc.openedAt) >= since
      );
      const count = (field, values) =>
        Object.fromEntries(
          values.map((value) => [value, docs.filter((doc) => doc[field] === value).length])
        );
      return {
        total: docs.length,
        byLevel: count('level', cases.LEVELS),
        byStatus: count('status', cases.STATUSES),
        latest: docs
          .sort((a, b) => String(b.lastSignalAt).localeCompare(String(a.lastSignalAt)))
          .slice(0, 5)
          .map((doc) => this.caseView(doc)),
      };
    },
    // Anonymization gate (step 4): a rewritten draft that passed both checks, or nothing.
    async anonymizeCase(tenantId, _id) {
      const current = await this.db.get(_id).catch(() => null);
      if (
        !current?.caseId ||
        current.status !== 'open' ||
        !PUBLISHABLE_LEVELS.has(current.level) ||
        (current.anonymization?.state && current.anonymization.state !== 'pending')
      )
        return null;
      if (!this.takeBudget(this.anonymizeBudget, tenantId, ANONYMIZE_PER_DAY)) return null;
      const stored = await this.db.get(`replay:${_id}`).catch(() => null);
      const result = await require('../src/failure-anonymization').anonymize({
        tenantId,
        broker: this.broker,
        question: stored?.question,
        caseInput: {
          kind: current.kind,
          level: current.level,
          count: current.count,
          reasons: current.reasons || [],
          functions: (current.functionIds || []).map((id) => ({
            id,
            label: this.functionLabels([id])[id],
          })),
          summary: current.summary,
          hypothesis: current.hypothesis,
          expected: current.reproduction?.expected,
        },
        // Everything tenant-specific the draft must not echo.
        originals: [
          current.summary,
          current.hypothesis,
          current.levelReason,
          tenantId,
          ...(current.sources || []).flatMap((item) => [item.name, item.ref]),
          ...(current.steps || []).flatMap((step) => [step.conversationId, step.turnRef]),
        ],
      });
      for (let attempt = 0; attempt < BUNDLE_ATTEMPTS; attempt++) {
        const latest = await this.db.get(_id);
        const next = {
          ...latest,
          anonymization: {
            state: result.state,
            checks: result.checks,
            reviewedAt: new Date().toISOString(),
          },
          ...(result.state === 'passed' ? { publication: result.draft } : {}),
        };
        if (result.state !== 'passed') delete next.publication;
        try {
          await this.db.put(next);
          await this.caseChanged(next);
          return next;
        } catch (error) {
          if (error.status !== 409) throw error;
        }
      }
      return null;
    },
    caseView(doc) {
      const { _id, _rev, type, steps, signals, ...rest } = doc;
      return { ...rest, signals: signals || [] };
    },
    // One turn: direct signals plus the conversation trail for repetitions and loops.
    async observeTurn({
      tenantId,
      conversationId,
      turnRef,
      outcome,
      question,
      asker,
      capturedFacts = [],
      replayCtx,
    }) {
      const started = new Date().toISOString();
      const base = { tenantId, conversationId, turnRef, functionIds: outcome.functionIds };
      // A rejection refers to the previous question; that one is what a replay has to answer.
      const earlier = conversationId
        ? await this.db.get(trailId(tenantId, conversationId)).catch(() => null)
        : null;
      const current = { question, asker: asker && { ...asker, askedAt: started } };
      const previous = this.previousQuestion(earlier, current.asker);
      const recorded = [];
      if (outcome.unanswered)
        recorded.push(
          await this.record({ ...base, kind: 'unanswered', reason: outcome.reason }, current)
        );
      if (outcome.disagreement)
        recorded.push(
          await this.record(
            { ...base, kind: 'user_correction', reason: 'answer_rejected' },
            previous || current
          )
        );
      if (outcome.timeouts.length)
        recorded.push(
          await this.record({ ...base, kind: 'source_timeout', sources: outcome.timeouts })
        );
      // New facts of this turn may fix level-B cases, including a rejection of this turn once
      // classified (shadow replay, off the answer path).
      if (capturedFacts.length && replayCtx) {
        const sameTurn = recorded.map((signal) =>
          bundleId(signal.tenantId, cases.dedupKey(signal))
        );
        const levels = sameTurn.map((id) => this.classifying.get(id)).filter(Boolean);
        this.track(
          Promise.all(levels).then(() =>
            this.dataArrived(replayCtx, tenantId, capturedFacts, started, {
              sameTurn,
              question,
              conversationId,
            })
          )
        );
      }
      if (!conversationId) return recorded;
      const trail = await this.updateTrail(
        tenantId,
        conversationId,
        outcome,
        (outcome.disagreement && previous) || current
      );
      if (outcome.unanswered && trail.unanswered === REPEAT_TURNS)
        recorded.push(
          await this.record(
            { ...base, kind: 'repeated_question', streak: trail.unanswered },
            current
          )
        );
      if (outcome.openQuestions && trail.clarifications === CLARIFICATION_TURNS)
        recorded.push(
          await this.record(
            { ...base, kind: 'clarification_loop', streak: trail.clarifications },
            current
          )
        );
      return recorded;
    },
    // The question a rejection refers to. Its asker is kept only when the same person rejects;
    // otherwise the question stays without an asker and no one is told of a passed replay.
    previousQuestion(earlier, asker) {
      if (!earlier?.lastQuestion || Date.now() - Date.parse(earlier.at) >= TRAIL_TTL_MS)
        return undefined;
      const same = asker && earlier.lastAsker?.actorId === asker.actorId;
      return {
        question: earlier.lastQuestion,
        asker: same ? { ...asker, askedAt: earlier.lastAsker.askedAt } : undefined,
      };
    },
    async updateTrail(tenantId, conversationId, outcome, { question, asker } = {}) {
      const _id = trailId(tenantId, conversationId);
      const now = Date.now();
      for (let attempt = 0; attempt < 3; attempt++) {
        const existing = await this.db.get(_id).catch(() => null);
        const trail = {
          _id,
          ...(existing ? { _rev: existing._rev } : {}),
          type: 'failure_signal_trail',
          tenantId,
          ...trailCounts(existing, outcome, now),
          ...askedIn(question, asker),
          at: new Date(now).toISOString(),
        };
        try {
          await this.db.put(trail);
          return trail;
        } catch (error) {
          if (error.status !== 409) throw error;
        }
      }
      return { unanswered: 0, clarifications: 0 };
    },
    async signals(tenantId, since) {
      const start = prefix(tenantId);
      const result = await this.db.allDocs({
        include_docs: true,
        startkey: since ? `${start}${since}` : start,
        endkey: `${start}￿`,
      });
      return result.rows
        .map((row) => row.doc)
        .filter((doc) => doc.tenantId === tenantId && doc.type === 'failure_signal')
        .map((doc) => this.view(doc))
        .reverse();
    },
    async prune() {
      const cutoff = new Date(Date.now() - RETENTION_MS).toISOString();
      const result = await this.db.allDocs({ include_docs: true });
      const expired = result.rows
        .map((row) => row.doc)
        .filter(
          (doc) =>
            ['failure_signal', 'failure_signal_trail'].includes(doc.type) &&
            String(doc.at) <
              (doc.type === 'failure_signal_trail'
                ? new Date(Date.now() - TRAIL_TTL_MS).toISOString()
                : cutoff)
        )
        .map((doc) => ({ ...doc, _deleted: true }));
      const now = Date.now();
      const old = (doc, ms) => now - Date.parse(doc.lastSignalAt) > ms;
      const bundles = result.rows
        .map((row) => row.doc)
        .filter((doc) => doc.type === 'failure_case')
        .flatMap((doc) => {
          // Pending bundles leave the window; quiet open cases become stale; old closed ones go.
          if (!doc.caseId) return old(doc, CASE_WINDOW_MS) ? [{ ...doc, _deleted: true }] : [];
          if (TERMINAL.has(doc.status))
            return old(doc, RETENTION_MS) ? [{ ...doc, _deleted: true }] : [];
          return old(doc, STALE_MS)
            ? [{ ...doc, status: 'stale', updatedAt: new Date(now).toISOString() }]
            : [];
        });
      // Stored replay questions go with their case, and never outlive the signal retention.
      const docs = result.rows.map((row) => row.doc);
      const live = new Set(
        docs
          .filter((doc) => doc.type === 'failure_case' && !RESOLVED.has(doc.status))
          .map((doc) => doc._id)
      );
      for (const doc of bundles) if (doc._deleted || RESOLVED.has(doc.status)) live.delete(doc._id);
      const questions = docs
        .filter(
          (doc) =>
            doc.type === 'failure_replay_question' &&
            (!live.has(doc._id.slice('replay:'.length)) || String(doc.at) < cutoff)
        )
        .map((doc) => ({ ...doc, _deleted: true }));
      const changes = [...expired, ...bundles, ...questions];
      if (changes.length) await this.db.bulkDocs(changes);
      for (const doc of bundles.filter((item) => !item._deleted)) await this.caseChanged(doc);
      return changes.length;
    },
    view(doc) {
      const { _id, _rev, type, ...signal } = doc;
      return signal;
    },
  },
};
