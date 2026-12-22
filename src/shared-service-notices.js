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
const PERSONAL_KINDS = ['memory', 'quota', 'handover'];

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

// A HITL item that now lies with the person's role (Mitdenken 2.2c): escalated after its due
// date or redirected to it. Reason only when it reads as plain German for a person.
function handoverText(item, row) {
  const due = Date.parse(row?.dueAt || '');
  const dueText = Number.isFinite(due)
    ? `, Frist ${new Date(due).toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin' })}`
    : '';
  const raw = String(
    (item.action === 'redirected' ? item.reason : row?.payload?.reason) || ''
  ).trim();
  const reason =
    raw.length <= 160 && require('./workbench-chat-presentation').humanNoticeText(raw) ? raw : '';
  const head =
    item.action === 'escalated'
      ? 'Eine Freigabe ist nach Fristablauf an deine Rolle eskaliert'
      : 'Eine Freigabe wurde an deine Rolle weitergeleitet';
  const reasonText = reason ? ` (${reason})` : '';
  return `${head}${reasonText}${dueText}. Du kannst sie bei deinen offenen Freigaben entscheiden.`;
}

function eligibleNotices(doc, model) {
  return doc.queue
    .filter((item) => doc.turn - item.turn < doc.expireAfterTurns)
    .map((item) => resolvedNotice(item, model))
    .filter(Boolean)
    .filter(
      (item) =>
        ['memory', 'proposal', 'gap', 'signal', 'handover'].includes(item.kind) ||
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

function prependNotice(result, content) {
  return result.noticeBlock && !content.startsWith(result.noticeBlock)
    ? `${result.noticeBlock}\n\n${content}`
    : content;
}

module.exports = {
  noticeDeliveryOptions,
  prependNotice,
  noticeKey,
  resolvedNotice,
  noticeText,
  renderNoticeBlock,
  eligibleNotices,
  handoverText,
  PERSONAL_KINDS,
};
