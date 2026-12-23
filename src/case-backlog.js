'use strict';

// Backlog and aging over the tenant's stored cases (Klärfall-Kern VL-26): how old each case is, how
// long it has been idle, what it waits for (blocker class), whether its review day has passed, and
// whether it is open, closed or reopened; per responsible role. Cases and roles only, never persons.

const { envelopeOf } = require('./case-state');
const { calendarDay } = require('./case-priorities');
const { emptyCore, emptyLifecycle } = require('./case-core');

const DAY_MS = 86400000;
const NOTE = 'Rückstand und Alter von Fällen je Rolle; keine Bewertung einzelner Personen.';

// What a blocker class means for the backlog: the case waits for something, or is held by a fault.
const BLOCKER_FAMILIES = {
  keiner: 'kein Hemmnis',
  angabe_fehlt: 'wartet auf Angabe',
  rueckmeldung_extern: 'wartet auf Rückmeldung',
  rueckmeldung_intern: 'wartet auf Rückmeldung',
  entscheidung_offen: 'wartet auf Entscheidung',
  datenfehler: 'Störung',
  systemfehler: 'Störung',
  kapazitaet: 'Kapazität',
};
const AGE_BANDS = [
  { label: 'bis 7 Tage', max: 7 },
  { label: '8 bis 30 Tage', max: 30 },
  { label: 'über 30 Tage', max: Infinity },
];

const key = (value) =>
  String(value || '')
    .trim()
    .toLowerCase();

const isDay = (value) => /^\d{4}-\d{2}-\d{2}$/u.test(String(value || ''));
function dayOf(value) {
  const [year, month, day] = value.split('-').map(Number);
  return Date.UTC(year, month - 1, day);
}

function daysSince(iso, today) {
  const time = Date.parse(iso || '');
  return Number.isFinite(time)
    ? Math.max(0, Math.round((today - calendarDay(time)) / DAY_MS))
    : null;
}

// The review day of the case: the one of its primary next action, else the earliest control day of
// an open next action.
function reviewDayOf(state, core) {
  if (isDay(core.primaryNextAction?.reviewDay)) return core.primaryNextAction.reviewDay;
  const days = (state.nextActions || []).map((row) => row.controlDay).filter(isDay);
  return days.toSorted()[0] || '';
}

function caseRow(doc, today) {
  const state = doc.caseState || {};
  const core = { ...emptyCore(), ...state.core };
  const lifecycle = { ...emptyLifecycle(), ...state.lifecycle };
  const envelope = envelopeOf(state);
  const reviewDay = reviewDayOf(state, core);
  const overdue = reviewDay ? Math.round((today - dayOf(reviewDay)) / DAY_MS) : null;
  const blockerClass = BLOCKER_FAMILIES[core.blockerClass] ? core.blockerClass : 'keiner';
  return {
    caseId: doc.caseId || null,
    processFamily: envelope.processFamily || 'nicht eingeordnet',
    caseType: envelope.caseType || '',
    role: core.primaryNextAction?.ownerRole || envelope.route?.primary || '',
    state: lifecycle.state,
    ageDays: daysSince(doc.createdAt, today),
    idleDays: daysSince(doc.updatedAt || doc.createdAt, today),
    blockerClass,
    blockerFamily: BLOCKER_FAMILIES[blockerClass],
    nextAction: core.primaryNextAction?.action || '',
    reviewDay,
    reviewOverdueDays: overdue != null && overdue > 0 ? overdue : null,
    lastSecuredStep: core.lastSecuredStep?.step || '',
    targetState: core.targetState || '',
  };
}

const matchesRole = (row, role) => {
  const wanted = key(role);
  if (!wanted) return true;
  const own = key(row.role);
  return Boolean(own) && (own === wanted || own.includes(wanted) || wanted.includes(own));
};

const tally = (rows, pick) =>
  rows.reduce((acc, row) => ({ ...acc, [pick(row)]: (acc[pick(row)] || 0) + 1 }), {});

function summaryOf(rows) {
  const active = rows.filter((row) => row.state !== 'closed');
  return {
    total: rows.length,
    byState: { open: 0, closed: 0, reopened: 0, ...tally(rows, (row) => row.state) },
    waiting: active.filter((row) => row.blockerClass !== 'keiner').length,
    reviewOverdue: active.filter((row) => row.reviewOverdueDays).length,
    withoutReviewDay: active.filter((row) => !row.reviewDay).length,
    byBlockerFamily: tally(active, (row) => row.blockerFamily),
    byAge: tally(
      active.filter((row) => row.ageDays != null),
      (row) => AGE_BANDS.find((band) => row.ageDays <= band.max).label
    ),
  };
}

// Overdue reviews first (longest overdue first), then the longest idle.
const compare = (a, b) =>
  (b.reviewOverdueDays || 0) - (a.reviewOverdueDays || 0) ||
  (b.idleDays ?? -1) - (a.idleDays ?? -1) ||
  String(a.caseId).localeCompare(String(b.caseId));

/**
 * The tenant's backlog: summary, open cases per role and the cases themselves (closed ones only
 * with `includeClosed`). `role` narrows to cases whose responsible role matches.
 */
function backlog(docs, { now = Date.now(), role = '', includeClosed = false, limit = 50 } = {}) {
  const today = calendarDay(now);
  const rows = (Array.isArray(docs) ? docs : [])
    .map((doc) => caseRow(doc, today))
    .filter((row) => matchesRole(row, role));
  const roles = new Map();
  for (const row of rows.filter((entry) => entry.state !== 'closed')) {
    const name = row.role || 'ohne Rolle';
    const entry = roles.get(key(name)) || { role: name, open: 0, waiting: 0, reviewOverdue: 0 };
    entry.open += 1;
    if (row.blockerClass !== 'keiner') entry.waiting += 1;
    if (row.reviewOverdueDays) entry.reviewOverdue += 1;
    roles.set(key(name), entry);
  }
  return {
    generatedAt: new Date(now).toISOString(),
    role: role || null,
    summary: summaryOf(rows),
    roles: [...roles.values()].toSorted((a, b) => b.open - a.open),
    cases: rows
      .filter((row) => includeClosed || row.state !== 'closed')
      .toSorted(compare)
      .slice(0, Math.max(1, limit)),
    note: NOTE,
  };
}

const countLine = (counts) =>
  Object.entries(counts)
    .map(([name, count]) => `${name} ${count}`)
    .join(', ') || 'keine';

function caseLine(row) {
  const parts = [`${row.caseId} (${row.processFamily})`, row.state];
  if (row.role) parts.push(`Rolle ${row.role}`);
  if (row.ageDays != null) parts.push(`${row.ageDays} Tage alt, seit ${row.idleDays} Tagen ruhend`);
  parts.push(row.blockerFamily);
  if (row.reviewOverdueDays)
    parts.push(`Wiedervorlage ${row.reviewDay} seit ${row.reviewOverdueDays} Tagen überfällig`);
  else if (row.reviewDay) parts.push(`Wiedervorlage ${row.reviewDay}`);
  else parts.push('ohne Wiedervorlage');
  if (row.nextAction) parts.push(`nächster Schritt: ${row.nextAction}`);
  return `- ${parts.join('; ')}`;
}

const roleLine = (r) =>
  `${r.role} ${r.open} offen (${r.waiting} wartend, ${r.reviewOverdue} überfällig)`;

// The backlog as one evidence item for a chat answer; figures only for management roles, like the
// pilot metrics.
function backlogEvidence(docs, roles, { role = '', now = Date.now(), mayRead } = {}) {
  const head = role
    ? `Rückstand und Alter der Fälle für die Rolle „${role}“.`
    : 'Rückstand und Alter der Fälle des Mandanten.';
  if (!mayRead(roles))
    return `${head} Die Übersicht liegt vor, ist aber Rollen mit Prozess- oder Mandantenverantwortung vorbehalten; für die Rolle der fragenden Person wird sie nicht ausgewiesen. ${NOTE}`;
  const result = backlog(docs, { now, role, limit: 10 });
  const s = result.summary;
  if (!s.total) return `${head} Keine Fälle${role ? ' für diese Rolle' : ''}. ${NOTE}`;
  return [
    head,
    `Fälle: ${s.total} (offen ${s.byState.open}, wieder geöffnet ${s.byState.reopened}, abgeschlossen ${s.byState.closed}).`,
    `Nicht abgeschlossen: ${s.waiting} warten, ${s.reviewOverdue} mit überfälliger Wiedervorlage, ${s.withoutReviewDay} ohne Wiedervorlage.`,
    `Hemmnisse: ${countLine(s.byBlockerFamily)}. Alter: ${countLine(s.byAge)}.`,
    `Je Rolle: ${result.roles.map(roleLine).join('; ') || 'keine'}.`,
    'Älteste Rückstände zuerst:',
    ...result.cases.map(caseLine),
    NOTE,
  ].join('\n');
}

module.exports = { BLOCKER_FAMILIES, backlog, backlogEvidence };
