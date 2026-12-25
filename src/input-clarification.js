'use strict';

// Clarification path for inputs CET cannot process (RFP FR-INT-005). A damaged, unreadable or
// only partly readable attachment no longer fails the turn: it becomes an input clarification that
// names the file, the reason and what is needed. The case keeps the issue open until a readable version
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

const list = (value) => (Array.isArray(value) ? value : []);
const isOpen = (issue) => issue?.status !== 'resolved';

// Fingerprint of the text of a version without a stored original (an attachment a chat client
// sends inline): the resolving version stays identifiable without a file id.
const textHash = (text) =>
  text ? require('crypto').createHash('sha256').update(String(text)).digest('hex') : null;

// The readable versions of the turn, by file id and by name: the reference that resolves an open
// issue is kept with it, so the resubmission and its resumption stay traceable.
function readableVersions(documents) {
  const byName = new Map();
  const byId = new Map();
  for (const doc of list(documents)) {
    if ((doc?.reference?.processingStatus || 'extracted') !== 'extracted') continue;
    const ref = doc.reference || {};
    const fileId = ref.fileId || doc.original?.fileId || null;
    const hash = ref.hash || doc.original?.hash || null;
    const fingerprint = hash || fileId ? null : textHash(doc.text);
    const version = hash
      ? { fileId, hash }
      : fingerprint
        ? { fileId, textHash: fingerprint }
        : { fileId };
    byName.set(fileName({ name: doc.name || ref.name }), version);
    if (fileId) byId.set(fileId, version);
  }
  return { byName, byId };
}

function resolveWith(issue, versions, at) {
  if (!isOpen(issue)) return issue;
  const version =
    (issue.fileId && versions.byId.get(issue.fileId)) || versions.byName.get(issue.name);
  if (!version) return issue;
  return { ...issue, status: 'resolved', resolvedAtTurn: at, resolvedBy: version };
}

const sameInput = (row, issue) =>
  isOpen(row) && (row.name === issue.name || Boolean(issue.fileId && row.fileId === issue.fileId));

// A file that arrives unreadable again while its issue is open counts as one more attempt of the
// same issue; its first recording time, and so its deadline, stays.
function addIssue(rows, issue, at, recordedAt) {
  const index = rows.findIndex((row) => sameInput(row, issue));
  if (index < 0) return [...rows, { ...issue, atTurn: at, recordedAt, attempts: 1 }];
  const open = rows[index];
  const next = {
    ...open,
    status: issue.status,
    reason: issue.reason,
    atTurn: at,
    attempts: (Number.isInteger(open.attempts) ? open.attempts : 1) + 1,
  };
  return rows.map((row, position) => (position === index ? next : row));
}

// Records the turn's issues in the case and closes open ones that a readable version of the same
// file (same file id or name) resolves. Returns a new state; the input stays untouched.
function recordInputs(state, { issues = [], documents = [], turn, now = new Date() } = {}) {
  if (!state || typeof state !== 'object') return state;
  const fresh = list(issues).filter((issue) => NEEDED[issue?.status]);
  const existing = list(state.inputIssues);
  if (!fresh.length && !existing.some(isOpen)) return state;
  const at = Number.isInteger(turn) ? turn : state.turn;
  const versions = readableVersions(documents);
  let next = existing.map((issue) => resolveWith(issue, versions, at));
  const recordedAt = new Date(now).toISOString();
  for (const issue of fresh) next = addIssue(next, issue, at, recordedAt);
  return { ...state, inputIssues: next.slice(-ISSUE_LIMIT) };
}

// Hours an open input clarification has before it escalates (CET_INPUT_CLARIFICATION_HOURS).
const DEFAULT_HOURS = 48;
const HOUR_MS = 3600000;
function clarificationHours(env = process.env) {
  const value = Number(env.CET_INPUT_CLARIFICATION_HOURS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_HOURS;
}

// The responsible function of the case from its route; none when the route names a gap or nobody.
function ownerOf(route) {
  const owner = route?.ownerGap ? '' : String(route?.primary || '').trim();
  return owner || null;
}

// An issue recorded before its recording time was kept has no known deadline; none is derived.
function dueAtOf(issue, env = process.env) {
  const recorded = Date.parse(issue?.recordedAt || '');
  if (!Number.isFinite(recorded)) return null;
  return new Date(recorded + clarificationHours(env) * HOUR_MS).toISOString();
}

// The clarification path of an open input (RFP FR-INT-005): who clarifies it, what is needed, by
// when, where it escalates, and its escalation once made. Processing facts only; without a named
// responsibility the path names the gap instead of an owner. The escalation point is the one the
// organisation model names for the responsible function; none is derived without it.
function clarificationPath(issue, { route, env = process.env } = {}) {
  const owner = ownerOf(route);
  return {
    owner,
    ownerGap: !owner,
    nextStep: NEEDED[issue?.status] || '',
    dueAt: dueAtOf(issue, env),
    escalatesTo: (owner && String(route?.escalation || '').trim()) || null,
    escalation: issue?.escalation || null,
  };
}

const isOverdue = (path, now = Date.now()) =>
  Boolean(path.dueAt) && Date.parse(path.dueAt) <= new Date(now).getTime();

// The open inputs as the case shows them: name, reason and their clarification path.
function openInputs(state, options = {}) {
  return list(state?.inputIssues)
    .filter(isOpen)
    .map((issue) => ({
      name: issue.name,
      status: issue.status,
      reason: issue.reason,
      atTurn: issue.atTurn,
      attempts: issue.attempts || 1,
      ...clarificationPath(issue, options),
    }));
}

// Every input issue of the case with its original reference, for the export and the cross-case
// list: open ones with their path and whether the deadline has passed at `now`, resolved ones with
// the version that resolved them.
function inputRecord(state, { route, now = Date.now(), env = process.env } = {}) {
  return list(state?.inputIssues).map((issue) => {
    const base = {
      fileId: issue.fileId || null,
      name: issue.name,
      status: issue.status,
      reason: issue.reason,
      atTurn: issue.atTurn ?? null,
      recordedAt: issue.recordedAt || null,
      attempts: issue.attempts || 1,
    };
    if (!isOpen(issue))
      return {
        ...base,
        resolvedAtTurn: issue.resolvedAtTurn ?? null,
        resolvedBy: issue.resolvedBy || null,
      };
    const path = clarificationPath(issue, { route, env });
    return { ...base, ...path, overdue: isOverdue(path, now) };
  });
}

// The open input clarifications of one case as the cross-case list shows them, with the route the
// case holds now.
function caseClarifications(caseState, { now = Date.now(), env = process.env } = {}) {
  if (!list(caseState?.inputIssues).some(isOpen)) return [];
  const route = require('./case-state').envelopeOf(caseState).route || {};
  return inputRecord(caseState, { route, now, env }).filter(isOpen);
}

// Open issues that need a person now, not yet handed over: overdue, or nobody is responsible.
// Only for a case with a named task: in a conversation without one, the person writing is the one
// who can send a readable version, and the input note already asks them.
function dueEscalations(state, { route, now = Date.now(), env = process.env } = {}) {
  if (!state?.workIntent?.task) return [];
  return list(state?.inputIssues)
    .filter((issue) => isOpen(issue) && !issue.escalation)
    .map((issue) => ({ issue, path: clarificationPath(issue, { route, env }) }))
    .filter(({ path }) => path.ownerGap || isOverdue(path, now))
    .map(({ issue, path }) => ({ issue, path, reason: path.ownerGap ? 'owner_gap' : 'overdue' }));
}

const ESCALATION_TEXT = {
  owner_gap: 'keine zuständige Stelle benannt',
  overdue: 'Frist der Eingangsklärung überschritten',
};

// One HITL item per issue that is overdue or has no responsible function, created once: the issue
// keeps the item id, so a later turn does not create a second one. The item goes to the access role
// of the responsible function when the organisation model names one, otherwise to the triage role
// that also takes open responsibilities. It is a clarification task, never an approval.
async function escalateInputs(
  ctx,
  meta,
  { caseId, caseState, logger, now = new Date(), env = process.env } = {}
) {
  const unchanged = { caseState, note: '' };
  if (String(env.CET_INPUT_CLARIFICATION_ESCALATION || '').trim() === 'off') return unchanged;
  if (!caseId || !caseState) return unchanged;
  const route = require('./case-state').envelopeOf(caseState).route || {};
  const due = dueEscalations(caseState, { route, now, env });
  if (!due.length) return unchanged;
  const triage = require('./routing-triage');
  const role = (ownerOf(route) && caseState.orgRoute?.acting?.accessRole) || triage.triageRole(env);
  const at = new Date(now).toISOString();
  const created = await Promise.all(
    due.map(({ issue, path, reason }) =>
      ctx
        .call(
          'hitl.create',
          {
            kind: 'input_clarification',
            governance: true,
            responsibleRole: role,
            ...triage.escalationParams(caseState, env),
            severity: 'warning',
            originService: 'workbench',
            originAction: 'input-clarification',
            payload: {
              caseId,
              scope: 'Eingangsklärung',
              fileId: issue.fileId || null,
              name: issue.name,
              status: issue.status,
              reason: issue.reason,
              nextStep: path.nextStep,
              owner: path.owner,
              ownerGap: path.ownerGap,
              dueAt: path.dueAt,
              escalationReason: reason,
              approval: false,
            },
          },
          { meta }
        )
        .then((result) => ({ issue, reason, itemId: result?.item?.id || null }))
        .catch((error) => {
          // Without the HITL service the issue stays open and is escalated on a later turn.
          logger?.warn?.(`Input clarification escalation failed: ${error.message}`);
          return null;
        })
    )
  );
  const done = created.filter((row) => row?.itemId);
  if (!done.length) return unchanged;
  const byIssue = new Map(done.map((row) => [row.issue, row]));
  const inputIssues = caseState.inputIssues.map((issue) => {
    const row = byIssue.get(issue);
    return row
      ? { ...issue, escalation: { hitlItemId: row.itemId, at, reason: row.reason } }
      : issue;
  });
  const note = done
    .map(
      (row) =>
        `Eingangsklärung „${row.issue.name}“ an ${role} übergeben (${ESCALATION_TEXT[row.reason]}).`
    )
    .join('\n');
  return { caseState: { ...caseState, inputIssues }, note };
}

module.exports = {
  caseClarifications,
  clarificationHours,
  clarificationPath,
  contentError,
  dueEscalations,
  escalateInputs,
  inputNote,
  inputRecord,
  openInputs,
  partialIssue,
  recordInputs,
  unreadableIssue,
};
