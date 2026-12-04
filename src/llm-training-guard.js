'use strict';

// No training on production data (RFP SEC-006). Every model call carries how its exclusion from
// provider training is ensured: run locally, by a request option the adapter always sends, or by a
// recorded contract. A call that asks for training is refused and reported; with
// LLM_NO_TRAINING_STRICT a provider without verified exclusion is refused as well.

const { MoleculerError } = require('moleculer').Errors;

const LOCAL = new Set(['ollama']);
// OpenAI-compatible endpoints receive `store: false` on every chat request (adapters/openai-compat).
const REQUEST_OPTION = new Set(['openai', 'openai-compat', 'azure']);

function trainingExclusion(providerId, env = process.env) {
  if (LOCAL.has(providerId)) return { mode: 'local', reference: '' };
  const contract = String(env.LLM_TRAINING_EXCLUSION || '').trim() === 'contract';
  const reference = String(env.LLM_TRAINING_EXCLUSION_REF || '').trim();
  if (REQUEST_OPTION.has(providerId))
    return { mode: contract ? 'request_option+contract' : 'request_option', reference };
  return { mode: contract ? 'contract' : 'unverified', reference };
}

const truthy = (value) => value === true || value === 'true';

// Refuses a call that asks for training, or one without verified exclusion in strict mode, before
// anything is sent; the refusal is reported as a governance event.
function assertNoTraining(providerId, options = {}, env = process.env) {
  const exclusion = trainingExclusion(providerId, env);
  const requested = truthy(options.training) || truthy(options.allowTraining);
  const unverified = exclusion.mode === 'unverified' && truthy(env.LLM_NO_TRAINING_STRICT);
  if (requested || unverified) {
    const reason = requested ? 'training_requested' : 'exclusion_unverified';
    options.broker
      ?.emit?.('governance.event', {
        kind: 'llm_training_blocked',
        reason,
        provider: providerId,
        tenantId: options.tenantId || null,
        at: new Date().toISOString(),
      })
      ?.catch?.(() => {});
    throw new MoleculerError(
      requested
        ? 'Model calls must not allow training on the data.'
        : 'The model provider has no verified training exclusion.',
      403,
      'LLM_TRAINING_BLOCKED',
      { reason, provider: providerId }
    );
  }
  return exclusion;
}

module.exports = { assertNoTraining, trainingExclusion };
