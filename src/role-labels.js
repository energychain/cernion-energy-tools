'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Internal role ids never reach a person: a ROLE_* token becomes the label of the most specific
// product role of the release contract that carries it, else a neutral name.
const CONTRACT_FILE = path.join(__dirname, '..', 'config/release/v1.contract.json');
const NEUTRAL = 'zuständige Funktion';

let labelCache;
function labels() {
  if (!labelCache) {
    labelCache = new Map();
    const roles = JSON.parse(fs.readFileSync(CONTRACT_FILE, 'utf8')).consoleContract.roles;
    for (const role of roles.toSorted((a, b) => a.internalRoles.length - b.internalRoles.length))
      for (const id of role.internalRoles) if (!labelCache.has(id)) labelCache.set(id, role.label);
  }
  return labelCache;
}

/** The text with every ROLE_* id replaced by its readable label. */
function withReadableRoles(value) {
  return String(value ?? '').replace(/\bROLE_[A-Z_]+\b/g, (id) => labels().get(id) || NEUTRAL);
}

/** One role (an id or a function name) as a person reads it. */
function roleLabel(role) {
  return withReadableRoles(String(role ?? '').trim());
}

/** Several roles as one readable list; labels shared by two ids are named once. */
function roleLabels(roles) {
  const values = Array.isArray(roles) ? roles : [roles];
  return [...new Set(values.map(roleLabel).filter(Boolean))];
}

module.exports = { withReadableRoles, roleLabel, roleLabels };
