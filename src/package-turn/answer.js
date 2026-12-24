'use strict';

/**
 * Generic package turn: the answer.
 *
 * The model writes the conversational part in the style of the user's level, following the
 * package's answer rules. What must not get lost (critical deadlines, sequence errors, handovers,
 * the handover note, the checklist) is rendered deterministically below it from the engines'
 * results, with the package's wording, so it reaches the user even if the model call fails.
 */

const { renderTemplate } = require('../case-engines/conditions');

function buildAnswerPrompt(conversation, input) {
  const { message, question, recentMessages = [], style, checklist, today, tenantName } = input;
  const { findings, handovers, contradictions, knowledge } = input;
  const { answer, status } = conversation;
  return [
    ...answer.rules,
    ...(answer.styles[style] || answer.styles.junior),
    '',
    renderTemplate(answer.header, { today, tenant: tenantName || status.noTenant }),
    '',
    answer.dataIntro,
    JSON.stringify({
      coreQuestion: question,
      openItems: checklist.open.map(({ label, mandatory, explain, ask, tenant, source }) => ({
        label,
        mandatory,
        ...(style === 'junior' || tenant ? { explanation: explain } : {}),
        ...(tenant ? { tenantRequirement: true, source } : {}),
        question: ask,
      })),
      done: checklist.done.map((item) => item.label),
      ruleFindings: findings.map(({ title, message: text, basis, review, severity, dueDate }) => ({
        title,
        text,
        basis,
        review,
        severity,
        ...(dueDate ? { dueDate } : {}),
      })),
      handover: handovers.map(({ departmentLabel, reason }) => ({ to: departmentLabel, reason })),
      contradictions,
      tenantKnowledge: knowledge.map(({ title, text }) => ({ title, text })),
      history: recentMessages.slice(-6),
    }),
    '',
    `${answer.messageIntro} ${message}`,
  ].join('\n');
}

const ICON = Object.freeze({ kritisch: '⛔', warnung: '⚠️', info: 'ℹ️' });

function findingLines(status, findings) {
  const important = findings.filter((f) => f.severity !== 'info' || f.dueDate);
  if (!important.length) return [];
  const lines = [`**${status.deadlines}**`];
  for (const f of important) {
    const due = f.dueDate ? ` (${status.until} ${f.dueDate})` : '';
    const draft = f.review === 'freigegeben' ? '' : ` – ${status.draftRule}`;
    lines.push(`- ${ICON[f.severity]} ${f.title}${due}: ${f.message} _${f.basis}${draft}_`);
  }
  return [...lines, ''];
}

function handoverLines(status, handovers, note) {
  if (!handovers.length) return [];
  const lines = [`**${status.handover}**`];
  for (const h of handovers) lines.push(`- ${h.departmentLabel}: ${h.reason}`);
  lines.push('');
  if (note) lines.push(note, '');
  return lines;
}

function checklistLines(status, checklist, style) {
  if (checklist.items.length <= 1 && !checklist.done.length) return [];
  const lines = [`**${status.checklist}** (${checklist.done.length}/${checklist.items.length} ✓)`];
  const show = style === 'experte' ? checklist.open : checklist.items;
  for (const item of show) {
    const mark = item.done ? '☑' : '☐';
    const flag = !item.done && item.mandatory ? ` (${status.mandatory})` : '';
    const tenant = item.tenant ? ` · ${status.tenantItem}` : '';
    lines.push(`- ${mark} ${item.label}${flag}${tenant}`);
  }
  return [...lines, ''];
}

/** The deterministic part below the model's answer. */
function renderStatus(conversation, { checklist, findings, handovers, note, style, sources = [] }) {
  const { status } = conversation;
  const lines = [
    ...findingLines(status, findings),
    ...handoverLines(status, handovers, note),
    ...checklistLines(status, checklist, style),
  ];
  if (sources.length) {
    const cited = sources.map((s) => '[' + s + ']').join(', ');
    lines.push(`_${status.sources}: ${cited}_`);
  }
  return lines.join('\n').trim();
}

function fallbackText(conversation, { checklist, style }) {
  const { status } = conversation;
  const next = checklist.open.filter((item) => item.mandatory).slice(0, style === 'junior' ? 2 : 4);
  if (!next.length) return status.complete;
  return [
    status.fallbackIntro,
    ...next.map((item) => {
      const why = style === 'junior' && item.explain ? ` – ${item.explain}` : '';
      return `- ${item.ask}${why}`;
    }),
  ].join('\n');
}

module.exports = { buildAnswerPrompt, renderStatus, fallbackText };
