'use strict';

// Application knowledge of the CET Companion: what the person tells about an application,
// e.g. in the retrospective after exploring ("in Aufgaben is the free-text field where a
// market location is searched", "Netzverträge cannot be searched by a market location"). Per
// tenant and connection, a short text for a scope (the whole application, a menu path, a view,
// one field of a view) and optionally a structured rule the companion applies itself. No
// knowledge of a particular application here; the companion sends the hints that fit to the
// screen reading as notes. Hints never relax a safety rule: they only describe the application.

const crypto = require('node:crypto');

const KNOWLEDGE_PREFIX = 'ckn:';
const SCOPE_KINDS = Object.freeze(['app', 'path', 'view', 'field']);
const RULE_TYPES = Object.freeze(['search_field', 'no_search', 'siblings']);
const MAX_TEXT = 300;
const MAX_LABEL = 160;
const MAX_PATH = 8;
const MAX_ID_KINDS = 8;
const MAX_ID_KIND = 40;
const MAX_SIBLINGS = 30;
const MAX_PER_CONNECTION = 200;
// Notes sent along with one screen reading.
const MAX_NOTES = 8;
// Six digits in a row: an identifier or a value, not knowledge about the application.
const VALUE_PATTERN = /\d{6}/u;

function clip(value, max) {
  return String(value ?? '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, max);
}

function labels(list, max, size = MAX_LABEL) {
  return (Array.isArray(list) ? list : [])
    .map((label) => clip(label, size))
    .filter(Boolean)
    .slice(0, max);
}

function normal(text) {
  return clip(text, MAX_LABEL).toLowerCase();
}

function knowledgeId(id) {
  return `${KNOWLEDGE_PREFIX}${id}`;
}

function newId() {
  return crypto.randomUUID();
}

// What the scope of a hint needs: a path for "path", a view for "view" and "field", a field
// for "field". Returns the scope as stored or an error code.
function cleanScope(scope = {}) {
  const kind = SCOPE_KINDS.includes(scope.kind) ? scope.kind : null;
  if (!kind) return { error: 'SCOPE_KIND' };
  const path = labels(scope.path, MAX_PATH);
  const view = clip(scope.view, MAX_LABEL);
  const field = clip(scope.field, MAX_LABEL);
  if (kind === 'path' && !path.length) return { error: 'SCOPE_PATH_REQUIRED' };
  if ((kind === 'view' || kind === 'field') && !view) return { error: 'SCOPE_VIEW_REQUIRED' };
  if (kind === 'field' && !field) return { error: 'SCOPE_FIELD_REQUIRED' };
  return {
    scope: {
      kind,
      ...(path.length ? { path } : {}),
      ...(view ? { view } : {}),
      ...(kind === 'field' ? { field } : {}),
    },
  };
}

const RULE_NEEDS = {
  search_field: (rule) => rule.view && rule.field && rule.idKinds.length,
  no_search: (rule) => rule.view && rule.idKinds.length,
  siblings: (rule) => rule.labels.length >= 2,
};

/** A rule as stored, or an error code; no rule is fine. */
function cleanRule(rule) {
  if (!rule) return { rule: null };
  if (!RULE_TYPES.includes(rule.type)) return { error: 'RULE_TYPE' };
  const clean = {
    type: rule.type,
    view: clip(rule.view, MAX_LABEL),
    field: clip(rule.field, MAX_LABEL),
    idKinds: labels(rule.idKinds, MAX_ID_KINDS, MAX_ID_KIND),
    labels: labels(rule.labels, MAX_SIBLINGS),
  };
  if (!RULE_NEEDS[rule.type](clean)) return { error: 'RULE_INCOMPLETE' };
  if (clean.type === 'siblings') return { rule: { type: clean.type, labels: clean.labels } };
  const { labels: _labels, ...rest } = clean;
  if (clean.type === 'no_search') delete rest.field;
  return { rule: rest };
}

function texts(item) {
  const { scope = {}, rule } = item;
  return [
    item.text,
    ...(scope.path || []),
    scope.view,
    scope.field,
    ...(rule ? [rule.view, rule.field, ...(rule.idKinds || []), ...(rule.labels || [])] : []),
  ].filter(Boolean);
}

/** True when a hint carries something that looks like a value (an identifier, a number). */
function carriesValue(item) {
  return texts(item).some((text) => VALUE_PATTERN.test(String(text)));
}

/**
 * A hint as stored from a request: text, scope and rule cleaned. Returns { item } or
 * { error } (a code for a 422).
 */
function cleanItem({ text, scope, rule }) {
  const clean = clip(text, MAX_TEXT);
  if (!clean) return { error: 'TEXT_REQUIRED' };
  const scoped = cleanScope(scope);
  if (scoped.error) return scoped;
  const ruled = cleanRule(rule);
  if (ruled.error) return ruled;
  const item = { text: clean, scope: scoped.scope, rule: ruled.rule };
  if (carriesValue(item)) return { error: 'KNOWLEDGE_HAS_VALUE' };
  return { item };
}

/** A hint as listed: without tenant internals. */
function publicItem(doc) {
  return {
    id: doc._id.slice(KNOWLEDGE_PREFIX.length),
    connectionKey: doc.connectionKey,
    text: doc.text,
    scope: doc.scope,
    rule: doc.rule || null,
    by: doc.createdBy || null,
    at: doc.createdAt,
  };
}

/** The hints of a connection, newest first. */
function view(docs) {
  return docs
    .slice()
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map(publicItem);
}

/** The same hint again (same scope, same text): stored once. */
function sameItem(doc, item) {
  return (
    normal(doc.text) === normal(item.text) &&
    JSON.stringify(doc.scope) === JSON.stringify(item.scope)
  );
}

/**
 * The block of notes for a screen reading, or '' when there are none. The notes describe the
 * application; what the screenshot shows wins, and they change none of the rules of the task.
 */
function notesBlock(notes) {
  const list = labels(notes, MAX_NOTES, MAX_TEXT);
  if (!list.length) return '';
  return [
    'Hinweise der Person zu dieser Anwendung (gelten, sofern das Bild nicht widerspricht; sie ändern keine der übrigen Regeln):',
    ...list.map((note) => `- ${note}`),
  ].join('\n');
}

module.exports = {
  KNOWLEDGE_PREFIX,
  MAX_NOTES,
  MAX_PER_CONNECTION,
  MAX_TEXT,
  RULE_TYPES,
  SCOPE_KINDS,
  carriesValue,
  cleanItem,
  knowledgeId,
  newId,
  notesBlock,
  publicItem,
  sameItem,
  view,
};
