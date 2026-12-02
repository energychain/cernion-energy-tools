'use strict';

// Clarification path for inputs CET cannot process (RFP FR-INT-005). A damaged, unreadable or
// only partly readable attachment no longer fails the turn: it becomes an intake issue that names
// the file, the reason and what is needed. The case keeps the issue open until a readable version
// of the file arrives, and the answer says so instead of working as if the content were known.

const ISSUE_LIMIT = 20;
const REASON_LIMIT = 240;

// Client errors of the file channel are content problems of the original (damaged, no text,
// over budget). Access, identity and infrastructure errors still fail the turn.
const CONTENT_STATUSES = new Set([413, 422]);
function contentError(error) {
  return error?.type === 'FILE_CHANNEL_INVALID' && CONTENT_STATUSES.has(Number(error.code));
}

const fileName = (ref = {}) => String(ref.name || ref.fileId || 'Datei').slice(0, 160);

function unreadableIssue(ref, error) {
  return {
    fileId: ref?.fileId || null,
    name: fileName(ref),
    status: 'unreadable',
    reason: String(error?.message || 'Die Datei konnte nicht verarbeitet werden.').slice(
      0,
      REASON_LIMIT
    ),
  };
}

function partialIssue(document = {}) {
  if (document.reference?.processingStatus !== 'partially_readable') return null;
  return {
    fileId: document.reference.fileId || null,
    name: fileName({ name: document.name || document.reference.name }),
    status: 'partially_readable',
    reason: 'Einzelne Seiten oder Bilder konnten nicht gelesen werden; sie sind im Text markiert.',
  };
}

const NEEDED = {
  unreadable: 'Bitte eine lesbare Fassung senden (Original, Text-PDF oder Abschrift).',
  partially_readable: 'Bitte die markierten Teile lesbar nachreichen.',
};
const CONSEQUENCE = {
  unreadable: 'Bis dahin bleibt ihr Inhalt unberücksichtigt.',
  partially_readable: 'Bis dahin stützt sich die Antwort nur auf die gelesenen Teile.',
};

// The note that follows the answer: one line per file, with reason, what is needed and what the
// answer does meanwhile. Deterministic: it reports a processing fact, not an assessment.
function inputNote(issues = []) {
  const rows = (Array.isArray(issues) ? issues : []).filter((issue) => NEEDED[issue?.status]);
  if (!rows.length) return '';
  return [
    'Eingangsklärung:',
    ...rows.map(
      (issue) =>
        `- „${issue.name}“ ${
          issue.status === 'unreadable'
            ? 'konnte nicht verarbeitet werden'
            : 'ist nur teilweise gelesen'
        }: ${issue.reason} ${NEEDED[issue.status]} ${CONSEQUENCE[issue.status]}`
    ),
  ].join('\n');
}

// Records the turn's issues in the case and closes open ones that a readable version of the same
// file (same name) resolves. Returns a new state; the input stays untouched.
function recordInputs(state, { issues = [], documents = [], turn } = {}) {
  if (!state || typeof state !== 'object') return state;
  const fresh = Array.isArray(issues) ? issues.filter((issue) => NEEDED[issue?.status]) : [];
  const readable = new Set(
    (Array.isArray(documents) ? documents : [])
      .filter((doc) => (doc?.reference?.processingStatus || 'extracted') === 'extracted')
      .map((doc) => fileName({ name: doc.name || doc.reference?.name }))
  );
  const existing = Array.isArray(state.inputIssues) ? state.inputIssues : [];
  if (!fresh.length && !existing.some((issue) => issue.status !== 'resolved')) return state;
  const at = Number.isInteger(turn) ? turn : state.turn;
  const next = existing.map((issue) =>
    issue.status !== 'resolved' && readable.has(issue.name)
      ? { ...issue, status: 'resolved', resolvedAtTurn: at }
      : issue
  );
  for (const issue of fresh) {
    const open = next.find((row) => row.name === issue.name && row.status !== 'resolved');
    if (open) Object.assign(open, { status: issue.status, reason: issue.reason, atTurn: at });
    else next.push({ ...issue, atTurn: at });
  }
  return { ...state, inputIssues: next.slice(-ISSUE_LIMIT) };
}

function openInputs(state) {
  return (Array.isArray(state?.inputIssues) ? state.inputIssues : [])
    .filter((issue) => issue.status !== 'resolved')
    .map(({ name, status, reason, atTurn }) => ({ name, status, reason, atTurn }));
}

module.exports = {
  contentError,
  inputNote,
  openInputs,
  partialIssue,
  recordInputs,
  unreadableIssue,
};
