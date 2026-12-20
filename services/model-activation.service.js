'use strict';

// Model activation (RFP AI-006): the approvals of model configurations, each citing a passed
// reference gate run. See src/model-activation.js.

const { Errors } = require('moleculer');
const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { principal, deny } = require('../src/domain-router-policy');
const activation = require('../src/model-activation');

const TAG = 'Model Activation';
const APPROVER_ROLES = new Set(['ROLE_ADMIN', 'ROLE_UTILITY_HQ']);

function approver(p) {
  if (!p.roles.some((role) => APPROVER_ROLES.has(role)))
    deny('Model activation requires a platform administrator');
}

module.exports = {
  name: 'model-activation',
  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'MODEL_ACTIVATION_DB_PATH',
      defaultDbPath: './data/model_activation',
    }),
  ],
  actions: {
    status: {
      openapi: {
        summary: 'Active model configuration, its approval and the baseline to return to',
        tags: [TAG],
      },
      async handler(ctx) {
        principal(ctx, ctx.params);
        return activation.status();
      },
    },
    // Runs the released reference set with the active configuration on the server (RFP AI-006)
    // and stores the run; its id is what an approval cites.
    runRegression: {
      params: {},
      openapi: {
        summary:
          'Run the released reference set with the active model configuration and store the run',
        tags: [TAG],
      },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        approver(p);
        const current = activation.status();
        const baseline = await this.baselineRun(current);
        const run = await require('../src/model-regression').runRegression({
          tenantId: p.tenantId,
          baseline,
        });
        const at = new Date().toISOString();
        const runId = `run-${at.replace(/\D/gu, '')}-${require('node:crypto').randomBytes(3).toString('hex')}`;
        const doc = {
          _id: `run:${runId}`,
          type: 'model_regression_run',
          runId,
          fingerprint: current.fingerprint,
          config: current.config,
          at,
          by: p.actorId,
          ...run,
        };
        await this.db.put(doc);
        const { _id, _rev, ...view } = doc;
        return view;
      },
    },

    runs: {
      params: {},
      openapi: { summary: 'Stored regression runs (summaries)', tags: [TAG] },
      async handler(ctx) {
        principal(ctx, ctx.params);
        return {
          runs: (await this.allRuns()).map(
            ({ runId, fingerprint, at, passed, summary, reference }) => ({
              runId,
              fingerprint,
              at,
              passed,
              summary,
              reference,
            })
          ),
        };
      },
    },

    // Error rates per case class over the stored runs (RFP AI-005), each traceable to its runs.
    errorRates: {
      params: { fingerprint: { type: 'string', optional: true, max: 64 } },
      openapi: {
        summary: 'Error rates per reference case class over the stored regression runs',
        tags: [TAG],
      },
      async handler(ctx) {
        principal(ctx, ctx.params);
        return activation.errorRates(await this.allRuns(), { fingerprint: ctx.params.fingerprint });
      },
    },

    run: {
      params: { runId: { type: 'string', max: 200 } },
      openapi: { summary: 'One stored regression run with its cases and deltas', tags: [TAG] },
      async handler(ctx) {
        principal(ctx, ctx.params);
        const doc = await this.db.get(`run:${ctx.params.runId}`).catch(() => null);
        if (!doc)
          throw new Errors.MoleculerClientError(
            'Regressionslauf nicht gefunden.',
            404,
            'NOT_FOUND'
          );
        const { _id, _rev, ...view } = doc;
        return view;
      },
    },

    approve: {
      params: {
        fingerprint: 'string',
        runId: { type: 'string', max: 200 },
        reason: { type: 'string', trim: true, max: 1000 },
      },
      openapi: {
        summary: 'Approve the active model configuration citing a stored, passed regression run',
        tags: [TAG],
      },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        approver(p);
        const run = await this.db.get(`run:${ctx.params.runId}`).catch(() => null);
        const problems = activation.approvalProblems({ ...ctx.params, run });
        if (problems.length)
          throw new Errors.MoleculerClientError(problems.join(' '), 422, 'MODEL_APPROVAL_INVALID', {
            problems,
          });
        const current = activation.status();
        const approvedAt = new Date().toISOString();
        const doc = {
          _id: `approval:${approvedAt}:${current.fingerprint}`,
          type: 'model_activation_approval',
          fingerprint: current.fingerprint,
          config: current.config,
          runId: run.runId,
          gate: {
            pass: run.passed,
            baselineCompared: Boolean(run.baselineRunId),
            cases: run.summary.cases,
            runId: run.runId,
          },
          reason: ctx.params.reason,
          approvedBy: p.actorId,
          approverRoles: p.roles.filter((role) => APPROVER_ROLES.has(role)),
          approvedAt,
        };
        await this.db.put(doc);
        await this.loadApprovals();
        return activation.status();
      },
    },
  },
  methods: {
    async allRuns() {
      const { rows } = await this.db.allDocs({
        startkey: 'run:',
        endkey: 'run:\uffff',
        include_docs: true,
      });
      return rows.map((row) => row.doc).filter((doc) => doc?.type === 'model_regression_run');
    },
    // The last passed run of the baseline configuration (the last approved other one, else the
    // approved active one): what each new run is compared with.
    async baselineRun(current) {
      const fingerprint = current.baseline?.fingerprint;
      if (!fingerprint) return null;
      const passed = (await this.allRuns()).filter(
        (run) => run.fingerprint === fingerprint && run.passed
      );
      return passed.at(-1) || null;
    },
    async loadApprovals() {
      const { rows } = await this.db.allDocs({ include_docs: true });
      activation.setApprovals(
        rows.map((row) => row.doc).filter((doc) => doc?.type === 'model_activation_approval')
      );
    },
  },
  async started() {
    await this.loadApprovals();
    const current = activation.status();
    if (current.approved) return;
    // An unapproved configuration is reported, never silent (RFP AI-006).
    this.logger.warn(
      `Model configuration ${current.fingerprint} has no reference gate approval (AI-006)`
    );
    require('../src/security-events').recordGovernanceEvent({
      kind: 'model_activation_unapproved',
      reason: `Konfiguration ${current.fingerprint} ohne Referenzlauf-Freigabe`,
      broker: this.broker,
    });
  },
};
