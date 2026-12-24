'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Internal role ids never reach a person: a ROLE_* token becomes the label of the most specific
// product role of the release contract that carries it, else a neutral name.
const CONTRACT_FILE = path.join(__dirname, '..', 'config/release/v1.contract.json');
const NEUTRAL = 'zuständige Funktion';

let roleLabels;
function labels() {
  if (!roleLabels) {
    roleLabels = new Map();
    const roles = JSON.parse(fs.readFileSync(CONTRACT_FILE, 'utf8')).consoleContract.roles;
    for (const role of roles.toSorted((a, b) => a.internalRoles.length - b.internalRoles.length))
      for (const id of role.internalRoles) if (!roleLabels.has(id)) roleLabels.set(id, role.label);
  }
  return roleLabels;
}

/** The text with every ROLE_* id replaced by its readable label. */
function withReadableRoles(value) {
  return String(value ?? '').replace(/\bROLE_[A-Z_]+\b/g, (id) => labels().get(id) || NEUTRAL);
}

module.exports = { withReadableRoles };
