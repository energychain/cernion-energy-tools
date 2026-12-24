'use strict';

// Pilot metrics over the stored case states (RFP FR-UI-005/006, NFR-002, prospect "Prüfgrößen"):
// routing coverage, open responsibilities, triage hand-overs, correction effort, time to a
// routed hand-over, readiness and prevented violations, per process family. Only process
// families and functions appear, never persons; groups below the minimum size are folded
// together, and below it in total nothing is reported (FR-AUD-004).

const { envelopeOf, readinessOf } = require('./case-state');

const minGroup = (env = process.env) => Math.max(2, Number(env.CET_METRICS_MIN_GROUP) || 5);

const median = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};

function caseFacts(doc) {
  const state = doc.caseState || {};
  const envelope = envelopeOf(state);
  const route = envelope.route || {};
  const handoverMs =
    doc.firstRoutedAt && doc.createdAt
      ? Math.max(0, Date.parse(doc.firstRoutedAt) - Date.parse(doc.createdAt))
      : null;
  return {
    processFamily: envelope.processFamily || 'nicht eingeordnet',
    routed: Boolean(route.primary),
    routedByModel: Boolean(route.primary && route.basis),
    ownerGap: Boolean(route.ownerGap),
    triaged: Boolean(state.triageRequest),
    corrections: (state.envelopeCorrections || []).map((row) => row.field),
    readiness: readinessOf(state).level,
    violations: (state.violations || []).map((row) => row.rule).filter(Boolean),
    handoverMs: Number.isFinite(handoverMs) ? handoverMs : null,
  };
}

function summarize(facts) {
  const count = (pick) => facts.filter(pick).length;
  const tally = (values) =>
    values.reduce((acc, value) => ({ ...acc, [value]: (acc[value] || 0) + 1 }), {});
  const handovers = facts.map((row) => row.handoverMs).filter((value) => value != null);
  return {
    cases: facts.length,
    routed: count((row) => row.routed),
    routedByOrganisationModel: count((row) => row.routedByModel),
    routingCoverage: facts.length
      ? Math.round((count((row) => row.routed) / facts.length) * 100) / 100
      : null,
    openResponsibility: count((row) => row.ownerGap),
    handedToTriage: count((row) => row.triaged),
    casesWithCorrection: count((row) => row.corrections.length),
    correctionsByField: tally(facts.flatMap((row) => row.corrections)),
    medianHandoverMinutes:
      median(handovers) == null ? null : Math.round((median(handovers) / 60000) * 10) / 10,
    readiness: tally(facts.map((row) => row.readiness)),
    preventedViolations: tally(facts.flatMap((row) => row.violations)),
  };
}

function pilotMetrics(docs, { env = process.env } = {}) {
  const k = minGroup(env);
  const facts = (Array.isArray(docs) ? docs : []).map(caseFacts);
  if (facts.length < k)
    return { minGroupSize: k, suppressed: true, reason: `weniger als ${k} Fälle`, groups: [] };
  const byFamily = new Map();
  for (const row of facts)
    byFamily.set(row.processFamily, [...(byFamily.get(row.processFamily) || []), row]);
  const groups = [];
  const folded = [];
  for (const [processFamily, rows] of byFamily)
    if (rows.length >= k) groups.push({ processFamily, ...summarize(rows) });
    else folded.push(...rows);
  if (folded.length >= k)
    groups.push({ processFamily: 'weitere (zusammengefasst)', ...summarize(folded) });
  else if (folded.length)
    groups.push({ processFamily: 'weitere (unter Mindestgröße, nicht ausgewiesen)', cases: null });
  return {
    minGroupSize: k,
    suppressed: false,
    total: summarize(facts),
    groups: groups.toSorted((a, b) => (b.cases || 0) - (a.cases || 0)),
    purpose: 'Prozessqualität im Pilot; keine Auswertung einzelner Personen.',
  };
}

// Roles that see the pilot metrics, in the API and in the chat.
const METRICS_ROLES = new Set([
  'ROLE_TENANT_ADMIN',
  'ROLE_PROCESS_OWNER',
  'ROLE_ADMIN',
  'ROLE_UTILITY_HQ',
  // Read-only management view, e.g. a deputy of the management without decision rights.
  'ROLE_MANAGEMENT',
  'ROLE_MANAGEMENT_READ',
]);
const mayReadMetrics = (roles = []) => roles.some((role) => METRICS_ROLES.has(role));

const LIMITS =
  'Grenzen: nur Prozessfamilien und Funktionen, nie einzelne Personen; Gruppen unter der Mindestgröße werden zusammengefasst oder nicht ausgewiesen.';

function groupLine(group) {
  if (group.cases == null) return `- ${group.processFamily}`;
  const parts = [
    `${group.cases} Fälle`,
    `zugeordnet ${group.routed} (davon nach Organisationsmodell ${group.routedByOrganisationModel})`,
    `offene Zuständigkeit ${group.openResponsibility}`,
    `an Triage ${group.handedToTriage}`,
    `mit Korrektur ${group.casesWithCorrection}`,
  ];
  if (group.medianHandoverMinutes != null)
    parts.push(`Median bis Übergabe ${group.medianHandoverMinutes} min`);
  return `- ${group.processFamily}: ${parts.join(', ')}`;
}

// The metrics as one evidence item for a chat answer (UAT AUD-004: the chat found no figures
// although the API held them). Without a management role only purpose and limits are given.
function metricsEvidence(docs, roles, { env = process.env } = {}) {
  const k = minGroup(env);
  const head = `Pilot-Kennzahlen des Mandanten (Zweck: Prozessqualität im Pilot; Mindestgruppengröße ${k}).`;
  if (!mayReadMetrics(roles))
    return `${head} Die Zahlen liegen vor, sind aber Rollen mit Prozess- oder Mandantenverantwortung vorbehalten; für die Rolle der fragenden Person werden sie nicht ausgewiesen. Wer die Verteilung braucht, fragt bei einer dieser Rollen an. ${LIMITS}`;
  const result = pilotMetrics(docs, { env });
  if (result.suppressed) return `${head} Nicht ausgewiesen: ${result.reason}. ${LIMITS}`;
  return [
    head,
    groupLine({ processFamily: 'gesamt', ...result.total }),
    ...result.groups.map(groupLine),
    LIMITS,
  ].join('\n');
}

module.exports = { caseFacts, pilotMetrics, mayReadMetrics, metricsEvidence, median };
