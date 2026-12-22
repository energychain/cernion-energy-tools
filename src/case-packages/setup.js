'use strict';

/**
 * Tenant setup of one package: what a tenant adds to a package before its people use it.
 *
 *   enabled            the package answers for this tenant
 *   tenantName         how the answer names the tenant
 *   knowledgeBaseIds   tenant knowledge bases the turn searches (read-only, with citations)
 *   extraChecklist     extra checklist items        (if the manifest allows checklistItems)
 *   rules              dated tenant rules           (if the manifest allows datedRules)
 *   roles              role names for handover      (if the manifest allows roles; known roles only)
 *   params             parameter overrides          (only params marked tenantOverride)
 *
 * Case-type references (`appliesTo`) must name case types of the package. The setup holds no
 * conversation content.
 */

const LIMITS = Object.freeze({ rules: 50, extraChecklist: 30, knowledgeBaseIds: 10 });
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[a-z0-9_-]{1,40}$/;

class SetupError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SetupError';
  }
}

function invalid(message) {
  throw new SetupError(message);
}

function text(value, field, max, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) invalid(`${field} is required.`);
    return null;
  }
  if (typeof value !== 'string') invalid(`${field} must be text.`);
  const trimmed = value.trim();
  if (trimmed.length > max) invalid(`${field}: at most ${max} characters.`);
  return trimmed;
}

function dateField(value, field) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !DATE_RE.test(value)) invalid(`${field}: date as YYYY-MM-DD.`);
  return value;
}

function list(value, field, max) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) invalid(`${field} must be a list.`);
  if (value.length > max) invalid(`${field}: at most ${max} entries.`);
  return value;
}

function uniqueIds(entries, field) {
  const ids = new Set();
  for (const entry of entries) {
    if (ids.has(entry.id)) invalid(`${field}: id ${entry.id} twice.`);
    ids.add(entry.id);
  }
  return entries;
}

function idField(value, field) {
  const id = text(value, field, 40, { required: true });
  if (!ID_RE.test(id)) invalid(`${field}: only a-z, 0-9, _ and -.`);
  return id;
}

function caseTypeIds(pkg) {
  return [...new Set(Object.values(pkg.casetypes).flatMap((c) => c.types.map((t) => t.id)))];
}

function appliesTo(value, field, allowed) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((v) => !allowed.includes(v)))
    invalid(`${field}: allowed are ${allowed.join(', ')}.`);
  return [...new Set(value)];
}

function sanitizeRule(rule, index, types) {
  const field = `rules[${index}]`;
  if (!rule || typeof rule !== 'object') invalid(`${field} is missing.`);
  const validFrom = dateField(rule.validFrom, `${field}.validFrom`);
  const validUntil = dateField(rule.validUntil, `${field}.validUntil`);
  if (validFrom && validUntil && validFrom > validUntil)
    invalid(`${field}: validFrom is after validUntil.`);
  return {
    id: idField(rule.id, `${field}.id`),
    title: text(rule.title, `${field}.title`, 160, { required: true }),
    text: text(rule.text, `${field}.text`, 1000, { required: true }),
    validFrom,
    validUntil,
    appliesTo: appliesTo(rule.appliesTo, `${field}.appliesTo`, types),
    source: text(rule.source, `${field}.source`, 300),
    review: rule.review === 'freigegeben' ? 'freigegeben' : 'entwurf',
  };
}

function sanitizeItem(item, index, types) {
  const field = `extraChecklist[${index}]`;
  if (!item || typeof item !== 'object') invalid(`${field} is missing.`);
  return {
    id: idField(item.id, `${field}.id`),
    label: text(item.label, `${field}.label`, 160, { required: true }),
    explain: text(item.explain, `${field}.explain`, 600),
    ask: text(item.ask, `${field}.ask`, 300),
    appliesTo: appliesTo(item.appliesTo, `${field}.appliesTo`, types),
    mandatory: item.mandatory !== false,
    source: text(item.source, `${field}.source`, 300),
  };
}

function sanitizeRoles(value, pkg) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) invalid('roles must be an object.');
  const roles = {};
  for (const [role, name] of Object.entries(value)) {
    if (!(role in pkg.handover.roles))
      invalid(
        `roles.${role}: unknown role (known: ${Object.keys(pkg.handover.roles).join(', ')}).`
      );
    const label = text(name, `roles.${role}`, 120);
    if (label) roles[role] = label;
  }
  return roles;
}

function sanitizeParams(value, pkg) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) invalid('params must be an object.');
  const allowed = pkg.manifest.tenantExtensions?.params || [];
  const params = {};
  for (const [name, raw] of Object.entries(value)) {
    const spec = pkg.manifest.params?.[name];
    if (!allowed.includes(name) || !spec?.tenantOverride)
      invalid(`params.${name}: not open for tenant values.`);
    if (typeof raw !== typeof spec.default)
      invalid(`params.${name}: must be ${typeof spec.default}.`);
    if (typeof raw === 'number' && !(Number.isFinite(raw) && raw > 0 && raw <= 1e6))
      invalid(`params.${name}: out of range.`);
    params[name] = raw;
  }
  return params;
}

/** Validate and normalise a setup for a loaded package. Unknown fields are dropped. */
function sanitizeSetup(rawInput, pkg) {
  const input = rawInput || {};
  const allowed = pkg.manifest.tenantExtensions || {};
  const types = caseTypeIds(pkg);
  const kbIds = list(input.knowledgeBaseIds, 'knowledgeBaseIds', LIMITS.knowledgeBaseIds).map(
    (id, i) => text(id, `knowledgeBaseIds[${i}]`, 64, { required: true })
  );
  const rules = list(input.rules, 'rules', LIMITS.rules);
  const items = list(input.extraChecklist, 'extraChecklist', LIMITS.extraChecklist);
  if (rules.length && !allowed.datedRules) invalid('rules: this package takes no tenant rules.');
  if (items.length && !allowed.checklistItems)
    invalid('extraChecklist: this package takes no tenant items.');
  if (input.roles && Object.keys(input.roles).length && !allowed.roles)
    invalid('roles: this package takes no tenant role names.');
  return {
    enabled: input.enabled === true,
    tenantName: text(input.tenantName, 'tenantName', 120),
    knowledgeBaseIds: [...new Set(kbIds)],
    rules: uniqueIds(
      rules.map((r, i) => sanitizeRule(r, i, types)),
      'rules'
    ),
    extraChecklist: uniqueIds(
      items.map((item, i) => sanitizeItem(item, i, types)),
      'extraChecklist'
    ),
    roles: sanitizeRoles(input.roles, pkg),
    params: sanitizeParams(input.params, pkg),
  };
}

module.exports = { sanitizeSetup, SetupError, LIMITS };
