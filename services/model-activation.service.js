'use strict';

// Model activation (RFP AI-006): the approvals of model configurations, each citing a passed
// reference gate run. See src/model-activation.js.

const { Errors } = require('moleculer');
const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { principal, deny } = require('../src/domain-router-policy');
const activation = require('../src/model-activation');

const TAG = 'Model Activation';
const APPROVER_ROLES = ['ROLE_ADMIN', 'ROLE_UTILITY_HQ'];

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
    approve: {
      params: {
        fingerprint: 'string',
        gate: {
          type: 'object',
          props: {
            pass: 'boolean',
            baselineCompared: 'boolean',
            cases: { type: 'number', integer: true, min: 0 },
            runId: { type: 'string', optional: true, max: 200 },
          },
        },
        reason: { type: 'string', trim: true, max: 1000 },
      },
      openapi: {
        summary: 'Approve the active model configuration after a passed reference gate run',
        tags: [TAG],
      },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        if (!p.roles.some((role) => APPROVER_ROLES.includes(role)))
          deny('Model activation requires a platform administrator');
        const problems = activation.approvalProblems(ctx.params);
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
          gate: ctx.params.gate,
          reason: ctx.params.reason,
          approvedBy: p.actorId,
          approverRoles: p.roles.filter((role) => APPROVER_ROLES.includes(role)),
          approvedAt,
        };
        await this.db.put(doc);
        await this.loadApprovals();
        return activation.status();
      },
    },
  },
  methods: {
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
    this.broker
      .emit('governance.event', {
        kind: 'model_activation_unapproved',
        fingerprint: current.fingerprint,
        config: current.config,
        baseline: current.baseline?.config || null,
        at: new Date().toISOString(),
      })
      ?.catch?.(() => {});
  },
};
