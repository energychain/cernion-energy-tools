'use strict';

/**
 * OpenAI-compatible completion for a package model id.
 *
 * Called by openai-compatible.chatCompletions after the facade has checked authentication, the
 * gateway identity (metadata carries the chat user and organisation) and the tenant's package
 * assignment. The turn itself runs in the packages service (`packages.chat`).
 */

const crypto = require('node:crypto');

const estimateTokens = (text) => (text ? Math.ceil(String(text).length / 4) : 0);

function latestUserIndex(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1)
    if (messages[index].role === 'user') return index;
  return -1;
}

const IDENTITY_FIELDS = Object.freeze([
  'openWebuiUserId',
  'openWebuiUserEmail',
  'openWebuiOrgId',
  'client',
]);

function identity(metadata) {
  const result = {};
  const conversationId = metadata.openWebuiConversationId || metadata.conversationId;
  if (conversationId) result.conversationId = String(conversationId);
  for (const field of IDENTITY_FIELDS) if (metadata[field]) result[field] = String(metadata[field]);
  return result;
}

/**
 * @param {object} ctx       Moleculer context of the facade call
 * @param {object} model     { packageId, modelId } of the resolved model
 * @param {Array} messages   normalised chat messages
 * @param {object} metadata  facade metadata (gateway identity)
 */
async function packageCompletion(ctx, model, messages, metadata = {}) {
  const index = latestUserIndex(messages);
  const message = index >= 0 ? String(messages[index].content || '').trim() : '';
  if (!message) {
    const { MoleculerClientError } = require('moleculer').Errors;
    throw new MoleculerClientError('A user message is required.', 400, 'message_required');
  }
  const result = await ctx.call('packages.chat', {
    packageId: model.packageId,
    message,
    recentMessages: messages
      .slice(0, index)
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({ role: m.role, content: String(m.content || '') })),
    ...identity(metadata),
  });
  const promptTokens = estimateTokens(message);
  const completionTokens = estimateTokens(result.content);
  return {
    id: `chatcmpl_${crypto.randomUUID().replaceAll('-', '')}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model.modelId,
    choices: [
      { index: 0, message: { role: 'assistant', content: result.content }, finish_reason: 'stop' },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
    metadata: result.metadata,
    cernion: {
      facade: 'openai-compatible-package',
      sourceAction: 'packages.chat',
      package: model.packageId,
      safety: 'advisory_only_no_process_action',
      tenantId: result.tenantId || null,
    },
  };
}

module.exports = { packageCompletion };
