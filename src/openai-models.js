'use strict';

const FACADE_MODEL = 'cernion-agent-mvp';
const GOVERNANCE_MODEL = 'cernion-governance-assistant';
// Cernion-Chat products: own models, offered to a tenant only when its product profile enables
// them (the static discovery catalog does not list them).
const LOTSE_MODEL = 'cernion-netzanschluss-lotse';
const PRODUCT_MODELS = new Set([LOTSE_MODEL]);
// Preserve accepted compatibility aliases; discovery and validation share this source.
const SUPPORTED_MODELS = new Set([
  FACADE_MODEL,
  GOVERNANCE_MODEL,
  'cernion-agent',
  'gpt-4o-mini',
  'gpt-4o',
]);
module.exports = { FACADE_MODEL, GOVERNANCE_MODEL, LOTSE_MODEL, PRODUCT_MODELS, SUPPORTED_MODELS };
