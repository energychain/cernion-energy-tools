'use strict';

const { createHash } = require('node:crypto');
const { resolveFunctionId } = require('./function-model');
const { compareCanonicalStrings } = require('./canonical-order');

function noticeKey(source, event) {
  return createHash('sha256')
    .update(JSON.stringify([source, event]))
    .digest('hex');
}

// Kinds that name no function of the model: they are shown whatever the turn is about.
const PERSONAL_KINDS = ['memory', 'quota', 'handover', 'replay'];

function resolvedNotice(item, model) {
  if (PERSONAL_KINDS.includes(item.kind)) return item;
  const candidates = resolveFunctionId(item.functionId, { model });
  const matches =
    item.modelSourceHash === model.sourceHash
      ? candidates.filter((candidate) => candidate.functionId === item.functionId)
      : candidates;
  // A split cannot silently retarget an object reference.
  return matches.length === 1 ? { ...item, functionId: matches[0].functionId } : null;
}

function noticeText(item, _model) {
  if (item.internalReview) return '';
  const text = typeof item.text === 'string' ? item.text.trim() : '';
  return require('./workbench-chat-presentation').humanNoticeText(text) ? text : '';
}

function renderNoticeBlock(items, remaining = 0, model) {
  const lines = [...new Set(items.map((item) => noticeText(item, model)).filter(Boolean))];
  if (!lines.length) return '';
  if (remaining) lines.push(`Und ${remaining} weitere – frag: „Was gibt es Neues?“`);
  return `Hinweise für dich:\n${lines.join('\n')}`;
}

// Due date of a HITL item as a German calendar date, or '' when it has none.
function dueDateText(dueAt) {
  const due = Date.parse(dueAt || '');
  return Number.isFinite(due)
    ? new Date(due).toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin' })
    : '';
}

// A reason is shown only when it reads as short plain German for a person.
function readableReason(raw) {
  const text = String(raw || '').trim();
  return text.length <= 160 && require('./workbench-chat-presentation').humanNoticeText(text)
    ? text
    : '';
}

// A HITL item that now lies with the person's role (Mitdenken 2.2c): escalated after its due
// date or redirected to it. A redirect names the comment of the person who redirected it; an
// item past its due date names what is to be decided, like the open items list (the routing
// reason that every such item carries alike told them apart nowhere). Plain German only.
function handoverText(item, row) {
  const due = dueDateText(row?.dueAt);
  const dueText = due ? `, Frist ${due}` : '';
  const reason =
    item.action === 'redirected' ? readableReason(item.reason) : openApprovalReason(row);
  const head =
    item.action === 'escalated'
      ? 'Eine Freigabe ist nach Fristablauf an deine Rolle eskaliert'
      : 'Eine Freigabe wurde an deine Rolle weitergeleitet';
  const reasonText = reason ? ` (${reason})` : '';
  return `${head}${reasonText}${dueText}. Du kannst sie bei deinen offenen Freigaben entscheiden.`;
}

// What an open HITL item is about: the latest redirect reason, else what is to be decided (its
// title, summary or decision scope), and only then its stated reason. A reason that every item of
// a kind carries alike (why it lies with the role) does not tell items apart.
function openApprovalReason(row) {
  const redirect = (
    Array.isArray(row?.agent_interventions) ? row.agent_interventions : []
  ).findLast((entry) => entry?.action === 'redirected');
  const payload = row?.payload || {};
  return (
    [
      redirect?.comment,
      payload.title,
      payload.summary,
      payload.scope && questionExcerpt(payload.scope),
      payload.reason,
    ]
      .map(readableReason)
      .find(Boolean) || ''
  );
}

// The case an open HITL item belongs to, as stored on the item.
function openApprovalCaseId(row) {
  const caseId = row?.payload?.caseId || row?.caseId;
  return typeof caseId === 'string' && caseId.trim() ? caseId.trim() : '';
}

// One open HITL item in the short wording of the handover notices; with the display reference
// of its case (F-…) when one is known.
function openApprovalLine(row, caseRef = '') {
  const reason = openApprovalReason(row);
  const due = dueDateText(row?.dueAt);
  const reasonText = reason ? ` (${reason})` : '';
  const dueText = due ? `, Frist ${due}` : '';
  const caseText = /^F-\d+$/u.test(String(caseRef)) ? `Fall ${caseRef}: ` : '';
  return `- ${caseText}Freigabe${reasonText}${dueText}`;
}

// Items still open for the person, whether or not a notice about them was delivered before.
function renderOpenApprovalsBlock(items, remaining = 0) {
  const lines = items.map((item) => item.text).filter(Boolean);
  if (!lines.length) return '';
  if (remaining) lines.push(`Und ${remaining} weitere.`);
  return [
    'Noch offen für dich:',
    ...lines,
    'Du kannst sie bei deinen offenen Freigaben entscheiden.',
  ].join('\n');
}

// The start of a person's own question, cut at a word boundary (deterministic, no model).
const EXCERPT_CHARS = 120;
function questionExcerpt(question) {
  const text = String(question || '')
    .split(/\s+/u)
    .filter(Boolean)
    .join(' ');
  if (text.length <= EXCERPT_CHARS) return text;
  const cut = text.slice(0, EXCERPT_CHARS - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space >= EXCERPT_CHARS / 3 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

// A failed question of the person can now be answered (Mitdenken 3.1). The quote is dropped
// when it would not read as a notice for a person (e.g. a formally worded question).
function replayText(item) {
  const asked = Date.parse(item.askedAt || '');
  if (!Number.isFinite(asked)) return '';
  const day = new Date(asked).toLocaleDateString('de-DE', {
    day: '2-digit',
    month: '2-digit',
    timeZone: 'Europe/Berlin',
  });
  const tail =
    'kann ich jetzt beantworten – inzwischen liegt neues Wissen dazu vor. Stell sie gern noch einmal.';
  const quoted = item.excerpt ? `Deine Frage vom ${day} („${item.excerpt}“) ${tail}` : '';
  const { humanNoticeText } = require('./workbench-chat-presentation');
  return quoted && humanNoticeText(quoted) ? quoted : `Deine Frage vom ${day} ${tail}`;
}

function eligibleNotices(doc, model) {
  return doc.queue
    .filter((item) => doc.turn - item.turn < doc.expireAfterTurns)
    .map((item) => resolvedNotice(item, model))
    .filter(Boolean)
    .filter(
      (item) =>
        ['memory', 'proposal', 'gap', 'signal', 'handover', 'replay'].includes(item.kind) ||
        (typeof item.text === 'string' && Boolean(item.text.trim()))
    )
    .filter(
      (item) =>
        doc.preference === 'all' ||
        (doc.preference === 'proposals_only' && item.kind === 'proposal')
    )
    .sort((a, b) => a.sequence - b.sequence || compareCanonicalStrings(a.ref, b.ref));
}

// Delivery options for a governance turn. Its answer is always prose: caller tool declarations
// are neither executed nor answered there (Open WebUI declares its builtin tools with every chat
// from its UI), so only a requested response format makes the turn structured.
function noticeDeliveryOptions(ctx) {
  if (!ctx.broker?.getLocalService?.('notices')) return [];
  return [
    {
      meta: {
        ...ctx.meta,
        sharedServiceNoticesDefer: true,
        sharedServiceNoticesStructured: !!ctx.params.response_format,
      },
    },
  ];
}

// Notices follow the answer: the person reads the reply to their question first, and the
// notices about other cases after it.
function appendNotice(result, content) {
  return result.noticeBlock && !content.endsWith(result.noticeBlock)
    ? `${content}\n\n${result.noticeBlock}`
    : content;
}

module.exports = {
  noticeDeliveryOptions,
  appendNotice,
  noticeKey,
  resolvedNotice,
  noticeText,
  renderNoticeBlock,
  eligibleNotices,
  handoverText,
  dueDateText,
  openApprovalCaseId,
  openApprovalLine,
  renderOpenApprovalsBlock,
  questionExcerpt,
  replayText,
  PERSONAL_KINDS,
};
