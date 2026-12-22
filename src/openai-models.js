'use strict';

const FACADE_MODEL = 'cernion-agent-mvp';
const GOVERNANCE_MODEL = 'cernion-governance-assistant';
// Cernion-Chat products are not listed here: their model ids come from the package catalog
// (src/package-models.js). LOTSE_MODEL names the first package's model id for its completion.
const LOTSE_MODEL = 'cernion-netzanschluss-lotse';
// Preserve accepted compatibility aliases; discovery and validation share this source.
const SUPPORTED_MODELS = new Set([
  FACADE_MODEL,
  GOVERNANCE_MODEL,
  'cernion-agent',
  'gpt-4o-mini',
  'gpt-4o',
]);
module.exports = { FACADE_MODEL, GOVERNANCE_MODEL, LOTSE_MODEL, SUPPORTED_MODELS };
