'use strict';

// Application memory of the CET Companion: what a person's companion saw on one connection
// (a screenshot after each settled screen change) and what was done before it (clicks, typed
// text, keys). Kept per tenant and connection, deletable per connection, removed after the
// retention period. A later background pass builds a catalog of the application's screens from
// it (fields, buttons, where a click leads), so the companion and CET know the application.

const crypto = require('node:crypto');
const path = require('node:path');

const OBSERVATION_PREFIX = 'cob:';
const ACTION_TYPES = Object.freeze(['click', 'type', 'key', 'scroll']);
// Below the 1 MB a proxy in front of CET may refuse, with room for the rest of the request.
const MAX_IMAGE_BASE64 = 760 * 1024;
const MAX_ACTIONS = 50;
const MAX_LISTED = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RETENTION_DAYS = 30;
const MIME_EXT = Object.freeze({ 'image/jpeg': 'jpg', 'image/png': 'png' });

function enabled(env = process.env) {
  return String(env.COMPANION_MEMORY ?? 'true').toLowerCase() !== 'false';
}

function retentionDays(env = process.env) {
  const days = Number(env.COMPANION_MEMORY_RETENTION_DAYS);
  return Number.isFinite(days) && days > 0 ? days : DEFAULT_RETENTION_DAYS;
}

function hash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 32);
}

/** Directory of one tenant's connection below the files root (names hashed, no raw values). */
function connectionDir(root, tenantId, connectionKey) {
  return path.join(root, hash(tenantId), hash(String(connectionKey).toLowerCase()));
}

function observationId(id) {
  return `${OBSERVATION_PREFIX}${id}`;
}

/** The actions as stored: only known fields, text and keys cut to length. */
function cleanActions(actions = []) {
  return actions.slice(0, MAX_ACTIONS).map((action) => ({
    type: action.type,
    ...(action.point
      ? { point: { x: Math.round(action.point.x), y: Math.round(action.point.y) } }
      : {}),
    ...(action.button ? { button: action.button } : {}),
    ...(action.text ? { text: String(action.text).slice(0, 200) } : {}),
    ...(action.key ? { key: String(action.key).slice(0, 40) } : {}),
    ...(action.direction ? { direction: action.direction } : {}),
  }));
}

function expired(doc, now = Date.now(), days = retentionDays()) {
  return now - Date.parse(doc.createdAt) > days * DAY_MS;
}

/** An observation without tenant internals, for listings. */
function publicObservation(doc) {
  return {
    id: doc._id.slice(OBSERVATION_PREFIX.length),
    connectionKey: doc.connectionKey,
    screen: doc.screen,
    actions: doc.actions,
    caseId: doc.caseId || null,
    size: doc.size,
    createdAt: doc.createdAt,
    analysedAt: doc.analysedAt || null,
  };
}

module.exports = {
  OBSERVATION_PREFIX,
  ACTION_TYPES,
  MAX_IMAGE_BASE64,
  MAX_ACTIONS,
  MAX_LISTED,
  MIME_EXT,
  enabled,
  retentionDays,
  connectionDir,
  observationId,
  cleanActions,
  expired,
  publicObservation,
};
