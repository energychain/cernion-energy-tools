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
const MANAGERS = ['ROLE_TENANT_ADMIN', 'ROLE_ADMIN', 'ROLE_UTILITY_HQ'];
const PAD = 8;
const prefix = (tenantId) => `orgmodel:${encodeURIComponent(tenantId)}:`;
const docId = (tenantId, version) => `${prefix(tenantId)}${String(version).padStart(PAD, '0')}`;

function manager(p) {
  if (!p.roles.some((role) => MANAGERS.includes(role)))
    deny('Organisation model changes require a tenant administrator');
}

function reasonOf(params) {
  const reason = String(params.reason || '').trim();
  if (!reason) throw new Errors.MoleculerClientError('reason fehlt.', 422, 'ORG_MODEL_INVALID');
  return reason.slice(0, 500);
}

const summary = ({ version, changedAt, changedBy, reason, basedOn, counts }) => ({
  version,
  changedAt,
  changedBy,
  reason,
  basedOn,
  counts,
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
      openapi: { summary: 'Current organisation model of the tenant (export)', tags: [TAG] },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        return (await this.latest(p.tenantId)) || { version: 0, model: orgModel.normalizeModel() };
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
      params: { model: 'object', reason: 'string' },
      openapi: {
        summary: 'Save a new version of the organisation model (import)',
        tags: [TAG],
      },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        manager(p);
        const model = orgModel.normalizeModel(ctx.params.model);
        return this.append(p, model, reasonOf(ctx.params), null);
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
      },
      openapi: {
        summary: 'Review gates a case must pass, with role, evidence, decisions, deadline',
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
        return {
          version: doc?.version || 0,
          gates: gates.requiredGates(model.gates || gates.normalizeGates(), signals, {
            resolved,
            now: Date.parse(at),
          }),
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
    // The version in force at a point in time: the last one saved before it.
    async inForce(tenantId, at) {
      const time = Date.parse(at);
      if (!Number.isFinite(time))
        throw new Errors.MoleculerClientError('at ist kein Datum.', 422, 'ORG_MODEL_INVALID');
      const iso = new Date(time).toISOString();
      // Before the first save there is no model: every scope is then an owner gap.
      return (await this.all(tenantId)).filter((doc) => doc.changedAt <= iso).at(-1) || null;
    },
    async append(p, model, reason, basedOn) {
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
