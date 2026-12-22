'use strict';

/**
 * Netzanschluss-Lotse: the Stadtwerk profile (one per tenant).
 *
 * The profile switches the Lotse on for a tenant and carries the reusable company knowledge that
 * is structured rather than text: dated rules (e.g. a TAB supplement from 01.01.2027), extra
 * checklist items, the handover departments and threshold, and the knowledge bases the Lotse
 * searches (TAB, Beiblatt, contract models such as flexible connection contracts, forms).
 * It holds no conversation content; the buyer who configures it sees no employee data.
 */

const { Errors } = require('moleculer');
const { ANLAGEN } = require('./understanding');

const LIMITS = Object.freeze({ rules: 50, extraChecklist: 30, knowledgeBaseIds: 10 });
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[a-z0-9_-]{1,40}$/;

function invalid(message) {
  throw new Errors.MoleculerClientError(message, 422, 'LOTSE_PROFILE_INVALID');
}

function text(value, field, max, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) invalid(`${field} fehlt.`);
    return null;
  }
  if (typeof value !== 'string') invalid(`${field} muss Text sein.`);
  const trimmed = value.trim();
  if (trimmed.length > max) invalid(`${field}: höchstens ${max} Zeichen.`);
  return trimmed;
}

function dateField(value, field) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !DATE_RE.test(value)) invalid(`${field}: Datum als YYYY-MM-DD.`);
  return value;
}

function appliesTo(value, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((v) => !ANLAGEN.includes(v)))
    invalid(`${field}: erlaubt sind ${ANLAGEN.join(', ')}.`);
  return [...new Set(value)];
}

function list(value, field, max) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) invalid(`${field} muss eine Liste sein.`);
  if (value.length > max) invalid(`${field}: höchstens ${max} Einträge.`);
  return value;
}

function uniqueIds(entries, field) {
  const ids = new Set();
  for (const entry of entries) {
    if (ids.has(entry.id)) invalid(`${field}: id ${entry.id} doppelt.`);
    ids.add(entry.id);
  }
  return entries;
}

function sanitizeRule(rule, index) {
  const field = `rules[${index}]`;
  if (!rule || typeof rule !== 'object') invalid(`${field} fehlt.`);
  const id = text(rule.id, `${field}.id`, 40, { required: true });
  if (!ID_RE.test(id)) invalid(`${field}.id: nur a-z, 0-9, _ und -.`);
  const validFrom = dateField(rule.validFrom, `${field}.validFrom`);
  const validUntil = dateField(rule.validUntil, `${field}.validUntil`);
  if (validFrom && validUntil && validFrom > validUntil)
    invalid(`${field}: validFrom liegt nach validUntil.`);
  return {
    id,
    title: text(rule.title, `${field}.title`, 160, { required: true }),
    text: text(rule.text, `${field}.text`, 1000, { required: true }),
    validFrom,
    validUntil,
    appliesTo: appliesTo(rule.appliesTo, `${field}.appliesTo`),
    source: text(rule.source, `${field}.source`, 300),
    review: rule.review === 'freigegeben' ? 'freigegeben' : 'entwurf',
  };
}

function sanitizeItem(item, index) {
  const field = `extraChecklist[${index}]`;
  if (!item || typeof item !== 'object') invalid(`${field} fehlt.`);
  const id = text(item.id, `${field}.id`, 40, { required: true });
  if (!ID_RE.test(id)) invalid(`${field}.id: nur a-z, 0-9, _ und -.`);
  return {
    id,
    label: text(item.label, `${field}.label`, 160, { required: true }),
    explain: text(item.explain, `${field}.explain`, 600),
    ask: text(item.ask, `${field}.ask`, 300),
    appliesTo: appliesTo(item.appliesTo, `${field}.appliesTo`),
    mandatory: item.mandatory !== false,
    source: text(item.source, `${field}.source`, 300),
  };
}

function sanitizeHandover(value = {}) {
  if (!value || typeof value !== 'object') return {};
  const result = {};
  if (value.thresholdKw !== undefined && value.thresholdKw !== null) {
    const kw = Number(value.thresholdKw);
    if (!Number.isFinite(kw) || kw <= 0 || kw > 100000) invalid('handover.thresholdKw ungültig.');
    result.thresholdKw = kw;
  }
  if (value.departments) {
    const departments = {};
    for (const key of ['netzplanung', 'vertrag', 'netzbetrieb', 'teamleitung']) {
      const name = text(value.departments[key], `handover.departments.${key}`, 120);
      if (name) departments[key] = name;
    }
    result.departments = departments;
  }
  return result;
}

/** Validate and normalise a profile input. Unknown fields are dropped. */
function sanitizeProfile(input = {}) {
  const kbIds = list(input.knowledgeBaseIds, 'knowledgeBaseIds', LIMITS.knowledgeBaseIds).map(
    (id, i) => text(id, `knowledgeBaseIds[${i}]`, 64, { required: true })
  );
  return {
    enabled: input.enabled === true,
    stadtwerkName: text(input.stadtwerkName, 'stadtwerkName', 120),
    knowledgeBaseIds: [...new Set(kbIds)],
    rules: uniqueIds(list(input.rules, 'rules', LIMITS.rules).map(sanitizeRule), 'rules'),
    extraChecklist: uniqueIds(
      list(input.extraChecklist, 'extraChecklist', LIMITS.extraChecklist).map(sanitizeItem),
      'extraChecklist'
    ),
    handover: sanitizeHandover(input.handover),
  };
}

module.exports = { sanitizeProfile, LIMITS };
