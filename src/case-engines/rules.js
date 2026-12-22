'use strict';

/**
 * Generic rule engine: deadlines, hints and sequence rules from package data.
 *
 * Deadlines are never estimated by the language model. A rule reads the case facts, derived values
 * and the evaluation date. Each rule carries its basis (source) and review state; rules that are not
 * signed off stay `entwurf` and the answer says so.
 *
 * Rule: { id, kind, title, basis, review, when?, collect?, variants: [variant…] }
 *   variant: { when?, start?: path, due?: { from: path, months?, days? }, severity?, message }
 * The first variant whose `when` holds produces the finding; none → no finding. With `due` the
 * severity follows the time left (overdue → kritisch, ≤ 14 days → warnung); otherwise the variant's
 * severity (default info). `collect: [{ when, text }]` gathers matching texts into `$collected`
 * (joined with ', '); a rule with `collect` and nothing collected yields no finding.
 *
 * A tenant adds dated rules (`extensions.rules`): { id, title, text, validFrom?, validUntil?,
 * appliesTo?, source?, review? }. Such a rule is reported when in force today or on the planned date
 * (`casetype.plannedDateFact`) and is flagged when its cut-off date falls between the two.
 */

const { evaluateCondition, renderTemplate, parseDate, resolve } = require('./conditions');

const DAY_MS = 86400000;
const TENANT_PREFIX = 'sw_';
const DEFAULT_TENANT_TEXTS = Object.freeze({
  startsBeforePlanned:
    'Achtung: Die Regel gilt ab {{validFrom}}, also vor dem geplanten Termin am {{planned}}.',
  endsBeforePlanned: 'Achtung: Die Regel gilt nur bis {{validUntil}}, geplant ist der {{planned}}.',
});
const SEVERITY_RANK = Object.freeze({ kritisch: 0, warnung: 1, info: 2 });

const iso = (date) => date.toISOString().slice(0, 10);
const addDays = (date, days) => new Date(date.getTime() + days * DAY_MS);
function addMonths(date, months) {
  const result = new Date(date.getTime());
  result.setUTCMonth(result.getUTCMonth() + months);
  return result;
}

function dueState(due, today) {
  const days = Math.round((due.getTime() - today.getTime()) / DAY_MS);
  if (days < 0) return { severity: 'kritisch', daysLeft: days };
  if (days <= 14) return { severity: 'warnung', daysLeft: days };
  return { severity: 'info', daysLeft: days };
}

function normalizeToday(value) {
  if (value instanceof Date) return new Date(`${iso(value)}T00:00:00Z`);
  return parseDate(value) || new Date(`${iso(new Date())}T00:00:00Z`);
}

function evaluateRule(rule, scope, today) {
  if (!evaluateCondition(rule.when, scope)) return null;
  let local = scope;
  if (Array.isArray(rule.collect)) {
    const texts = rule.collect
      .filter((entry) => evaluateCondition(entry.when, scope))
      .map((entry) => renderTemplate(entry.text, scope));
    if (!texts.length) return null;
    local = { ...scope, $collected: texts.join(', ') };
  }
  const variant = (rule.variants || []).find((v) => evaluateCondition(v.when, local));
  if (!variant) return null;
  const finding = {
    ruleId: rule.id,
    kind: rule.kind,
    title: rule.title,
    basis: rule.basis,
    review: rule.review || 'entwurf',
    severity: variant.severity || 'info',
  };
  const start = variant.start ? parseDate(resolve(local, variant.start)) : null;
  if (start) finding.startDate = iso(start);
  if (variant.due) {
    const from = parseDate(resolve(local, variant.due.from));
    if (from) {
      let due = from;
      if (variant.due.months) due = addMonths(due, variant.due.months);
      if (variant.due.days) due = addDays(due, variant.due.days);
      Object.assign(finding, dueState(due, today), { dueDate: iso(due) });
    }
  }
  finding.message = renderTemplate(variant.message, local);
  return finding;
}

function tenantRuleFindings(casetype, facts, today, extensions = {}) {
  const list = Array.isArray(extensions.rules) ? extensions.rules : [];
  const types = Array.isArray(facts[casetype.typesFact]) ? facts[casetype.typesFact] : [];
  const planned = parseDate(facts[casetype.plannedDateFact]);
  const texts = { ...DEFAULT_TENANT_TEXTS, ...(casetype.tenantRuleTexts || {}) };
  const findings = [];
  for (const rule of list) {
    if (!rule || typeof rule.id !== 'string' || typeof rule.text !== 'string') continue;
    if (
      Array.isArray(rule.appliesTo) &&
      rule.appliesTo.length &&
      !types.some((t) => rule.appliesTo.includes(t))
    )
      continue;
    const from = parseDate(rule.validFrom);
    const until = parseDate(rule.validUntil);
    const inForce = (date) => date && (!from || date >= from) && (!until || date <= until);
    if (!inForce(today) && !inForce(planned)) continue;
    const crossesCutoff = Boolean(
      planned && from && today < from && planned >= from && !(until && planned > until)
    );
    const endsBefore = Boolean(planned && until && today <= until && planned > until);
    const notice = {
      validFrom: rule.validFrom || '',
      validUntil: rule.validUntil || '',
      planned: planned ? iso(planned) : '',
    };
    findings.push({
      ruleId: `${TENANT_PREFIX}${rule.id}`,
      kind: 'tenant',
      title: rule.title || rule.id,
      basis: rule.source || casetype.tenantSourceLabel || 'Unterlagen des Mandanten',
      review: rule.review === 'freigegeben' ? 'freigegeben' : 'entwurf',
      severity: crossesCutoff || endsBefore ? 'warnung' : 'info',
      validFrom: rule.validFrom || null,
      validUntil: rule.validUntil || null,
      message: [
        rule.text,
        crossesCutoff ? renderTemplate(texts.startsBeforePlanned, notice) : '',
        endsBefore ? renderTemplate(texts.endsBeforePlanned, notice) : '',
      ]
        .filter(Boolean)
        .join(' '),
    });
  }
  return findings;
}

/**
 * @param {Array} rules       Package rules.
 * @param {object} casetype   { typesFact, plannedDateFact, tenantSourceLabel }
 * @param {object} facts      Case facts.
 * @param {object} [options]  { today, scope, context, extensions }
 */
function evaluateRules(rules, casetype, facts = {}, options = {}) {
  const today = normalizeToday(options.today);
  const scope = { ...(options.scope || {}), ...facts, $context: options.context || {} };
  const findings = [
    ...(rules || []).map((rule) => evaluateRule(rule, scope, today)).filter(Boolean),
    ...tenantRuleFindings(casetype, facts, today, options.extensions),
  ];
  return findings.sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      String(a.dueDate || '9999').localeCompare(String(b.dueDate || '9999'))
  );
}

module.exports = { evaluateRules, SEVERITY_RANK };
