'use strict';

// The core status of a case for the work list (RFP FR-UI-002): readiness, route and responsible
// function, deadline, evidence gaps, next step and review boundary per case, so a list row says
// what the case is ready for and what it waits on without opening the detail view. Every fact is
// read from the same helpers the detail view GET /cases/:id/state uses (readinessOf, envelopeOf,
// caseStateView, the priority list's deadline and HITL helpers); nothing is derived a second time.
// An unknown fact is named as unknown, never left out; a viewer without access to the case
// content sees each content fact as not visible.

const { caseStateView, envelopeOf, readinessOf } = require('./case-state');
const { daysLeftOf, deadlineReason, hitlOf } = require('./case-priorities');

const CORE_STATUS_VERSION = 'case-core-status.v1';
const UNKNOWN = 'ungeklärt';
const RESTRICTED = 'nicht einsehbar';
const OWNER_GAP = 'Owner Gap: Zuständigkeit ungeklärt';
const NO_GAPS = 'keine offenen Lücken';
const MAX_GAP_LABELS = 3;
const MAX_LABEL = 120;
const HITL_LABEL = {
  'routing-triage': 'Triage der Zuständigkeit',
  'decision-escalation': 'Entscheidung der befugten Funktion',
};

const list = (value) => (Array.isArray(value) ? value : []);

function short(value) {
  const textValue = String(value || '')
    .replaceAll(/\s+/gu, ' ')
    .trim();
  return textValue.length > MAX_LABEL ? `${textValue.slice(0, MAX_LABEL - 1)}…` : textValue;
}

function statusOf(readiness) {
  return {
    level: readiness.level,
    allowedUse: readiness.allowedUse,
    label: `bereit für ${readiness.allowedUse}`,
    ruleVersion: readiness.ruleVersion,
  };
}

function routeLabel(route) {
  if (route.ownerGap) return OWNER_GAP;
  if (!route.primary) return UNKNOWN;
  return route.provisional ? `${route.primary} (vorläufig)` : route.primary;
}

function routeOf(route) {
  return {
    label: routeLabel(route),
    primary: route.primary || null,
    responsibleFunction: route.primary || (route.ownerGap ? OWNER_GAP : UNKNOWN),
    ownerGap: Boolean(route.ownerGap),
    provisional: Boolean(route.provisional),
    decisionBy: list(route.decisionBy),
  };
}

function deadlineOf(envelope, now) {
  const stated = short(envelope.deadline);
  if (!stated) return { label: UNKNOWN, known: false, value: null, daysLeft: null };
  const daysLeft = daysLeftOf(stated, now);
  const due = daysLeft == null ? 'ohne festes Datum' : deadlineReason(daysLeft);
  return { label: `${stated} (${due})`, known: true, value: stated, daysLeft };
}

function evidenceGapsOf(readiness) {
  const labels = list(readiness.missing).map(short).filter(Boolean);
  const shown = labels.slice(0, MAX_GAP_LABELS);
  const more = labels.length > shown.length ? [`+${labels.length - shown.length} weitere`] : [];
  return {
    count: labels.length,
    labels: shown,
    label: labels.length
      ? [`${labels.length}:`, [...shown, ...more].join('; ')].join(' ')
      : NO_GAPS,
  };
}

// The first open task of the case (the detail view's nextActions); without one, the first thing
// the next readiness stage needs, worded as the readiness note words it.
function nextStepOf(view, readiness) {
  const task = list(view.nextActions).find((row) => row.action);
  if (task) {
    const role = short(task.role) || UNKNOWN;
    return { label: `${short(task.action)} (Funktion: ${role})`, source: 'task', role };
  }
  const first = short(list(readiness.missing)[0]);
  if (first) return { label: `${first} klären`, source: 'readiness', role: null };
  return { label: UNKNOWN, source: 'none', role: null };
}

function reviewBoundaryOf(state, readiness) {
  const pending = hitlOf(state).map((row) => ({
    kind: row.kind,
    role: row.role || null,
    label: row.role ? `${HITL_LABEL[row.kind]} (${row.role})` : HITL_LABEL[row.kind],
  }));
  const blocked = list(readiness.blocked).map(short).filter(Boolean);
  const waiting = pending.length
    ? `wartet auf ${pending.map((row) => row.label).join('; ')}`
    : 'keine menschliche Prüfung angefordert';
  return {
    pending,
    blocked,
    label: blocked.length ? `${waiting}; gesperrt: ${blocked.join('; ')}` : waiting,
  };
}

function lineOf(core) {
  return [
    `Status: ${core.status.label}`,
    `Zuständig: ${core.route.label}`,
    `Frist: ${core.deadline.label}`,
    `Belegslücken: ${core.evidenceGaps.label}`,
    `Nächster Schritt: ${core.nextStep.label}`,
    `Prüfgrenze: ${core.reviewBoundary.label}`,
  ].join(' · ');
}

/**
 * The core status of one case for a list row. `caseState` is the stored case state of the
 * workbench (may be null for a case without one). With `contentAllowed: false` only the
 * restricted placeholder is returned and the case state is not read.
 */
function presentCaseCoreStatus(caseState, { contentAllowed = true, now = Date.now() } = {}) {
  if (!contentAllowed) return restrictedCaseCoreStatus();
  const state = caseState || {};
  const readiness = readinessOf(state);
  const envelope = envelopeOf(state);
  const core = {
    version: CORE_STATUS_VERSION,
    contentVisible: true,
    caseStateAvailable: Boolean(caseState),
    status: statusOf(readiness),
    route: routeOf(envelope.route || {}),
    deadline: deadlineOf(envelope, now),
    evidenceGaps: evidenceGapsOf(readiness),
    nextStep: nextStepOf(caseState ? caseStateView(state) : {}, readiness),
    reviewBoundary: reviewBoundaryOf(state, readiness),
  };
  return { ...core, line: lineOf(core) };
}

function restrictedCaseCoreStatus() {
  const hidden = { label: RESTRICTED };
  const core = {
    version: CORE_STATUS_VERSION,
    contentVisible: false,
    caseStateAvailable: null,
    status: { ...hidden, level: null, allowedUse: null, ruleVersion: null },
    route: {
      ...hidden,
      primary: null,
      responsibleFunction: RESTRICTED,
      ownerGap: null,
      provisional: null,
      decisionBy: [],
    },
    deadline: { ...hidden, known: null, value: null, daysLeft: null },
    evidenceGaps: { ...hidden, count: null, labels: [] },
    nextStep: { ...hidden, source: 'restricted', role: null },
    reviewBoundary: { ...hidden, pending: [], blocked: [] },
  };
  return { ...core, line: lineOf(core) };
}

module.exports = {
  CORE_STATUS_VERSION,
  OWNER_GAP,
  RESTRICTED,
  UNKNOWN,
  presentCaseCoreStatus,
  restrictedCaseCoreStatus,
};
