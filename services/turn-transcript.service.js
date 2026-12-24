'use strict';

// Turn transcripts for development and debugging (src/turn-transcript.js): recorded after every
// chat turn of a recorded tenant, kept CET_TURN_TRANSCRIPT_RETENTION_DAYS (default 14) days and
// readable only by support (ROLE_SUPPORT_READONLY) and tenant administration of the same tenant.
// CET_TURN_TRANSCRIPTS=off stops recording; CET_TURN_TRANSCRIPT_TENANTS limits it to tenants.

const crypto = require('node:crypto');
const { Errors } = require('moleculer');
const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { principal, deny } = require('../src/domain-router-policy');
const transcripts = require('../src/turn-transcript');

const TAG = 'Turn Transcripts';
const READERS = new Set(['ROLE_SUPPORT_READONLY', 'ROLE_TENANT_ADMIN', 'ROLE_ADMIN']);
const GC_INTERVAL_MS = 60 * 60 * 1000;
const prefix = (tenantId) => `tt:${encodeURIComponent(tenantId)}:`;

const PROFILERS = new Set(['ROLE_SUPPORT_READONLY', 'ROLE_ADMIN']);

function profiler(ctx) {
  const p = principal(ctx, ctx.params);
  if (!p.roles.some((role) => PROFILERS.has(role)))
    deny('CPU profiles require support or platform administration');
  return p;
}

function reader(ctx) {
  const p = principal(ctx, ctx.params);
  if (!p.roles.some((role) => READERS.has(role)))
    deny('Turn transcripts require support or tenant administration');
  return p;
}

module.exports = {
  name: 'turn-transcript',
  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'CET_TURN_TRANSCRIPT_DB_PATH',
      defaultDbPath: './data/cet_turn_transcripts',
      indexes: [['expiresAt']],
    }),
  ],

  async started() {
    this.gcTimer = setInterval(() => {
      this.removeExpired().catch((error) =>
        this.logger.warn(`Turn transcript cleanup failed: ${error.message}`)
      );
    }, GC_INTERVAL_MS);
  },

  async stopped() {
    clearInterval(this.gcTimer);
  },

  actions: {
    // Internal only (protected: the gateway's mapping policy cannot reach it); called by the chat
    // turn and never fails it.
    record: {
      visibility: 'protected',
      params: { p: 'object', envelope: 'object', response: 'object' },
      async handler(ctx) {
        const { p, envelope, response } = ctx.params;
        if (!p?.tenantId || !transcripts.recordedFor(p.tenantId)) return { recorded: false };
        const at = new Date().toISOString();
        const doc = transcripts.transcriptOf({
          p,
          envelope,
          response,
          build: require('../src/build-info').buildInfo().fingerprint,
          at,
          id: `${prefix(p.tenantId)}${at}:${crypto.randomBytes(4).toString('hex')}`,
          retentionDays: transcripts.settings().retentionDays,
        });
        await this.db.put(doc);
        return { recorded: true, id: doc._id };
      },
    },

    list: {
      params: {
        limit: { type: 'number', integer: true, min: 1, max: 200, convert: true, optional: true },
        since: { type: 'string', optional: true },
        caseId: { type: 'string', optional: true },
        conversationId: { type: 'string', optional: true },
      },
      openapi: { summary: 'Recent turn transcripts of the tenant (summaries)', tags: [TAG] },
      async handler(ctx) {
        const p = reader(ctx);
        const start = prefix(p.tenantId);
        const { rows } = await this.db.allDocs({
          startkey: `${start}￿`,
          endkey: ctx.params.since ? `${start}${ctx.params.since}` : start,
          descending: true,
          include_docs: true,
          limit: 1000,
        });
        const items = rows
          .map((row) => row.doc)
          .filter((doc) => doc?.type === 'turn_transcript')
          .filter((doc) => !ctx.params.caseId || doc.caseId === ctx.params.caseId)
          .filter(
            (doc) => !ctx.params.conversationId || doc.conversationId === ctx.params.conversationId
          )
          .slice(0, ctx.params.limit || 50)
          .map(transcripts.summaryOf);
        return { tenantId: p.tenantId, items };
      },
    },

    get: {
      params: { id: 'string' },
      openapi: { summary: 'One turn transcript with message, answer and diagnostics', tags: [TAG] },
      async handler(ctx) {
        const p = reader(ctx);
        if (!ctx.params.id.startsWith(prefix(p.tenantId)))
          throw new Errors.MoleculerClientError('Transcript not found', 404, 'NOT_FOUND');
        const doc = await this.db.get(ctx.params.id).catch(() => null);
        if (!doc) throw new Errors.MoleculerClientError('Transcript not found', 404, 'NOT_FOUND');
        const { _rev, ...view } = doc;
        return view;
      },
    },
    // Internal (protected): the structured outcome of the tenant's turns in [from, to), without
    // message, answer, case, conversation or person; read by the weekly self-diagnosis.
    diagnostics: {
      visibility: 'protected',
      params: {
        tenantId: { type: 'string', min: 1, max: 200 },
        from: { type: 'string', max: 40 },
        to: { type: 'string', max: 40 },
      },
      async handler(ctx) {
        const { tenantId, from, to } = ctx.params;
        const start = prefix(tenantId);
        const { rows } = await this.db.allDocs({
          startkey: `${start}${from}`,
          endkey: `${start}${to}`,
          inclusive_end: false,
          include_docs: true,
        });
        return rows
          .map((row) => row.doc)
          .filter((doc) => doc?.type === 'turn_transcript' && doc.tenantId === tenantId)
          .map(transcripts.outcomeOf);
      },
    },

    // Internal (protected): the tenants with recorded turns, one key lookup per tenant.
    tenants: {
      visibility: 'protected',
      handler() {
        return this.recordedTenants();
      },
    },

    // A short CPU profile of the process (src/cpu-profile.js) while a turn runs: why a turn is slow.
    // Code locations and sampled time only. `start` (seconds) begins one when none is running; read
    // access suffices, as the profile carries no data. Support or platform administration.
    profile: {
      params: {
        start: { type: 'number', min: 1, max: 60, convert: true, optional: true },
      },
      openapi: {
        summary: 'Running or last CPU profile of the process; start=<seconds> begins one',
        tags: [TAG],
      },
      async handler(ctx) {
        profiler(ctx);
        const cpu = require('../src/cpu-profile');
        if (ctx.params.start && !cpu.status().running)
          cpu
            .profileFor(ctx.params.start)
            .catch((error) => this.logger.warn(`CPU profile failed: ${error.message}`));
        return cpu.status();
      },
    },
  },

  methods: {
    async recordedTenants(max = 1000) {
      const tenants = [];
      let startkey = 'tt:';
      while (tenants.length < max) {
        const { rows } = await this.db.allDocs({ startkey, endkey: 'tt:\uffff', limit: 1 });
        const id = rows[0]?.id;
        if (!id) break;
        const encoded = id.slice(3, id.indexOf(':', 3));
        tenants.push(decodeURIComponent(encoded));
        startkey = `tt:${encoded}:\uffff`;
      }
      return tenants;
    },

    async removeExpired(now = new Date().toISOString()) {
      const { docs } = await this.db.find({
        selector: { expiresAt: { $lt: now } },
        limit: 500,
      });
      await Promise.all(docs.map((doc) => this.db.remove(doc)));
      return docs.length;
    },
  },
};
