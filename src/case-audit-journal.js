'use strict';

// Case audit journal (RFP FR-AUD-001): an append-only, hash-chained record per case of what
// happened to it — signal, classification, routing, evidence, correction and its review, gate
// decision, closing and a rejected closing — each with time, actor, roles, object reference and
// version, the versions in force and the readiness rule version at that moment.
//
// The chain is the existing DecisionEvidenceAuditTrail (entity = case): its hash covers the whole
// entry including the metadata below, so a later change of any entry breaks verify. The journal
// lives in its own PouchDB (CET_CASE_AUDIT_DB_PATH), owned by the domain-router service, which
// owns the case itself; the workbench writes through that service.
//
// Persistence follows auditCaseAccess (src/case-linking-mixin.js): a journal write is awaited and
// a failed write fails the operation (503 CASE_AUDIT_UNAVAILABLE) instead of passing silently.
// Workbench changes (evidence, correction, review, closing) are journaled before they are stored;
// an entry whose change then failed to store stays in the chain as an attempt, and verify reports
// its reference as unresolvable. A routed turn is journaled right after its state is stored, before
// the turn returns: a write before it would widen the window between reading and storing the case,
// in which concurrent turns on the same case conflict.

const crypto = require('node:crypto');
const { Errors } = require('moleculer');
const { DecisionEvidenceAuditTrail } = require('./decision-evidence-audit-trail');
const { createPouchDbLifecycleMixin } = require('./pouchdb-lifecycle-mixin');

const CASE_AUDIT_CATEGORIES = Object.freeze([
  'signal',
  'classification',
  'routing',
  'evidence',
  'correction',
  'correction_review',
  'gate_decision',
  'closing',
  'closing_rejected',
]);
const CATEGORY_SET = new Set(CASE_AUDIT_CATEGORIES);
const LIST_LIMIT = 10;

const list = (value) => (Array.isArray(value) ? value : []);
const textOrNull = (value) => {
  const normalized = String(value ?? '').trim();
  return normalized || null;
};

function caseVersions(caseState) {
  return caseState
    ? require('./case-state').versionsInForce(caseState)
    : require('./case-state').versionStamp();
}

// The stored form: DecisionEvidenceAuditTrail fields plus the journal fields in metadata, which the
// chain hash covers.
function trailEntry(tenantId, caseId, seq, event) {
  if (!CATEGORY_SET.has(event.category))
    throw new Error(`Unknown case audit category ${event.category}`);
  const roles = list(event.roles).map(String).slice(0, LIST_LIMIT);
  return {
    tenantId,
    entityId: caseId,
    decision: event.category,
    actor: textOrNull(event.actorId) || 'system',
    role: roles.join(',') || null,
    metadata: {
      seq,
      category: event.category,
      caseId,
      roles,
      objectRef: textOrNull(event.objectRef),
      objectVersion: event.objectVersion ?? null,
      versions: event.versions || caseVersions(null),
      readinessRuleVersion: require('./case-state').READINESS_RULES_VERSION,
      outcome: event.outcome || {},
    },
  };
}

function presentEntry(entry) {
  const meta = entry.metadata || {};
  return {
    seq: meta.seq ?? null,
    at: entry.timestamp,
    caseId: meta.caseId || entry.entityId,
    tenantId: entry.tenantId,
    category: meta.category || entry.decision,
    actorId: entry.actor || null,
    roles: list(meta.roles),
    objectRef: meta.objectRef ?? null,
    objectVersion: meta.objectVersion ?? null,
    versions: meta.versions || {},
    readinessRuleVersion: meta.readinessRuleVersion ?? null,
    outcome: meta.outcome || {},
    previousHash: entry.previousHash || null,
    entryHash: entry.entryHash,
  };
}

class CaseAuditJournal {
  constructor(db) {
    this.db = db;
    this.trail = new DecisionEvidenceAuditTrail(db);
    // Appends of one case run one after the other, so the chain never forks.
    this.tails = new Map();
  }

  append(tenantId, caseId, events) {
    const key = `${tenantId}\u0000${caseId}`;
    const previous = this.tails.get(key) || Promise.resolve();
    const run = previous.then(() => this.write(tenantId, caseId, events));
    const tail = run.catch(() => null);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return run;
  }

  async write(tenantId, caseId, events) {
    const latest = await this.trail.getLatestEntry({ tenantId, entityId: caseId });
    let seq = latest?.metadata?.seq || 0;
    const written = [];
    for (const event of events) {
      seq += 1;
      // The journal time is the append time: the chain order follows it (getTrail sorts by it).
      written.push(
        presentEntry(await this.trail.appendEntry(trailEntry(tenantId, caseId, seq, event)))
      );
    }
    return written;
  }

  async entries(tenantId, caseId) {
    return (await this.trail.getTrail({ tenantId, entityId: caseId })).map(presentEntry);
  }

  // Chain intact (hashes and gap-free sequence), categories present and missing, and whether each
  // object reference still resolves (resolveRef is the caller's lookup into the case).
  async verify(tenantId, caseId, resolveRef = async () => true) {
    const chain = await this.trail.verifyTrail({ tenantId, entityId: caseId });
    const entries = await this.entries(tenantId, caseId);
    const gapFree = entries.every((entry, index) => entry.seq === index + 1);
    const present = new Set(entries.map((entry) => entry.category));
    const unresolvedReferences = [];
    for (const ref of new Set(entries.map((entry) => entry.objectRef).filter(Boolean))) {
      if (!(await resolveRef(ref))) unresolvedReferences.push(ref);
    }
    return {
      chainIntact: chain.verified && gapFree,
      entryCount: entries.length,
      failures: chain.failures.map(({ index, reason }) => ({ seq: index + 1, reason })),
      latestHash: chain.latestHash,
      categoriesPresent: CASE_AUDIT_CATEGORIES.filter((category) => present.has(category)),
      missingCategories: CASE_AUDIT_CATEGORIES.filter((category) => !present.has(category)),
      referencesResolvable: unresolvedReferences.length === 0,
      unresolvedReferences,
    };
  }
}

const digest = (value) =>
  crypto
    .createHash('sha256')
    .update(String(value || ''))
    .digest('hex')
    .slice(0, 16);

// The journal events of one routed turn: the signal on the first turn (a digest of the request,
// not its text), then the classification and the routing with the versions in force.
function turnEvents({ first, state, classification, request }) {
  const base = {
    objectRef: `case:${state.cetCaseId}`,
    objectVersion: state.caseStateVersion,
    versions: caseVersions(null),
  };
  const events = [];
  if (first)
    events.push({
      ...base,
      category: 'signal',
      outcome: { requestDigest: digest(request), received: true },
    });
  events.push(
    {
      ...base,
      category: 'classification',
      outcome: {
        primaryDomain: classification.primaryDomain || null,
        alternativeDomains: list(classification.alternativeDomains)
          .map((row) => String(row?.domain ?? row))
          .slice(0, LIST_LIMIT),
        transition: classification.transition?.type || null,
        readinessState: classification.readinessState || null,
      },
    },
    {
      ...base,
      category: 'routing',
      outcome: {
        domain: state.currentDomain || null,
        capabilities: list(state.activeCapabilityIds).slice(0, LIST_LIMIT),
        receipts: list(state.activeReceiptIds).slice(0, LIST_LIMIT),
      },
    }
  );
  return events;
}

// Mixin for the service that owns the case (domain-router): its own PouchDB and the journal methods.
const mixin = {
  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'CET_CASE_AUDIT_DB_PATH',
      defaultDbPath: './data/cet_case_audit_journal',
      settingsKey: 'caseAuditDbPath',
      dbProperty: 'caseAuditDb',
      logLabel: 'case-audit-journal',
    }),
  ],
  methods: {
    caseAuditJournal() {
      if (this.caseJournal?.db !== this.caseAuditDb)
        this.caseJournal = new CaseAuditJournal(this.caseAuditDb);
      return this.caseJournal;
    },
    // Events carry category, objectRef, objectVersion, versions, outcome; actor and roles default
    // to the principal. A failed write fails the caller (see the header).
    async appendCaseAudit(p, caseId, events) {
      const rows = events.map((event) => ({ actorId: p.actorId, roles: p.roles, ...event }));
      try {
        return await this.caseAuditJournal().append(p.tenantId, caseId, rows);
      } catch (error) {
        this.logger.error(`Case audit journal write failed: ${error.message}`);
        throw new Errors.MoleculerError(
          'Case audit journal unavailable',
          503,
          'CASE_AUDIT_UNAVAILABLE'
        );
      }
    },
    async caseAuditEntries(p, caseId) {
      return this.caseAuditJournal().entries(p.tenantId, caseId);
    },
    async verifyCaseAudit(p, caseId, resolveRef) {
      return this.caseAuditJournal().verify(p.tenantId, caseId, resolveRef);
    },
  },
};

module.exports = {
  CASE_AUDIT_CATEGORIES,
  CaseAuditJournal,
  caseVersions,
  mixin,
  presentEntry,
  turnEvents,
};
