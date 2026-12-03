'use strict';

const kinds = require('./workbench-identifier-kinds.json');
const codes = require('./workbench-code-catalog.json');
const { isSensitiveField } = require('./prompt-scrubber');
const labels = require('./case-status-labels.json');

function strongIdentifiers(entries = [], types = {}) {
  return entries.filter(({ kind }) => {
    const key = kind.toLowerCase().replace(/[_\s-]/gu, '');
    if (isSensitiveField(kind) || kinds.nonReferenceKinds.includes(key)) return false;
    if (codes.types.some((item) => item.kind === kind)) return false;
    if (types[kind]?.strength === 'weak') return false;
    return types[kind]?.strength === 'strong' || kinds.strongReferenceKinds.includes(key);
  });
}

function sameStrongSubject(source, target, types = {}, exact = false) {
  const left = strongIdentifiers(source, types);
  const right = strongIdentifiers(target, types);
  if (!left.length || !right.length || (exact && left.length !== right.length)) return false;
  return left.every((id) =>
    right.some((other) => id.kind === other.kind && id.value === other.value)
  );
}

// Why two cases may not be merged (RFP FR-COR-003), or null when they may: a merge needs the same
// open subject proven by identical strong identifiers. A conflicting value of the same identifier
// kind and missing proof are named apart, so the refusal says what a person has to check.
function mergeRefusal(target, source, types = {}) {
  if (source.cetCaseId === target.cetCaseId) return 'SAME_CASE';
  if (!openCase(target) || !openCase(source)) return 'CASE_NOT_OPEN';
  const left = strongIdentifiers(target.typedIdentifiers, types);
  const right = strongIdentifiers(source.typedIdentifiers, types);
  const conflict = left.some((id) =>
    right.some((other) => other.kind === id.kind && other.value !== id.value)
  );
  if (conflict) return 'IDENTIFIER_CONFLICT';
  if (!sameStrongSubject(target.typedIdentifiers, source.typedIdentifiers, types, true))
    return 'IDENTIFIER_INSUFFICIENT';
  return null;
}
const MERGE_REFUSALS = {
  SAME_CASE: 'Ein Fall kann nicht mit sich selbst zusammengeführt werden.',
  CASE_NOT_OPEN: 'Nur offene Fälle können zusammengeführt werden.',
  IDENTIFIER_CONFLICT:
    'Die Fälle tragen für dieselbe Kennungsart verschiedene Werte; sie bleiben getrennt.',
  IDENTIFIER_INSUFFICIENT:
    'Gleiche starke Kennungen fehlen; ohne diesen Nachweis bleiben die Fälle getrennt.',
};

function openCase(state) {
  return (
    !state.mergedInto &&
    !['discarded', 'closed', 'completed', 'resolved'].includes(state.disposition) &&
    !['closed', 'completed', 'resolved'].includes(state.status) &&
    !['closed', 'completed', 'resolved'].includes(state.lastClassification?.readinessState)
  );
}

function statusLabel(status) {
  return Object.hasOwn(labels, status) ? labels[status] : labels.unknown;
}

function readableCaseText(text) {
  const codes = Object.keys(labels).filter((key) => key.includes('_'));
  return String(text || '').replace(new RegExp(`\\b(?:${codes.join('|')})\\b`, 'gu'), statusLabel);
}

function caseLabel(item) {
  const summary = readableCaseText(item.summary || 'Vorgang ohne Kurzbeschreibung')
    .replace(/\s+/gu, ' ')
    .slice(0, 160);
  const creator = item.responsible?.length ? `; angelegt von ${item.responsible.join(', ')}` : '';
  const status = ['closed', 'completed', 'resolved', 'blocked'].includes(item.status)
    ? `; ${statusLabel(item.status)}`
    : '';
  return `${item.displayRef || item.cetCaseId} (${summary}${status}${creator})`;
}

module.exports = {
  strongIdentifiers,
  sameStrongSubject,
  mergeRefusal,
  MERGE_REFUSALS,
  openCase,
  statusLabel,
  caseLabel,
  readableCaseText,
};
