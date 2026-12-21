'use strict';

// Weekly self-diagnosis (src/self-diagnosis.js, Mitdenken 3.3): per tenant with recorded turns,
// the report "Woran ich gescheitert bin" for the last 7 days and, on a separate path, an optional
// development proposal in prose. Reports are read by support and tenant administration of the
// same tenant; tenant or platform administration may start a run. A proposal is never applied and
// never holds code; the running system writes no code. CET_SELF_DIAGNOSIS=off stops generation.

const { Errors } = require('moleculer');
const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { principal, deny } = require('../src/domain-router-policy');
const diagnosis = require('../src/self-diagnosis');

const TAG = 'Self-diagnosis';
const READERS = new Set(['ROLE_SUPPORT_READONLY', 'ROLE_TENANT_ADMIN', 'ROLE_ADMIN']);
const RUNNERS = new Set(['ROLE_TENANT_ADMIN', 'ROLE_ADMIN']);
const TICK_MS = 60 * 60 * 1000;
const KEEP_REPORTS = 12;
const DAY_MS = 86400000;
const PROPOSAL_NOTICE =
  'Vorschlag für die Entwicklung auf getrenntem Weg: wird nie automatisch angewendet und enthält keinen Code.';

const reportPrefix = (tenantId) => `report:${encodeURIComponent(tenantId)}:`;
const proposalIdOf = (reportId) => `proposal:${reportId.slice('report:'.length)}`;
const view = (doc) => {
  if (!doc) return null;
  const { _rev, ...rest } = doc;
  return rest;
};

function allowed(ctx, roles, reason) {
  const p = principal(ctx, ctx.params);
  if (!p.roles.some((role) => roles.has(role))) deny(reason);
  return p;
}

module.exports = {
  name: 'self-diagnosis',
  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'CET_SELF_DIAGNOSIS_DB_PATH',
      defaultDbPath: './data/cet_self_diagnosis',
    }),
  ],

  started() {
    if (!diagnosis.settings().enabled) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = this.runDue()
        .catch((error) => this.logger.warn(`Self-diagnosis deferred: ${error.message}`))
        .finally(() => {
          this.running = null;
        });
    }, TICK_MS);
    this.timer.unref?.();
  },

  async stopped() {
    clearInterval(this.timer);
    await this.running;
  },

  actions: {
    latest: {
      rest: 'GET /latest',
      openapi: {
        summary: 'Latest self-diagnosis report of the tenant and its development proposal',
        tags: [TAG],
      },
      async handler(ctx) {
        const p = allowed(ctx, READERS, 'Self-diagnosis requires support or tenant administration');
        const report = await this.latestReport(p.tenantId);
        const proposal = report
          ? await this.db.get(proposalIdOf(report._id)).catch(() => null)
          : null;
        return { tenantId: p.tenantId, report: view(report), proposal: view(proposal) };
      },
    },

    run: {
      rest: 'POST /run',
      openapi: {
        summary: 'Build the self-diagnosis report of the last 7 days now (administration)',
        tags: [TAG],
      },
      async handler(ctx) {
        const p = allowed(ctx, RUNNERS, 'Self-diagnosis runs require tenant administration');
        if (!diagnosis.settings().enabled)
          throw new Errors.MoleculerClientError('Self-diagnosis is switched off', 409, 'DISABLED');
        const { report, proposal } = await this.generate(p.tenantId, { replace: true });
        return { tenantId: p.tenantId, report: view(report), proposal: view(proposal) };
      },
    },
  },

  methods: {
    async latestReport(tenantId) {
      const start = reportPrefix(tenantId);
      const { rows } = await this.db.allDocs({
        startkey: `${start}\uffff`,
        endkey: start,
        descending: true,
        include_docs: true,
        limit: 1,
      });
      return rows[0]?.doc || null;
    },

    // Every tenant with recorded turns whose newest report is a period or more old. A tenant that
    // fails (or that another instance just wrote) is tried again at the next tick.
    async runDue(now = new Date()) {
      const period = diagnosis.periodOf(now);
      const tenants = await this.broker.call('turn-transcript.tenants');
      let built = 0;
      for (const tenantId of tenants) {
        const latest = await this.latestReport(tenantId);
        const age = latest ? Date.parse(period.to) - Date.parse(latest.period.to) : Infinity;
        if (age < period.days * DAY_MS) continue;
        try {
          const { report } = await this.generate(tenantId, { now, skipEmpty: true });
          if (report) built += 1;
        } catch (error) {
          this.logger.warn(`Self-diagnosis of a tenant deferred: ${error.message}`);
        }
      }
      return built;
    },

    async collect(tenantId, period) {
      const read = (action, from, to) => this.broker.call(action, { tenantId, from, to });
      const signals = (from, to) =>
        read('failure-signals.window', from, to).catch((error) => {
          this.logger.warn(`Self-diagnosis without failure signals: ${error.message}`);
          return null;
        });
      const [turns, previousTurns, current, previous] = await Promise.all([
        read('turn-transcript.diagnostics', period.from, period.to),
        read('turn-transcript.diagnostics', period.previousFrom, period.from),
        signals(period.from, period.to),
        signals(period.previousFrom, period.from),
      ]);
      return { turns, previousTurns, signals: current, previousSignals: previous };
    },

    // The report is stored first; the proposal follows on its own and may fail alone.
    async generate(tenantId, { now = new Date(), replace = false, skipEmpty = false } = {}) {
      const period = diagnosis.periodOf(now);
      const _id = `${reportPrefix(tenantId)}${period.to}`;
      const existing = await this.db.get(_id).catch(() => null);
      if (existing && !replace) return { report: existing, proposal: null };
      const data = await this.collect(tenantId, period);
      if (skipEmpty && !data.turns.length) return { report: null, proposal: null };
      const report = {
        _id,
        ...(existing ? { _rev: existing._rev } : {}),
        ...diagnosis.buildReport({ tenantId, period, ...data, generatedAt: now.toISOString() }),
      };
      const stored = await this.db.put(report);
      report._rev = stored.rev;
      await this.removeProposal(proposalIdOf(_id));
      await this.prune(tenantId);
      return { report, proposal: await this.propose(report) };
    },

    async propose(report) {
      try {
        const result = await diagnosis.generateProposal(report);
        if (result.state === 'nothing_to_propose') return null;
        const proposal = {
          _id: proposalIdOf(report._id),
          type: 'self_diagnosis_proposal',
          status: 'proposal',
          applied: false,
          notice: PROPOSAL_NOTICE,
          tenantId: report.tenantId,
          reportId: report._id,
          period: report.period,
          generatedAt: new Date().toISOString(),
          state: result.state,
          items: result.items,
        };
        await this.db.put(proposal);
        return proposal;
      } catch (error) {
        this.logger.warn(`Self-diagnosis proposal unavailable: ${error.message}`);
        return null;
      }
    },

    async removeProposal(id) {
      const doc = await this.db.get(id).catch(() => null);
      if (doc) await this.db.remove(doc);
    },

    // The newest reports of a tenant stay, with their proposals.
    async prune(tenantId) {
      const start = reportPrefix(tenantId);
      const { rows } = await this.db.allDocs({
        startkey: `${start}\uffff`,
        endkey: start,
        descending: true,
      });
      for (const row of rows.slice(KEEP_REPORTS)) {
        await this.db.remove(row.id, row.value.rev);
        await this.removeProposal(proposalIdOf(row.id));
      }
    },
  },
};
