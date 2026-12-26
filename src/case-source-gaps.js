'use strict';

// A source that fails in a turn of a case (RFP IR-005) leaves a visible gap in the case, never a
// silent loss: the case keeps one entry per failed source (sourceOutages) with the kind of failure,
// the number of failed reads, first and last time and the reference of the turn. The next turn of
// the case reads its sources again; that read is the retry. A source that answers again (with or
// without hits) has recovered and its entry goes. While an entry is open the case stays at review
// (readinessOf) and the answer says so. A gap that persists through the retry limit is reported
// to the responsible role once per episode; a later failure after recovery is a new episode.
// Everything here follows from the turn's own source results, never from the model.

const { FAULTS, sourceLabel } = require('./turn-source-faults');
const { roleLabel } = require('./role-labels');

const ANSWERED = new Set(['available', 'missing']);
const DEFAULT_RETRY_LIMIT = 3;
const DEFAULT_ROLE = 'ROLE_TENANT_ADMIN';
const MAX_ENTRIES = 20;
const DUE_MS = 24 * 60 * 60 * 1000;
// While a gap is open, the confidence a case reports is capped (UAT IR-005 recheck: 0.95 and 1.0
// with a required source down). 0.6 is the lowest value of the band "mittel" (niedrig below 0.6,
// mittel below 0.8, hoch from 0.8; src/model-regression.js), so such a case never reads "hoch".
const SOURCE_GAP_CONFIDENCE_CAP = 0.6;
const CAP_TEXT = SOURCE_GAP_CONFIDENCE_CAP.toLocaleString('de-DE');

const list = (value) => (Array.isArray(value) ? value : []);

function retryLimit(env = process.env) {
  const value = Number(env.CET_SOURCE_OUTAGE_RETRY_LIMIT);
  return Number.isInteger(value) && value >= 1 ? value : DEFAULT_RETRY_LIMIT;
}

function reportRole(env = process.env) {
  return String(env.CET_SOURCE_OUTAGE_ROLE || '').trim() || DEFAULT_ROLE;
}

// The sources this turn actually read: a reused or skipped entry (called: false) says nothing
// about this turn.
function turnReads(trace) {
  return list(trace)
    .filter((entry) => entry && entry.called !== false && (entry.source || entry.name))
    .map((entry) => ({ source: String(entry.source || entry.name), status: entry.status }));
}

// The open gaps after a turn. A source that failed and answered in the same turn stays open: the
// safe side wins.
function trackSourceGaps(state, trace, { at = new Date().toISOString(), reference = '' } = {}) {
  if (!state) return state;
  const failed = new Map();
  const answered = new Set();
  for (const read of turnReads(trace)) {
    if (FAULTS.has(read.status)) failed.set(read.source, read.status);
    else if (ANSWERED.has(read.status)) answered.add(read.source);
  }
  const previous = list(state.sourceOutages);
  if (!failed.size && !previous.some((row) => answered.has(row.source))) return state;
  const open = new Map(
    previous
      .filter((row) => failed.has(row.source) || !answered.has(row.source))
      .map((row) => [row.source, row])
  );
  for (const [source, status] of failed) {
    const prior = open.get(source);
    open.set(
      source,
      prior
        ? {
            ...prior,
            status,
            attempts: (Number(prior.attempts) || 0) + 1,
            lastAt: at,
            reference: reference || prior.reference || '',
          }
        : { source, status, attempts: 1, firstAt: at, lastAt: at, reference }
    );
  }
  return { ...state, sourceOutages: [...open.values()].slice(0, MAX_ENTRIES) };
}

function joined(names) {
  if (names.length < 2) return names.join('');
  return `${names.slice(0, -1).join(', ')} und ${names.at(-1)}`;
}

// "<Quelle> nicht erreichbar ist" / "<A> und <B> nicht erreichbar sind".
const unreachableText = (names) =>
  `${joined(names)} nicht erreichbar ${names.length > 1 ? 'sind' : 'ist'}`;

const labelsOf = (rows) => [...new Set(rows.map((row) => sourceLabel(row.source)))];

// The confidence cap of a case: the cap and the German labels of the sources it rests on, or null
// without an open gap. Applied by the case envelope (src/case-state.js envelopeOf).
function confidenceCap(state) {
  const sources = labelsOf(list(state?.sourceOutages));
  return sources.length ? { max: SOURCE_GAP_CONFIDENCE_CAP, sources } : null;
}

// The fixed note of a turn while a gap is open.
function safeStateNote(state) {
  const names = labelsOf(list(state?.sourceOutages));
  if (!names.length) return '';
  return (
    `Sicherer Zustand: Die Einschätzung ist vorläufig, weil ${unreachableText(names)}. ` +
    `Bis dahin ist ihre Konfidenz auf höchstens ${CAP_TEXT} ` +
    '(mittel) begrenzt, Einordnung und Route bleiben vorläufig, und nichts wird freigegeben oder ' +
    'versendet.'
  );
}

function reportItem(row, { caseId, role, now }) {
  return {
    kind: 'source-outage',
    responsibleRole: role,
    requiredResolverRoles: [role],
    severity: 'warning',
    dueAt: new Date(now + DUE_MS).toISOString(),
    originService: 'workbench',
    originAction: 'source-outage',
    // Names and counts only, never request content.
    payload: {
      caseId: caseId || null,
      source: sourceLabel(row.source),
      attempts: row.attempts,
      firstAt: row.firstAt,
      reference: row.reference || '',
    },
  };
}

// Reports each gap at the retry limit once to the responsible role. A failed report never breaks
// the turn: it is logged and tried again with the next turn.
async function reportPersistentGaps(
  call,
  { caseId, caseState, logger, env = process.env, now = Date.now() } = {}
) {
  const rows = list(caseState?.sourceOutages);
  const limit = retryLimit(env);
  const due = rows.filter((row) => Number(row.attempts) >= limit && !row.escalatedItemId);
  if (!due.length) return { caseState, note: '' };
  const role = reportRole(env);
  const results = await Promise.all(
    due.map((row) =>
      Promise.resolve()
        .then(() => call('hitl.create', reportItem(row, { caseId, role, now })))
        .then((created) => [row.source, String(created?.item?.id || created?.id || 'created')])
        .catch((error) => {
          logger?.warn?.(`Source gap report failed: ${error.message}`);
          return null;
        })
    )
  );
  const reported = new Map(results.filter(Boolean));
  if (!reported.size) return { caseState, note: '' };
  const names = labelsOf(due.filter((row) => reported.has(row.source)));
  return {
    caseState: {
      ...caseState,
      sourceOutages: rows.map((row) =>
        reported.has(row.source) ? { ...row, escalatedItemId: reported.get(row.source) } : row
      ),
    },
    note:
      `${joined(names)} ${names.length > 1 ? 'sind' : 'ist'} nach wiederholten Versuchen weiterhin nicht ` +
      `erreichbar; ich habe das an die zuständige Rolle (${roleLabel(role)}) gemeldet.`,
  };
}

module.exports = {
  DEFAULT_RETRY_LIMIT,
  SOURCE_GAP_CONFIDENCE_CAP,
  confidenceCap,
  reportPersistentGaps,
  retryLimit,
  safeStateNote,
  trackSourceGaps,
  unreachableText,
};
