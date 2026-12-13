'use strict';

// Organisation model (RFP FR-ORG-001..007, FR-ROU-001/005): which function handles which process
// family and case type, with main responsibility, deputies and additional competence kept apart,
// the rights each one holds, the escalation path, the allowed actions and the time each entry is
// valid. Absences and reorganisations are periods, so history stays traceable. The model names
// functions, never persons: no performance profile can be derived from it (FR-AUD-004).

const { Errors } = require('moleculer');

const KINDS = ['main', 'deputy', 'competence'];
// Responsible, executing, consulted, informed (RACI) plus gate right, decision right and evidence
// responsibility (FR-ORG-003).
const RIGHTS = ['responsible', 'execute', 'consult', 'inform', 'gate', 'decide', 'evidence'];
// Line responsibility apart from external roles (FR-ORG-007).
const PROVIDERS = [
  'line',
  'external_service',
  'vendor_support',
  'training',
  'backlog_reduction',
  'quality_assurance',
];
// Rights an entry holds when it names none.
const DEFAULT_RIGHTS = {
  main: ['responsible', 'execute'],
  deputy: ['execute'],
  competence: ['execute'],
};
const SCOPE_FIELDS = ['marketRole', 'caseType', 'competence'];
const LIMITS = { assignments: 2000, absences: 1000, text: 200, list: 20 };
// A function that carries main responsibility for more scopes than this is an overload risk.
const OVERLOAD_SCOPES = Number(process.env.ORG_MODEL_OVERLOAD_SCOPES || 12);

function invalid(message) {
  throw new Errors.MoleculerClientError(message, 422, 'ORG_MODEL_INVALID');
}

const text = (value) =>
  String(value ?? '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, LIMITS.text);
const key = (value) => text(value).toLocaleLowerCase('de');
const list = (value) => (Array.isArray(value) ? value : []);
const texts = (value) => [...new Set(list(value).map(text).filter(Boolean))].slice(0, LIMITS.list);

function date(value, field) {
  if (value == null || value === '') return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) invalid(`${field} ist kein gültiges Datum.`);
  return new Date(time).toISOString();
}

function period(row, from, to, label) {
  const start = date(row[from], `${label}.${from}`);
  const end = date(row[to], `${label}.${to}`);
  if (start && end && start > end) invalid(`${label}: ${from} liegt nach ${to}.`);
  return [start, end];
}

// Optional assignment fields: the access role holding the function (FR-GAT-003; decisions the
// model gives the function go to it, a format check on the role name) and the open cases the
// function can hold at once (FR-ROU-006).
function optionalFields(row, label) {
  const accessRole = text(row.accessRole);
  if (accessRole && !/^ROLE_[A-Z0-9_]{2,80}$/u.test(accessRole))
    invalid(`${label}.accessRole muss die Form ROLE_NAME haben.`);
  const capacity = row.capacity ?? null;
  if (capacity !== null && !(Number.isInteger(capacity) && capacity > 0 && capacity <= 100000))
    invalid(`${label}.capacity muss eine positive ganze Zahl sein.`);
  return { accessRole, capacity };
}

function normalizeAssignment(row, index) {
  const label = `assignments[${index}]`;
  if (!row || typeof row !== 'object') invalid(`${label} fehlt.`);
  const processFamily = text(row.processFamily);
  const fn = text(row.function);
  if (!processFamily) invalid(`${label}.processFamily fehlt.`);
  if (!fn) invalid(`${label}.function fehlt.`);
  const kind = row.kind ?? 'main';
  if (!KINDS.includes(kind)) invalid(`${label}.kind muss eines von ${KINDS.join(', ')} sein.`);
  const rights = texts(row.rights);
  const unknown = rights.filter((right) => !RIGHTS.includes(right));
  if (unknown.length) invalid(`${label}.rights unbekannt: ${unknown.join(', ')}.`);
  const provider = row.provider ?? 'line';
  if (!PROVIDERS.includes(provider))
    invalid(`${label}.provider muss eines von ${PROVIDERS.join(', ')} sein.`);
  const [validFrom, validTo] = period(row, 'validFrom', 'validTo', label);
  return {
    id: text(row.id) || `a${index + 1}`,
    processFamily,
    ...Object.fromEntries(SCOPE_FIELDS.map((field) => [field, text(row[field])])),
    function: fn,
    kind,
    rights: rights.length ? rights : DEFAULT_RIGHTS[kind],
    escalation: text(row.escalation),
    allowedActions: texts(row.allowedActions),
    provider,
    validFrom,
    validTo,
    ...optionalFields(row, label),
  };
}

function normalizeAbsence(row, index) {
  const label = `absences[${index}]`;
  if (!row || typeof row !== 'object') invalid(`${label} fehlt.`);
  const fn = text(row.function);
  if (!fn) invalid(`${label}.function fehlt.`);
  const [from, to] = period(row, 'from', 'to', label);
  if (!from) invalid(`${label}.from fehlt.`);
  return { function: fn, from, to, reason: text(row.reason) };
}

// The tenant's escalation policy for overdue governance items (RFP FR-GAT-002): the role an item
// escalates to and how many levels; each utility sets its own. Optional; a format check on the role.
function normalizeEscalation(input) {
  if (input == null) return null;
  if (typeof input !== 'object') invalid('escalation muss ein Objekt sein.');
  const role = text(input.role);
  if (role && !/^ROLE_[A-Z0-9_]{2,80}$/u.test(role))
    invalid('escalation.role muss die Form ROLE_NAME haben.');
  const maxLevels = input.maxLevels ?? 2;
  if (!(Number.isInteger(maxLevels) && maxLevels >= 0 && maxLevels <= 10))
    invalid('escalation.maxLevels muss eine ganze Zahl von 0 bis 10 sein.');
  return { role, maxLevels };
}

function normalizeModel(input = {}) {
  if (!input || typeof input !== 'object') invalid('Das Organisationsmodell fehlt.');
  const assignments = list(input.assignments);
  const absences = list(input.absences);
  if (assignments.length > LIMITS.assignments) invalid('Zu viele Zuordnungen.');
  if (absences.length > LIMITS.absences) invalid('Zu viele Abwesenheiten.');
  const model = {
    assignments: assignments.map((row, index) => normalizeAssignment(row, index)),
    absences: absences.map((row, index) => normalizeAbsence(row, index)),
    // Review gate catalog (FR-GAT-001/002), versioned with the model.
    gates: require('./review-gates').normalizeGates(input.gates),
    escalationPolicy: normalizeEscalation(input.escalationPolicy),
  };
  const ids = model.assignments.map((row) => row.id);
  const twice = ids.find((id, index) => ids.indexOf(id) !== index);
  if (twice) invalid(`Zuordnungs-ID ${twice} ist doppelt.`);
  return model;
}

// Fields the model does not know are left out of every version. Their names (never their values)
// are reported, so an attempt to bring person data such as handling times into routing or
// priority is visible (RFP FR-ROU-006).
const KNOWN_FIELDS = {
  model: new Set(['assignments', 'absences', 'gates', 'escalationPolicy']),
  assignments: new Set([
    'id',
    'processFamily',
    ...SCOPE_FIELDS,
    'function',
    'kind',
    'rights',
    'escalation',
    'allowedActions',
    'provider',
    'validFrom',
    'validTo',
    'accessRole',
    'capacity',
  ]),
  absences: new Set(['function', 'from', 'to', 'reason']),
};

const unknownKeys = (row, known) =>
  row && typeof row === 'object' && !Array.isArray(row)
    ? Object.keys(row).filter((field) => !known.has(field))
    : [];

function ignoredFields(input = {}) {
  const names = new Set(unknownKeys(input, KNOWN_FIELDS.model));
  for (const part of ['assignments', 'absences'])
    for (const row of list(input?.[part]))
      for (const field of unknownKeys(row, KNOWN_FIELDS[part])) names.add(`${part}.${field}`);
  return [...names].slice(0, LIMITS.list);
}

const activeAt = (row, at, from = 'validFrom', to = 'validTo') =>
  (!row[from] || row[from] <= at) && (!row[to] || row[to] >= at);

// An entry applies when its process family matches and each scope field it names matches the
// query; an unnamed field applies to every value. The more fields it names, the more specific.
function specificity(row, query) {
  if (key(row.processFamily) !== key(query.processFamily)) return -1;
  let score = 0;
  for (const field of SCOPE_FIELDS) {
    if (!row[field]) continue;
    if (key(row[field]) !== key(query[field])) return -1;
    score += 1;
  }
  return score;
}

function mostSpecific(rows) {
  const top = Math.max(...rows.map((row) => row.score));
  return rows.filter((row) => row.score === top);
}

const brief = ({ id, function: fn, rights, provider, escalation, allowedActions, accessRole }) => ({
  id,
  function: fn,
  accessRole: accessRole || '',
  rights,
  provider,
  escalation,
  allowedActions,
});

// Who handles a case at a point in time: the main function, who acts when it is absent, the
// deputies and additional competences, the escalation path and the allowed actions. Gaps are
// named, never filled with an invented responsibility (FR-ROU-004, FR-ROU-005).
function resolve(model, query = {}, at = new Date().toISOString()) {
  if (!text(query.processFamily)) invalid('processFamily fehlt.');
  const when = date(at, 'at') || new Date().toISOString();
  const absent = (fn) =>
    model.absences.find(
      (row) => key(row.function) === key(fn) && activeAt(row, when, 'from', 'to')
    );
  const applicable = model.assignments
    .filter((row) => activeAt(row, when))
    .map((row) => ({ ...row, score: specificity(row, query) }))
    .filter((row) => row.score >= 0);
  const byKind = (kind) => {
    const rows = applicable.filter((row) => row.kind === kind);
    return rows.length ? mostSpecific(rows) : [];
  };
  const mains = byKind('main');
  const deputies = byKind('deputy');
  const competences = byKind('competence');
  const main = mains[0] || null;
  const mainAbsence = main ? absent(main.function) : null;
  const availableDeputy = deputies.find((row) => !absent(row.function)) || null;
  const acting = main && !mainAbsence ? main : availableDeputy;
  const escalation = main?.escalation || deputies.find((row) => row.escalation)?.escalation || '';
  return {
    at: when,
    query: {
      processFamily: text(query.processFamily),
      ...Object.fromEntries(SCOPE_FIELDS.map((field) => [field, text(query[field])])),
    },
    primary: main ? { ...brief(main), absent: Boolean(mainAbsence) } : null,
    acting: acting ? { ...brief(acting), as: acting === main ? 'main' : 'deputy' } : null,
    deputies: deputies.map((row) => ({ ...brief(row), absent: Boolean(absent(row.function)) })),
    competences: competences.map(brief),
    escalation,
    escalationPolicy: model.escalationPolicy || null,
    gaps: [
      ...(main ? [] : ['owner_gap']),
      ...(mains.length > 1 ? ['ambiguous_owner'] : []),
      ...(deputies.length ? [] : ['deputy_gap']),
      ...(escalation ? [] : ['escalation_gap']),
      ...(main && !acting ? ['nobody_available'] : []),
    ],
  };
}

// Aggregated gaps and risks of the model at a point in time (FR-ORG-006): scopes without main
// responsibility, deputy or escalation, scopes with competing mains, and functions that carry main
// responsibility for many scopes. Functions only, no persons.
function gaps(model, at = new Date().toISOString()) {
  const when = date(at, 'at') || new Date().toISOString();
  const scopes = new Map();
  for (const row of model.assignments.filter((entry) => activeAt(entry, when))) {
    const scope = [row.processFamily, ...SCOPE_FIELDS.map((field) => row[field])];
    const id = scope.map(key).join('|');
    if (!scopes.has(id))
      scopes.set(id, {
        processFamily: row.processFamily,
        ...Object.fromEntries(SCOPE_FIELDS.map((field) => [field, row[field]])),
      });
  }
  const rows = [...scopes.values()].map((scope) => {
    const found = resolve(model, scope, when);
    return { scope, gaps: found.gaps, primary: found.primary?.function || '' };
  });
  const load = new Map();
  for (const row of rows.filter((entry) => entry.primary))
    load.set(row.primary, (load.get(row.primary) || 0) + 1);
  return {
    at: when,
    scopes: rows.filter((row) => row.gaps.length),
    overload: [...load.entries()]
      .filter(([, count]) => count > OVERLOAD_SCOPES)
      .map(([fn, count]) => ({ function: fn, mainScopes: count })),
    totals: {
      scopes: rows.length,
      ownerGaps: rows.filter((row) => row.gaps.includes('owner_gap')).length,
      deputyGaps: rows.filter((row) => row.gaps.includes('deputy_gap')).length,
      escalationGaps: rows.filter((row) => row.gaps.includes('escalation_gap')).length,
    },
  };
}

module.exports = { KINDS, PROVIDERS, RIGHTS, gaps, ignoredFields, normalizeModel, resolve };
