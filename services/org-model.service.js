'use strict';

// Versioned organisation model per tenant (RFP FR-ORG-001..007, FR-ROU-001/005, NFR-004). Each
// save is a new immutable version with author, time and reason; a rollback is a new version with
// the content of an earlier one, so nothing in the history is lost. Questions about a past point
// in time use the version in force then.

const { Errors } = require('moleculer');
const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { principal, deny } = require('../src/domain-router-policy');
const orgModel = require('../src/org-model');

const TAG = 'Organisation Model';
const GATE_REVIEW_KIND = 'review-gate';
const MANAGERS = new Set(['ROLE_TENANT_ADMIN', 'ROLE_ADMIN', 'ROLE_UTILITY_HQ']);
const PAD = 8;
const prefix = (tenantId) => `orgmodel:${encodeURIComponent(tenantId)}:`;
const docId = (tenantId, version) => `${prefix(tenantId)}${String(version).padStart(PAD, '0')}`;

function manager(p) {
  if (!p.roles.some((role) => MANAGERS.has(role)))
    deny('Organisation model changes require a tenant administrator');
}

function reasonOf(params) {
  const reason = String(params.reason || '').trim();
  if (!reason) throw new Errors.MoleculerClientError('reason fehlt.', 422, 'ORG_MODEL_INVALID');
  return reason.slice(0, 500);
}

// Release state of a version (RFP FR-ORG-001): routing uses released versions only. A version
// saved before release states existed counts as released when it was saved.
const releaseOf = (doc) =>
  doc.release || {
    status: 'released',
    releasedAt: doc.changedAt,
    releasedBy: doc.changedBy,
    reason: doc.reason,
  };
const summary = (doc) => ({
  version: doc.version,
  changedAt: doc.changedAt,
  changedBy: doc.changedBy,
  reason: doc.reason,
  basedOn: doc.basedOn,
  counts: doc.counts,
  release: releaseOf(doc),
});

module.exports = {
  name: 'org-model',
  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'ORG_MODEL_DB_PATH',
      defaultDbPath: './data/org_model',
    }),
  ],
  actions: {
    current: {
      openapi: {
        summary: 'Organisation model in force for the tenant: the last released version (export)',
        tags: [TAG],
      },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        const doc = await this.inForce(p.tenantId, new Date().toISOString());
        return doc ? this.view(doc) : { version: 0, model: orgModel.normalizeModel() };
      },
    },
    versions: {
      openapi: { summary: 'Version history of the organisation model', tags: [TAG] },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        return { versions: (await this.all(p.tenantId)).map(summary) };
      },
    },
    version: {
      params: { version: { type: 'number', integer: true, positive: true, convert: true } },
      openapi: { summary: 'One version of the organisation model', tags: [TAG] },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        const doc = await this.db.get(docId(p.tenantId, ctx.params.version)).catch(() => null);
        if (!doc)
          throw new Errors.MoleculerClientError('Version nicht gefunden.', 404, 'NOT_FOUND');
        return this.view(doc);
      },
    },
    save: {
      params: {
        model: 'object',
        reason: 'string',
        draft: { type: 'boolean', optional: true, default: false },
      },
      openapi: {
        summary:
          'Save a new version of the organisation model (import); draft=true keeps it out of routing until released',
        tags: [TAG],
      },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        manager(p);
        const model = orgModel.normalizeModel(ctx.params.model);
        const saved = await this.append(p, model, reasonOf(ctx.params), null, {
          draft: ctx.params.draft,
        });
        const ignored = orgModel.ignoredFields(ctx.params.model);
        if (!ignored.length) return saved;
        require('../src/security-events').recordGovernanceEvent({
          kind: 'org_model_fields_ignored',
          tenantId: p.tenantId,
          actorId: p.actorId,
          reason: `version ${saved.version}: ${ignored.join(', ')}`,
          broker: this.broker,
        });
        return { ...saved, ignoredFields: ignored };
      },
    },
    release: {
      params: {
        version: { type: 'number', integer: true, positive: true, convert: true },
        reason: 'string',
      },
      openapi: {
        summary: 'Release a draft version of the organisation model for routing',
        tags: [TAG],
      },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        manager(p);
        const reason = reasonOf(ctx.params);
        const doc = await this.db.get(docId(p.tenantId, ctx.params.version)).catch(() => null);
        if (!doc)
          throw new Errors.MoleculerClientError('Version nicht gefunden.', 404, 'NOT_FOUND');
        if (releaseOf(doc).status === 'released')
          throw new Errors.MoleculerClientError(
            'Version ist bereits freigegeben.',
            409,
            'ORG_MODEL_RELEASED'
          );
        doc.release = {
          status: 'released',
          releasedAt: new Date().toISOString(),
          releasedBy: p.actorId,
          reason,
        };
        await this.db.put(doc);
        return summary(doc);
      },
    },
    rollback: {
      params: {
        version: { type: 'number', integer: true, positive: true, convert: true },
        reason: 'string',
      },
      openapi: {
        summary: 'Restore an earlier version as a new version (history stays)',
        tags: [TAG],
      },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        manager(p);
        const reason = reasonOf(ctx.params);
        const old = await this.db.get(docId(p.tenantId, ctx.params.version)).catch(() => null);
        if (!old)
          throw new Errors.MoleculerClientError('Version nicht gefunden.', 404, 'NOT_FOUND');
        return this.append(p, old.model, reason, old.version);
      },
    },
    resolve: {
      params: {
        processFamily: 'string',
        marketRole: { type: 'string', optional: true },
        caseType: { type: 'string', optional: true },
        competence: { type: 'string', optional: true },
        at: { type: 'string', optional: true },
      },
      openapi: {
        summary: 'Responsible, acting and deputy functions, escalation and gaps for a case scope',
        tags: [TAG],
      },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        const at = ctx.params.at || new Date().toISOString();
        const doc = await this.inForce(p.tenantId, at);
        const model = doc?.model || orgModel.normalizeModel();
        return { version: doc?.version || 0, ...orgModel.resolve(model, ctx.params, at) };
      },
    },
    gates: {
      params: {
        processFamily: 'string',
        marketRole: { type: 'string', optional: true },
        caseType: { type: 'string', optional: true },
        competence: { type: 'string', optional: true },
        at: { type: 'string', optional: true },
        signals: { type: 'object', optional: true },
        // With a case: each gate's own human review (FR-GAT-001); openReviews creates the missing.
        caseId: { type: 'string', optional: true },
        openReviews: { type: 'boolean', optional: true, default: false },
      },
      openapi: {
        summary:
          'Review gates a case must pass, with role, evidence, decisions, deadline; with caseId each gate has its own HITL review',
        tags: [TAG],
      },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        const at = ctx.params.at || new Date().toISOString();
        const doc = await this.inForce(p.tenantId, at);
        const model = doc?.model || orgModel.normalizeModel();
        const gates = require('../src/review-gates');
        const resolved = orgModel.resolve(model, ctx.params, at);
        const signals = gates.signalsOf(ctx.params.signals);
        const required = gates.requiredGates(model.gates || gates.normalizeGates(), signals, {
          resolved,
          now: Date.parse(at),
        });
        const version = doc?.version || 0;
        if (!ctx.params.caseId) return { version, gates: required };
        const reviewed = await this.gateReviews(ctx, {
          caseId: ctx.params.caseId,
          gates: required,
          open: ctx.params.openReviews === true,
          ruleVersion: `org-model v${version}`,
          policy: model.escalationPolicy,
        });
        return {
          version,
          caseId: ctx.params.caseId,
          gates: reviewed,
          // The binding next step is released only when every required gate's review approved it.
          released: reviewed.every((gate) => gate.review?.status === 'approved'),
        };
      },
    },
    gaps: {
      params: { at: { type: 'string', optional: true } },
      openapi: { summary: 'Aggregated gaps and overload risks of the model', tags: [TAG] },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        const at = ctx.params.at || new Date().toISOString();
        const doc = await this.inForce(p.tenantId, at);
        const model = doc?.model || orgModel.normalizeModel();
        return { version: doc?.version || 0, ...orgModel.gaps(model, at) };
      },
    },
  },
  methods: {
    // Each required gate of a case has its own governance review in HITL, created once (FR-GAT-001):
    // the named role decides with a reason, never an admin bypass; the decision is logged there.
    async gateReviews(ctx, { caseId, gates, open, ruleVersion, policy }) {
      const listed = await ctx
        .call('hitl.list', { kind: GATE_REVIEW_KIND, limit: 200 }, { meta: ctx.meta })
        .catch(() => ({ items: [] }));
      const forCase = (listed.items || []).filter((item) => item.payload?.caseId === caseId);
      const reviewRole = String(process.env.CET_GATE_REVIEW_ROLE || 'ROLE_PROCESS_OWNER').trim();
      return Promise.all(
        gates.map(async (gate) => {
          let item = forCase.find((row) => row.payload?.gate === gate.kind);
          if (!item && open) {
            const created = await ctx.call(
              'hitl.create',
              {
                kind: GATE_REVIEW_KIND,
                governance: true,
                responsibleRole: reviewRole,
                requiredResolverRoles: [reviewRole],
                ...(policy?.role
                  ? { escalationRole: policy.role, maxEscalations: policy.maxLevels }
                  : {}),
                originService: 'org-model',
                originAction: 'gates',
                severity: 'warning',
                dueAt: gate.dueBy,
                payload: {
                  caseId,
                  gate: gate.kind,
                  reason: gate.reason,
                  responsibleFunction: gate.responsibleRole,
                  requiredEvidence: gate.requiredEvidence,
                  allowedDecisions: gate.allowedDecisions,
                  ruleVersion,
                  blockedUntilReview: true,
                },
              },
              { meta: ctx.meta }
            );
            item = created?.item || created;
          }
          return {
            ...gate,
            review: item ? { itemId: item.id, status: item.status, role: reviewRole } : null,
          };
        })
      );
    },
    view(doc) {
      return { ...summary(doc), model: doc.model };
    },
    async all(tenantId) {
      const result = await this.db.allDocs({
        startkey: prefix(tenantId),
        endkey: `${prefix(tenantId)}￰`,
        include_docs: true,
      });
      return result.rows.map((row) => row.doc).filter((doc) => doc?.type === 'org_model_version');
    },
    async latest(tenantId) {
      const result = await this.db.allDocs({
        startkey: `${prefix(tenantId)}￰`,
        endkey: prefix(tenantId),
        descending: true,
        limit: 1,
        include_docs: true,
      });
      const doc = result.rows[0]?.doc;
      return doc ? this.view(doc) : null;
    },
    // The version in force at a point in time: the last one released before it. A draft is never
    // in force (FR-ORG-001: routing uses released relations only).
    async inForce(tenantId, at) {
      const time = Date.parse(at);
      if (!Number.isFinite(time))
        throw new Errors.MoleculerClientError('at ist kein Datum.', 422, 'ORG_MODEL_INVALID');
      const iso = new Date(time).toISOString();
      // Before the first release there is no model: every scope is then an owner gap.
      return (
        (await this.all(tenantId)).findLast((doc) => {
          const release = releaseOf(doc);
          return release.status === 'released' && release.releasedAt <= iso;
        }) || null
      );
    },
    async append(p, model, reason, basedOn, { draft = false } = {}) {
      const previous = await this.latest(p.tenantId);
      const version = (previous?.version || 0) + 1;
      const doc = {
        _id: docId(p.tenantId, version),
        type: 'org_model_version',
        tenantId: p.tenantId,
        version,
        changedAt: new Date().toISOString(),
        changedBy: p.actorId,
        reason,
        basedOn,
        counts: { assignments: model.assignments.length, absences: model.absences.length },
        model,
      };
      const at = doc.changedAt;
      doc.release = draft
        ? { status: 'draft', releasedAt: null, releasedBy: null, reason: '' }
        : { status: 'released', releasedAt: at, releasedBy: p.actorId, reason };
      try {
        await this.db.put(doc);
      } catch (error) {
        if (error.status === 409)
          throw new Errors.MoleculerClientError(
            'Gleichzeitige Änderung; bitte erneut speichern.',
            409,
            'ORG_MODEL_CONFLICT'
          );
        throw error;
      }
      return summary(doc);
    },
  },
};
