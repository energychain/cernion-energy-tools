'use strict';

// Data flow register (RFP SEC-004): declared processors, purposes and storage locations, the
// destinations observed at run time, and the approval of register changes. The guard itself is
// src/egress-guard.js; this service installs it, keeps the approvals and exports the state.

const { Errors } = require('moleculer');
const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { principal, deny } = require('../src/domain-router-policy');
const guard = require('../src/egress-guard');
const { recordGovernanceEvent } = require('../src/security-events');

const TAG = 'Data Flows';
const APPROVER_ROLES = new Set(['ROLE_ADMIN', 'ROLE_UTILITY_HQ']);
const READER_ROLES = new Set(['ROLE_ADMIN', 'ROLE_UTILITY_HQ', 'ROLE_TENANT_ADMIN']);
// Before the first approval nothing counts as approved: enforcement refuses every destination.
const NOTHING_APPROVED = { entries: [], fingerprint: null };

const hasRole = (p, roles) => p.roles.some((role) => roles.has(role));

module.exports = {
  name: 'data-flows',
  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'DATA_FLOWS_DB_PATH',
      defaultDbPath: './data/data_flows',
    }),
  ],
  actions: {
    status: {
      openapi: {
        summary: 'Data flow register, its approval and the destinations observed (export)',
        tags: [TAG],
      },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        if (!hasRole(p, READER_ROLES)) deny('The data flow register requires an administrator');
        return { ...guard.snapshot(), approvals: await this.approvals() };
      },
    },
    approve: {
      params: {
        fingerprint: { type: 'string', max: 64 },
        reason: { type: 'string', trim: true, min: 10, max: 1000 },
      },
      openapi: { summary: 'Approve the current data flow register', tags: [TAG] },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        if (!hasRole(p, APPROVER_ROLES)) deny('Approving the register requires a platform admin');
        const { register } = guard.snapshot();
        if (!register || register.fingerprint !== ctx.params.fingerprint)
          throw new Errors.MoleculerClientError(
            `Fingerabdruck ${ctx.params.fingerprint} ist nicht das aktuelle Register ${register?.fingerprint}.`,
            422,
            'DATA_FLOW_APPROVAL_INVALID'
          );
        const approvedAt = new Date().toISOString();
        await this.db.put({
          _id: `approval:${approvedAt}:${register.fingerprint}`,
          type: 'data_flow_register_approval',
          register,
          reason: ctx.params.reason,
          approvedBy: p.actorId,
          approvedAt,
        });
        guard.setApproved(register);
        return guard.snapshot();
      },
    },
  },
  methods: {
    async approvals() {
      const { rows } = await this.db.allDocs({
        startkey: 'approval:',
        endkey: 'approval:￿',
        include_docs: true,
      });
      return rows
        .map((row) => row.doc)
        .filter((doc) => doc?.type === 'data_flow_register_approval')
        .map(({ register, reason, approvedBy, approvedAt }) => ({
          fingerprint: register.fingerprint,
          version: register.version,
          reason,
          approvedBy,
          approvedAt,
        }));
    },
  },
  created() {
    let register;
    try {
      register = guard.loadRegister();
    } catch (error) {
      this.logger.error(`Data flow register unreadable: ${error.message}`);
      register = { version: null, source: 'unreadable', entries: [], problems: [error.message] };
      register.fingerprint = guard.fingerprint([]);
    }
    for (const problem of register.problems) this.logger.warn(`Data flow register: ${problem}`);
    guard.install({
      register,
      onUndeclared: ({ host, mode }) => {
        this.logger.warn(`Outbound request to undeclared destination ${host} (${mode})`);
        recordGovernanceEvent({
          kind: 'egress_undeclared',
          reason: `${host} nicht im Datenflussregister (${mode})`,
          broker: this.broker,
        });
      },
    });
  },
  async started() {
    const { rows } = await this.db.allDocs({
      startkey: 'approval:',
      endkey: 'approval:￿',
      include_docs: true,
    });
    const last = rows
      .map((row) => row.doc)
      .filter((doc) => doc?.register)
      .at(-1);
    guard.setApproved(last?.register || NOTHING_APPROVED);
    const current = guard.snapshot();
    if (current.approved) return;
    this.logger.warn(
      `Data flow register ${current.register.fingerprint} is not approved (SEC-004)`
    );
    recordGovernanceEvent({
      kind: 'data_flow_register_unapproved',
      reason: `Register ${current.register.fingerprint} ohne Freigabe`,
      broker: this.broker,
    });
  },
};
