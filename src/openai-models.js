'use strict';

const FACADE_MODEL = 'cernion-agent-mvp';
const GOVERNANCE_MODEL = 'cernion-governance-assistant';
// Cernion-Chat products are not listed here: their model ids come from the package catalog
// (src/package-models.js).
// Preserve accepted compatibility aliases; discovery and validation share this source.
const SUPPORTED_MODELS = new Set([
  FACADE_MODEL,
  GOVERNANCE_MODEL,
  'cernion-agent',
  'gpt-4o-mini',
  'gpt-4o',
]);
// The colleague answers conversation turns: a plain chat turn for the facade model or one of its
// aliases goes to the governance assistant (case state, evidence discipline, one case per
// conversation). A request with its own OpenAI tools keeps its separate tool-calling contract.
// CET_FACADE_CHAT_REDIRECT=off restores the legacy facade path.
const FACADE_ALIASES = new Set([FACADE_MODEL, 'cernion-agent', 'gpt-4o-mini', 'gpt-4o']);

function colleagueModel(requestedModel, { hasTools = false, env = process.env } = {}) {
  const off =
    String(env.CET_FACADE_CHAT_REDIRECT || '')
      .trim()
      .toLowerCase() === 'off';
  return !off && !hasTools && FACADE_ALIASES.has(requestedModel)
    ? GOVERNANCE_MODEL
    : requestedModel;
}

module.exports = { FACADE_MODEL, GOVERNANCE_MODEL, SUPPORTED_MODELS, colleagueModel };
