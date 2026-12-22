'use strict';

/**
 * Generic handover engine.
 *
 * Some cases belong to another role (a specialist department, the team lead). The triggers come from
 * the package and read only the structured case facts, derived values and rule findings – no keyword
 * matching on raw text. Whether a fact leads to a handover is decided here, deterministically.
 *
 * Package: { roles: { <role>: <default label> }, triggers: [{ id, role, when, reason }] }
 * A tenant names its roles (`extensions.roles`); the reason may use `{{path}}` placeholders and
 * `{{$params.<name>}}`.
 *
 * The handover note carries the case facts the package lists (`casetype.noteFacts`), the open
 * mandatory items, the deadlines, the reasons and stored contradictions – no conversation text.
 */

const { evaluateCondition, renderTemplate, resolve } = require('./conditions');

function roleLabels(handover = {}, extensions = {}) {
  return { ...(handover.roles || {}), ...(extensions.roles || {}) };
}

/**
 * @param {object} handover  { roles, triggers }
 * @param {object} facts
 * @param {Array} findings   Rule findings.
 * @param {object} [options] { scope, extensions }
 * @returns {Array<{ id, department, departmentLabel, reason }>}
 */
function evaluateHandover(handover = {}, facts = {}, findings = [], options = {}) {
  const names = roleLabels(handover, options.extensions);
  const scope = { ...(options.scope || {}), ...facts, $findings: findings };
  const result = [];
  for (const trigger of handover.triggers || []) {
    if (!evaluateCondition(trigger.when, scope)) continue;
    result.push({
      id: trigger.id,
      department: trigger.role,
      departmentLabel: names[trigger.role] || trigger.role,
      reason: renderTemplate(trigger.reason, scope),
    });
  }
  return result;
}

/** noteFacts entry: { label, fact, unit?, join?: true, labels?: { value: label }, skip?: [value…] } */
function factLines(noteFacts = [], facts = {}) {
  const lines = [];
  for (const spec of noteFacts) {
    let value = resolve(facts, spec.fact);
    if (Array.isArray(value)) {
      value = value.map((v) => (spec.labels && spec.labels[v]) || v).join(', ');
    } else if (spec.labels && value !== undefined && value !== null && spec.labels[value]) {
      value = spec.labels[value];
    }
    if (value === null || value === undefined || value === '') continue;
    if (Array.isArray(spec.skip) && spec.skip.includes(value)) continue;
    lines.push(`- ${spec.label}: ${value}${spec.unit ? ` ${spec.unit}` : ''}`);
  }
  return lines;
}

function handoverNote({ casetype = {}, facts = {}, checklist, findings = [], handovers = [] }) {
  if (!handovers.length) return null;
  const targets = [...new Set(handovers.map((h) => h.departmentLabel))];
  const lines = [`**Übergabenotiz an: ${targets.join(', ')}**`, '', '*Anlass*'];
  for (const h of handovers) lines.push(`- ${h.reason}`);
  const facts_ = factLines(casetype.noteFacts, facts);
  if (facts_.length) lines.push('', '*Eckdaten*', ...facts_);
  const open = (checklist?.open || []).filter((item) => item.mandatory);
  if (open.length) lines.push('', '*Noch offen*', ...open.map((item) => `- ${item.label}`));
  const deadlines = findings.filter((f) => f.dueDate);
  if (deadlines.length)
    lines.push(
      '',
      '*Fristen*',
      ...deadlines.map((f) => `- ${f.title}: bis ${f.dueDate} (${f.basis})`)
    );
  const spec = casetype.contradictions || {};
  const stored = resolve(facts, spec.fact || 'widersprueche');
  const texts = (Array.isArray(stored) ? stored : [])
    .map((w) => w && w[spec.text || 'beschreibung'])
    .filter(Boolean);
  if (texts.length) lines.push('', '*Unstimmigkeiten*', ...texts.map((t) => `- ${t}`));
  return lines.join('\n');
}

module.exports = { evaluateHandover, handoverNote, roleLabels, factLines };
