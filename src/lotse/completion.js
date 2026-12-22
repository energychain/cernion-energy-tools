'use strict';

/**
 * Netzanschluss-Lotse: OpenAI-compatible completion for the Cernion-Chat.
 *
 * Called by openai-compatible.chatCompletions for the model `cernion-netzanschluss-lotse` after
 * the facade has checked authentication and the gateway identity (metadata carries the
 * Cernion-Chat user and organisation). The turn itself runs in the `lotse` service.
 */

const crypto = require('crypto');
const { LOTSE_MODEL } = require('../openai-models');

const estimateTokens = (text) => (text ? Math.ceil(String(text).length / 4) : 0);

function latestUserIndex(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1)
    if (messages[index].role === 'user') return index;
  return -1;
}

async function lotseCompletion(ctx, messages, metadata = {}) {
  const index = latestUserIndex(messages);
  const message = index >= 0 ? String(messages[index].content || '').trim() : '';
  if (!message) {
    const { MoleculerClientError } = require('moleculer').Errors;
    throw new MoleculerClientError('A user message is required.', 400, 'message_required');
  }
  const result = await ctx.call('lotse.chat', {
    message,
    recentMessages: messages
      .slice(0, index)
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({ role: m.role, content: String(m.content || '') })),
    ...(metadata.openWebuiConversationId || metadata.conversationId
      ? { conversationId: String(metadata.openWebuiConversationId || metadata.conversationId) }
      : {}),
    ...(metadata.openWebuiUserId ? { openWebuiUserId: String(metadata.openWebuiUserId) } : {}),
    ...(metadata.openWebuiUserEmail
      ? { openWebuiUserEmail: String(metadata.openWebuiUserEmail) }
      : {}),
    ...(metadata.openWebuiOrgId ? { openWebuiOrgId: String(metadata.openWebuiOrgId) } : {}),
    ...(metadata.client ? { client: String(metadata.client) } : {}),
  });
  const promptTokens = estimateTokens(message);
  const completionTokens = estimateTokens(result.content);
  return {
    id: `chatcmpl_${crypto.randomUUID().replace(/-/g, '')}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: LOTSE_MODEL,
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
      facade: 'openai-compatible-netzanschluss-lotse',
      sourceAction: 'lotse.chat',
      safety: 'advisory_only_no_process_action',
      tenantId: result.tenantId || null,
    },
  };
}

module.exports = { lotseCompletion };
