'use strict';

// Prioritised routing over the tenant's stored cases (RFP FR-ROU-006): urgency, deadline and
// impact order the cases, the capacity of the functions in the organisation model shows where a
// function carries more open cases than it can hold, and a deputy or competence with free capacity
// is suggested from the case's own route. Cases and functions only, never persons (FR-AUD-004).

const { envelopeOf, readinessOf } = require('./case-state');

const URGENCY_RANK = { kritisch: 3, hoch: 2, normal: 1, offen: 1, niedrig: 0 };
const DAY_MS = 86400000;
const NOTE = 'Priorisierung von Fällen und Funktionen; keine Bewertung einzelner Personen.';

const key = (value) =>
  String(value || '')
    .trim()
    .toLowerCase();

// A deadline the case names as a calendar date (ISO or German format); a relative wording such as
// "in fünf Tagen" has no fixed date and stays text. A format check, not a reading of the content.
function deadlineDate(value) {
  const text = String(value || '');
  const iso = /\b(\d{4})-(\d{2})-(\d{2})\b/u.exec(text);
  const german = /\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/u.exec(text);
  let parts = null;
  if (iso) parts = [iso[1], iso[2], iso[3]];
  else if (german) parts = [german[3], german[2], german[1]];
  if (!parts) return null;
  const time = Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  return Number.isFinite(time) ? time : null;
}

// Days until a deadline counted in calendar days of the utility's time zone: a deadline today is
// due today until the day ends, not overdue from its first hour.
const TIME_ZONE = process.env.CET_TIME_ZONE || 'Europe/Berlin';

function calendarDay(now, timeZone = TIME_ZONE) {
  const [year, month, day] = new Intl.DateTimeFormat('en-CA', { timeZone })
    .format(new Date(now))
    .split('-')
    .map(Number);
  return Date.UTC(year, month - 1, day);
}

// Calendar days from today to a dated deadline; null when the deadline has no fixed date.
function daysLeftOf(deadline, now) {
  const due = deadlineDate(deadline);
  return due == null ? null : Math.round((due - calendarDay(now)) / DAY_MS);
}

// Capacity per function from the model's active assignments (open cases the function can hold).
function capacities(model, now) {
  const result = new Map();
  for (const row of model?.assignments || []) {
    if (!Number.isInteger(row.capacity) || row.capacity <= 0) continue;
    const from = row.validFrom ? Date.parse(row.validFrom) : -Infinity;
    const to = row.validTo ? Date.parse(row.validTo) + DAY_MS : Infinity;
    if (now < from || now >= to) continue;
    const fn = key(row.function);
    result.set(fn, Math.max(result.get(fn) || 0, row.capacity));
  }
  return result;
}

// The human review the case waits for (UAT ROU-006): triage of an open responsibility or a
// decision the organisation model assigns, with the role it went to.
function hitlOf(state) {
  const pending = [
    state.triageRequest && { kind: 'routing-triage', ...state.triageRequest },
    state.decisionRequest && { kind: 'decision-escalation', ...state.decisionRequest },
  ].filter(Boolean);
  return pending.map((row) => ({
    kind: row.kind,
    itemId: row.itemId || null,
    role: row.role || '',
  }));
}

function caseRow(doc, now) {
  const state = doc.caseState || {};
  const envelope = envelopeOf(state);
  const route = envelope.route || {};
  return {
    caseId: doc.caseId || null,
    processFamily: envelope.processFamily || 'nicht eingeordnet',
    caseType: envelope.caseType || '',
    function: route.primary || '',
    alternatives: route.alternatives || [],
    urgency: envelope.urgency || 'offen',
    deadline: envelope.deadline || '',
    daysLeft: daysLeftOf(envelope.deadline, now),
    ownerGap: Boolean(route.ownerGap),
    confidence: Number.isFinite(route.confidence) ? route.confidence : null,
    uncertainties: route.uncertainties || [],
    hitl: hitlOf(state),
    violations: (state.violations || []).length,
    readiness: readinessOf(state).level,
    createdAt: doc.createdAt || '',
  };
}

function compare(a, b) {
  return (
    (URGENCY_RANK[b.urgency] ?? 1) - (URGENCY_RANK[a.urgency] ?? 1) ||
    (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity) ||
    Number(b.ownerGap) - Number(a.ownerGap) ||
    b.violations - a.violations ||
    String(a.createdAt).localeCompare(String(b.createdAt))
  );
}

function deadlineReason(daysLeft) {
  if (daysLeft < 0) return 'Frist überschritten';
  if (daysLeft === 0) return 'Frist heute';
  return daysLeft === 1 ? 'Frist morgen' : `Frist in ${daysLeft} Tagen`;
}

function reasonsOf(row, load, capacity) {
  const reasons = [`Dringlichkeit ${row.urgency}`];
  if (row.daysLeft != null) reasons.push(deadlineReason(row.daysLeft));
  else if (row.deadline) reasons.push(`Frist ${row.deadline} (ohne festes Datum)`);
  if (row.ownerGap) reasons.push('offene Zuständigkeit');
  if (row.violations) reasons.push(`${row.violations} verhinderte Regelverstöße`);
  if (capacity && load > capacity)
    reasons.push(`Funktion ${row.function} über Kapazität (${load} von ${capacity})`);
  return reasons;
}

/**
 * The tenant's cases in priority order with their reasons, and the open cases per function
 * against its capacity. `model` is the organisation model in force (may be empty).
 */
function priorities(docs, { model = null, now = Date.now(), limit = 50 } = {}) {
  const rows = (Array.isArray(docs) ? docs : []).map((doc) => caseRow(doc, now));
  const caps = capacities(model, now);
  const load = new Map();
  for (const row of rows)
    if (row.function) load.set(key(row.function), (load.get(key(row.function)) || 0) + 1);
  const spare = (fn) => caps.has(key(fn)) && (load.get(key(fn)) || 0) < caps.get(key(fn));
  const cases = rows.toSorted(compare).map((row) => {
    const capacity = caps.get(key(row.function)) || null;
    const open = load.get(key(row.function)) || 0;
    const overloaded = Boolean(capacity && open > capacity);
    return {
      caseId: row.caseId,
      processFamily: row.processFamily,
      caseType: row.caseType,
      function: row.function,
      alternatives: row.alternatives,
      confidence: row.confidence,
      uncertainties: row.uncertainties,
      ownerGap: row.ownerGap,
      hitl: row.hitl,
      urgency: row.urgency,
      deadline: row.deadline,
      daysLeft: row.daysLeft,
      readiness: row.readiness,
      reasons: reasonsOf(row, open, capacity),
      suggestedFunction: overloaded ? row.alternatives.find(spare) || null : null,
    };
  });
  const functions = [...load.entries()]
    .map(([fn, open]) => {
      const name = rows.find((row) => key(row.function) === fn)?.function || fn;
      const capacity = caps.get(fn) || null;
      return { function: name, open, capacity, overloaded: Boolean(capacity && open > capacity) };
    })
    .toSorted((a, b) => b.open - a.open);
  return {
    generatedAt: new Date(now).toISOString(),
    cases: cases.slice(0, Math.max(1, limit)),
    functions,
    note: NOTE,
  };
}

module.exports = { calendarDay, daysLeftOf, deadlineDate, deadlineReason, hitlOf, priorities };
