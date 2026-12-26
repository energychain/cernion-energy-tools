'use strict';

// Workbench side of the case audit journal (RFP FR-AUD-001, src/case-audit-journal.js): journal
// entries for evidence, corrections and their review, the gate decision written back into the
// case, the closing with its gate check, and the journal read with its verification.

const { Errors } = require('moleculer');
const { principal } = require('./domain-router-policy');
const { caseVersions } = require('./case-audit-journal');

const list = (value) => (Array.isArray(value) ? value : []);
const GATE_FIELDS = Object.freeze(['decisionRequest', 'triageRequest']);
// A resolved decision gate settles the decisions it named.
const DECISION_BY_GATE = Object.freeze({ approved: 'taken', rejected: 'rejected' });
const RESOLVED_GATE = new Set(Object.keys(DECISION_BY_GATE));

function router(service) {
  const found = service.broker.getLocalService('domain-router');
  if (!found) throw new Errors.MoleculerClientError('Domain Router unavailable', 503);
  return found;
}

// Write journal events for a case; a failure fails the caller (503 CASE_AUDIT_UNAVAILABLE).
function journal(service, p, caseId, events) {
  return router(service).appendCaseAudit(p, caseId, events);
}

function caseEvent(category, caseState, fields) {
  return { category, versions: caseVersions(caseState), ...fields };
}

// New evidence of a case enters the journal before it is stored; a duplicate changes nothing.
async function journalEvidence(service, p, caseId, evidence, forceNewVersion) {
  const duplicate =
    evidence.sourceFingerprint && !forceNewVersion
      ? await service.store.findEvidenceByFingerprint({
          tenantId: p.tenantId,
          caseId,
          sourceFingerprint: evidence.sourceFingerprint,
        })
      : null;
  if (duplicate) return null;
  const state = await service.store.getCaseState({ tenantId: p.tenantId, caseId });
  return journal(service, p, caseId, [
    caseEvent('evidence', state, {
      objectRef: `evidence:${evidence.evidenceId}`,
      objectVersion: evidence.sourceFingerprint || evidence.fileHash || null,
      outcome: {
        status: 'attached',
        evidenceType: evidence.evidenceType || null,
        sourceType: evidence.sourceType || null,
        evidenceRole: evidence.evidenceRole || null,
      },
    }),
  ]);
}

function journalCorrection(service, p, caseId, state, entry) {
  return journal(service, p, caseId, [
    caseEvent('correction', state, {
      objectRef: `correction:${entry.id}`,
      objectVersion: Number.isInteger(state?.turn) ? state.turn : null,
      outcome: {
        field: entry.field,
        reasonKind: entry.reason?.kind || null,
        changed: list(entry.consequences?.changed),
      },
    }),
  ]);
}

function journalCorrectionReview(service, p, caseId, state, correctionId, decision) {
  return journal(service, p, caseId, [
    caseEvent('correction_review', state, {
      objectRef: `correction:${correctionId}`,
      objectVersion: Number.isInteger(state?.turn) ? state.turn : null,
      outcome: { decision },
    }),
  ]);
}

const gateField = (state, itemId) =>
  GATE_FIELDS.find((field) => itemId && state?.[field]?.itemId === itemId) || null;

function settleGate(state, field, decision, event) {
  const next = { ...state, [field]: { ...state[field], ...decision } };
  const settled = DECISION_BY_GATE[decision.status];
  if (field !== 'decisionRequest' || !settled) return next;
  const { SETTLED_DECISIONS } = require('./case-state');
  const named = new Set(list(event.payload?.decisions));
  next.decisions = list(state.decisions).map((row) =>
    SETTLED_DECISIONS.has(row.status) || (named.size && !named.has(row.statement))
      ? row
      : { ...row, status: settled, gateItemId: event.itemId }
  );
  return next;
}

// A resolved HITL item that names a case (hitl.item.resolved): the gate decision enters the
// case journal and, for the case's own decision or triage gate, the case itself, so its
// readiness follows the decision. Once written back, a repeated event changes nothing.
async function gateWriteBack(service, event) {
  const caseId = event?.payload?.caseId;
  if (!caseId || !event.tenantId || !event.itemId) return null;
  const tenantId = event.tenantId;
  const state = await service.store.getCaseState({ tenantId, caseId });
  if (!state) return null;
  const field = gateField(state, event.itemId);
  if (field && state[field].status) return null;
  const decision = {
    status: event.status,
    actorId: event.resolvedBy || 'system',
    at: event.resolvedAt || new Date().toISOString(),
    reason: event.comment || null,
  };
  const p = { tenantId, actorId: decision.actorId, roles: list(event.resolverRoles) };
  await journal(service, p, caseId, [
    caseEvent('gate_decision', state, {
      objectRef: `hitl:${event.itemId}`,
      objectVersion: decision.at,
      outcome: { kind: event.kind || null, gate: field, ...decision },
    }),
  ]);
  if (!field) return { journaled: true, writtenBack: false };
  const saved = await service.store.saveCaseState({
    tenantId,
    caseId,
    caseState: settleGate(state, field, decision, event),
  });
  if (!saved) throw new Error('Case changed meanwhile');
  return { journaled: true, writtenBack: true, field };
}

// A gate resolved while its event was missed (for example before this write-back existed): the
// HITL item is the record; its last resolving intervention is written back like the event.
async function reconcileGates(service, ctx, p, caseId, state) {
  let current = state;
  for (const field of GATE_FIELDS) {
    const request = current?.[field];
    if (!request?.itemId || request.status) continue;
    const item = (await ctx.call('hitl.get', { id: request.itemId }).catch(() => null))?.item;
    if (!item || !RESOLVED_GATE.has(item.status)) continue;
    const last = list(item.agent_interventions).findLast((row) => row.action === item.status) || {};
    await gateWriteBack(service, {
      itemId: request.itemId,
      tenantId: p.tenantId,
      kind: item.kind,
      status: item.status,
      resolvedAt: item.resolvedAt || last.at,
      comment: last.comment || null,
      resolvedBy: last.actor || null,
      resolverRoles: last.roles || [],
      payload: item.payload,
    });
    current = await service.store.getCaseState({ tenantId: p.tenantId, caseId });
  }
  return current;
}

// What keeps a case open: a discarded case, an open decision or triage gate, a correction
// without its second review.
function closeBlockers(routerState, state) {
  const blockers = routerState?.disposition === 'discarded' ? [{ kind: 'case_discarded' }] : [];
  for (const field of GATE_FIELDS) {
    if (state?.[field] && !state[field].status)
      blockers.push({ kind: 'gate_open', gate: field, itemId: state[field].itemId || null });
  }
  for (const row of list(state?.envelopeCorrections)) {
    if (!row.review) blockers.push({ kind: 'correction_unreviewed', correctionId: row.id });
  }
  return blockers;
}

// POST /cases/:caseId/close: with a reason; rejected (409, journaled) while a gate is open or a
// correction is unreviewed, otherwise journaled and closed.
async function closeCase(service, ctx, p) {
  const { caseId, reason } = ctx.params;
  const routerState = await service.loadVisibleCase(ctx, p, caseId);
  if (routerState.disposition === 'closed')
    return { caseId, closed: true, alreadyClosed: true, closedAt: routerState.closedAt };
  const stored = await service.store.getCaseState({ tenantId: p.tenantId, caseId });
  const state = await reconcileGates(service, ctx, p, caseId, stored);
  const blockers = closeBlockers(routerState, state);
  const base = { objectRef: `case:${caseId}`, objectVersion: routerState.caseStateVersion };
  if (blockers.length) {
    await journal(service, p, caseId, [
      caseEvent('closing_rejected', state, { ...base, outcome: { reason, blockers } }),
    ]);
    throw new Errors.MoleculerClientError(
      'The case has an open gate or an unreviewed correction',
      409,
      'WORKBENCH_CLOSE_BLOCKED',
      { blockers }
    );
  }
  await journal(service, p, caseId, [
    caseEvent('closing', state, { ...base, outcome: { reason } }),
  ]);
  const closed = await ctx.call('domain-router.close', { cetCaseId: caseId, reason });
  return { caseId, closed: true, closedAt: closed.closedAt };
}

function referenceResolver(ctx, { caseId, state, evidenceIds }) {
  const corrections = new Set(list(state?.envelopeCorrections).map((row) => row.id));
  const gates = new Set(GATE_FIELDS.map((field) => state?.[field]?.itemId).filter(Boolean));
  const resolvers = {
    case: (id) => id === caseId,
    evidence: (id) => evidenceIds.has(id),
    correction: (id) => corrections.has(id),
    hitl: async (id) =>
      gates.has(id) || Boolean(await ctx.call('hitl.get', { id }).catch(() => null)),
  };
  return async (ref) => {
    const at = ref.indexOf(':');
    const resolve = at > 0 && resolvers[ref.slice(0, at)];
    return resolve ? resolve(ref.slice(at + 1)) : false;
  };
}

// GET /cases/:caseId/audit: the ordered journal of a visible case and its verification.
async function caseAuditView(service, ctx) {
  const p = principal(ctx, ctx.params);
  const { caseId } = ctx.params;
  await service.loadVisibleCase(ctx, p, caseId);
  const owner = router(service);
  const state = await service.store.getCaseState({ tenantId: p.tenantId, caseId });
  const evidenceIds = new Set(
    (await service.store.listEvidence({ tenantId: p.tenantId, caseId })).map(
      (row) => row.evidenceId
    )
  );
  const entries = await owner.caseAuditEntries(p, caseId);
  const verify = await owner.verifyCaseAudit(
    p,
    caseId,
    referenceResolver(ctx, { caseId, state, evidenceIds })
  );
  return { caseId, entries, verify };
}

module.exports = {
  caseAuditView,
  closeBlockers,
  closeCase,
  gateWriteBack,
  journalCorrection,
  journalCorrectionReview,
  journalEvidence,
  settleGate,
};
