const crypto = require('crypto');
const coverageTurn = require('../src/function-coverage-turn');
const { noticeDeliveryOptions, prependNotice } = require('../src/shared-service-notices');
const { Errors } = require('moleculer');
const { CHAT_MODES } = require('../src/personal-agent-routing');
const llmClient = require('../src/llm-client');
const { classifyRequestedEffect } = require('../src/operation-capability-classifier');
const {
  classifyWorkbenchIntent,
  lookupIntent,
  resolveWorkbenchFollowup,
  isReadOnlyIntent,
  renderWorkbenchResponse,
} = require('../src/workbench-intent-router');

const {
  FACADE_MODEL,
  GOVERNANCE_MODEL,
  SUPPORTED_MODELS,
  colleagueModel,
} = require('../src/openai-models');
const { packageAssigned, resolveProductModel } = require('../src/package-models');
const { gatewayForbidden } = require('../src/auth/token-policy');
const FACADE_IMAGE_MODEL = 'cernion-image-mvp';
const MAX_IMAGE_COUNT = 4;
const MAX_IMAGE_PROMPT_LENGTH = 4000;
const FACADE_EMBEDDING_MODEL = 'cernion-embedding-mvp';
const MAX_EMBEDDING_INPUTS = 100;

function openAiError(message, statusCode = 400, code = 'invalid_request_error') {
  return new Errors.MoleculerClientError(message, statusCode, code, {
    openai: {
      error: {
        message,
        type: statusCode === 401 ? 'authentication_error' : 'invalid_request_error',
        code,
      },
    },
  });
}

function compactString(value, maxLength = 4000) {
  const text = String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1)).trim()}…`;
}

// Preserve Markdown structure in user-facing assistant replies. Input/context
// strings are deliberately compacted above, but collapsing output whitespace
// would turn headings, paragraphs and lists into an unreadable single line.
function compactMarkdown(value, maxLength = 6000) {
  const text = String(value == null ? '' : value)
    .replace(/\r\n?/g, '\n')
    .trim();
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

function normalizeContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part?.type === 'text') return part.text || '';
        if (typeof part?.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function normalizeMessages(rawMessages, { preserveDocuments = false } = {}) {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    throw openAiError('messages must be a non-empty array.', 400, 'messages_required');
  }

  const mapped = rawMessages.map((message, index) => {
    const role = String(message?.role || '')
      .trim()
      .toLowerCase();

    if (!role) {
      throw openAiError(`messages[${index}].role is required.`, 400, 'message_role_required');
    }

    // An assistant message that only carries tool_calls (the standard
    // OpenAI tool-calling turn) has no text content — content:null is
    // expected there, not a malformed request.
    const hasToolCalls =
      role === 'assistant' && Array.isArray(message?.tool_calls) && message.tool_calls.length > 0;
    const rawContent = normalizeContent(message?.content);
    const parsed = preserveDocuments
      ? require('../src/workbench-document-input').documentInput(rawContent)
      : null;
    const content = preserveDocuments
      ? parsed.documents.length
        ? rawContent
        : compactMarkdown(rawContent, require('../src/workbench-thread').maxInputChars())
      : compactString(normalizeContent(message?.content), 2000);

    // A failed earlier turn leaves an empty assistant message in the client's history; it
    // carries nothing and is skipped, so one failure does not reject every later turn.
    if (!content && !hasToolCalls && role === 'assistant' && index < rawMessages.length - 1)
      return null;
    if (!content && !hasToolCalls) {
      throw openAiError(`messages[${index}].content is required.`, 400, 'message_content_required');
    }
    if (role === 'tool' && !message?.tool_call_id) {
      throw openAiError(
        `messages[${index}].tool_call_id is required for role="tool".`,
        400,
        'tool_call_id_required'
      );
    }

    const normalized = { role, content: content || null };
    if (hasToolCalls) normalized.tool_calls = message.tool_calls;
    if (message?.tool_call_id) normalized.tool_call_id = String(message.tool_call_id);
    if (message?.name) normalized.name = String(message.name);
    return normalized;
  });
  const messages = mapped.filter(Boolean);

  if (!messages.some((message) => message.role === 'user')) {
    throw openAiError('At least one user message is required.', 400, 'user_message_required');
  }

  return messages;
}

// Validates and normalizes OpenAI-shaped `tools` (function-calling
// declarations). Returns [] when no tools were supplied — chatCompletions
// uses that to decide between the existing Personal-Agent consultation path
// and the tool-calling path.
function normalizeTools(rawTools) {
  if (rawTools == null) return [];
  if (!Array.isArray(rawTools)) {
    throw openAiError('tools must be an array.', 400, 'tools_invalid');
  }

  return rawTools.map((tool, index) => {
    const name = tool?.function?.name;
    if (tool?.type !== 'function' || !name) {
      throw openAiError(
        `tools[${index}] must be a function tool with a non-empty function.name.`,
        400,
        'tool_invalid'
      );
    }
    return {
      type: 'function',
      function: {
        name: String(name),
        description: tool.function.description ? String(tool.function.description) : '',
        parameters:
          tool.function.parameters && typeof tool.function.parameters === 'object'
            ? tool.function.parameters
            : { type: 'object', properties: {} },
      },
    };
  });
}

// Bounds for the structured conversation context we attach alongside `question`.
// These are deliberately small: this is a hint for genuine follow-ups, not a
// second retrieval query, so it must never be able to out-weigh the latest
// user message when Cernion evidence retrieval runs.
// No hard output limit: a worked-out answer (briefing, park package) is delivered in full. The
// former 6000-character cut had no technical reason; WORKBENCH_OUTPUT_MAX_CHARS can still set one.
function workbenchOutputLimit(env = process.env) {
  const value = Number(env.WORKBENCH_OUTPUT_MAX_CHARS);
  return Number.isFinite(value) && value > 0 ? value : Infinity;
}

const MAX_PRIOR_TURNS = 6;
const MAX_PROMPT_HINTS = 4;
const CONTEXT_HINT_MAX_LENGTH = 400;

// Locate the newest user turn by role, not by array position: OpenWebUI always
// appends chronologically, but scanning from the end keeps this correct even if
// a client ever appends trailing system/developer messages after the question.
function findLatestUserMessageIndex(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'user') return index;
  }
  return -1;
}

// Splits everything except the latest user message into two bounded, structured
// buckets instead of concatenating raw history into the retrieval query:
//  - promptHints: system/developer content, kept only as non-authoritative hints
//    (never authorization or tenant identity — that comes from ctx.meta).
//  - priorTurns: earlier user/assistant turns, for genuine follow-up questions,
//    truncated and capped so an old topic can never dominate the new one.
function buildConversationContext(messages, latestUserIndex) {
  const promptHints = [];
  const priorTurns = [];

  messages.forEach((message, index) => {
    if (index === latestUserIndex) return;
    if (message.role === 'system' || message.role === 'developer') {
      promptHints.push({
        role: message.role,
        content: compactString(message.content, CONTEXT_HINT_MAX_LENGTH),
      });
    } else if (
      index < latestUserIndex &&
      (message.role === 'user' || message.role === 'assistant')
    ) {
      priorTurns.push({
        role: message.role,
        content: compactString(message.content, CONTEXT_HINT_MAX_LENGTH),
      });
    }
  });

  return {
    promptHints: promptHints.slice(-MAX_PROMPT_HINTS),
    priorTurns: priorTurns.slice(-MAX_PRIOR_TURNS),
  };
}

// The outward OpenAI answer is always the finished, user-facing reply from
// personal-agent.chat (result.reply) — never groundingAnswer or
// consultingBrief, which are Copilot-composition inputs, not user answers.
// The fallback below only guards against a malformed/incomplete result.
function buildAssistantContent(result) {
  const reply = result?.reply;
  if (typeof reply === 'string' && reply.trim()) return compactMarkdown(reply, 6000);
  return 'Cernion was unable to generate an answer for this request.';
}

function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

// Tool/function-calling completion: a direct call to the configured
// background LLM (default Gemini) via llm-client.generateChat, entirely
// separate from the Personal-Agent evidence/consultation pipeline used by
// the plain-chat path above. Cernion only ever reports which tool the model
// wants to call and with what arguments — it never invokes the tool itself;
// that remains the caller's responsibility, exactly like real OpenAI
// tool-calling.
// Gemini needs the thought signature of each function call it returned when that call comes
// back in the history; OpenAI clients only return id, name and arguments. Kept per tenant and
// call id, bounded; the adapter covers unknown calls.
const THOUGHT_SIGNATURES = new Map();
const MAX_THOUGHT_SIGNATURES = 5000;
function signatureKey(ctx, id) {
  return `${ctx.meta.tenantId || ctx.meta.authUser?.tenantId || ''}:${id}`;
}
function rememberSignature(ctx, id, signature) {
  if (!signature) return;
  THOUGHT_SIGNATURES.set(signatureKey(ctx, id), signature);
  while (THOUGHT_SIGNATURES.size > MAX_THOUGHT_SIGNATURES)
    THOUGHT_SIGNATURES.delete(THOUGHT_SIGNATURES.keys().next().value);
}
function withSignatures(ctx, messages) {
  return messages.map((message) =>
    message.role === 'assistant' && Array.isArray(message.tool_calls)
      ? {
          ...message,
          tool_calls: message.tool_calls.map((call) => {
            const signature = call?.id && THOUGHT_SIGNATURES.get(signatureKey(ctx, call.id));
            return signature ? { ...call, thoughtSignature: signature } : call;
          }),
        }
      : message
  );
}

async function buildToolCallingChatCompletion(ctx, messages, tools, requestedModel) {
  const result = await llmClient.generateChat(withSignatures(ctx, messages), {
    tools,
    toolChoice: ctx.params.tool_choice,
    model: requestedModel === FACADE_MODEL ? undefined : requestedModel,
    tenantId: ctx.meta.tenantId || ctx.meta.authUser?.tenantId || undefined,
  });

  const promptTokens = estimateTokens(messages.map((message) => message.content || '').join('\n'));

  let message;
  let finishReason;
  if (Array.isArray(result.toolCalls) && result.toolCalls.length > 0) {
    message = {
      role: 'assistant',
      content: null,
      tool_calls: result.toolCalls.map((call) => {
        const id = `call_${crypto.randomUUID().replace(/-/g, '')}`;
        rememberSignature(ctx, id, call.thoughtSignature);
        return {
          id,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args || {}) },
        };
      }),
    };
    finishReason = 'tool_calls';
  } else {
    message = { role: 'assistant', content: result.content || '' };
    finishReason = 'stop';
  }

  const completionTokens = estimateTokens(
    message.content || JSON.stringify(message.tool_calls || [])
  );

  return {
    id: `chatcmpl_${crypto.randomUUID().replace(/-/g, '')}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: requestedModel,
    choices: [
      {
        index: 0,
        message,
        finish_reason: finishReason,
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
    cernion: {
      facade: 'openai-compatible-chat-completions-tool-calling',
      sourceAction: 'llm-client.generateChat',
      provider: llmClient.capabilities().provider,
      safety: 'tool_calls_returned_to_caller_for_execution_cernion_never_executes_a_tool',
      tenantId: ctx.meta.tenantId || ctx.meta.authUser?.tenantId || null,
    },
  };
}

// Fields by which an OpenAI-style client asks for training on or retention of its data.
const OPT_IN_FIELDS = ['training', 'allow_training', 'allowTraining', 'store'];
const optedIn = (value) => value === true || String(value).toLowerCase() === 'true';

function trainingOptIn(params = {}) {
  const metadata = params.metadata && typeof params.metadata === 'object' ? params.metadata : {};
  return OPT_IN_FIELDS.some((field) => optedIn(params[field]) || optedIn(metadata[field]));
}

module.exports = {
  name: 'openai-compatible',
  hooks: {
    before: { chatCompletions: coverageTurn.before },
    after: { chatCompletions: coverageTurn.after },
    error: { chatCompletions: coverageTurn.error },
  },

  actions: {
    chatCompletions: {
      params: {
        model: { type: 'string', optional: true, trim: true, max: 120 },
        messages: { type: 'array' },
        temperature: { type: 'number', optional: true, convert: true },
        max_tokens: { type: 'number', optional: true, integer: true, convert: true },
        metadata: { type: 'object', optional: true },
        cet_project_bundle: { type: 'object', optional: true },
        cet_client_context: { type: 'object', optional: true },
        stream: { type: 'boolean', optional: true, convert: true },
        tools: { type: 'array', optional: true },
        tool_choice: { type: 'any', optional: true },
      },
      openapi: {
        operationId: 'createChatCompletion',
        tags: ['OpenAI Compatible'],
        summary: 'Create an OpenAI-compatible Cernion Personal Agent chat completion',
        description:
          'Inbound OpenAI-compatible facade over the authenticated Cernion Personal Agent ' +
          '(personal-agent.chat), synthesized internally with Gemini. Returns a complete, ' +
          'polished answer for the caller, not an evidence/grounding packet for a downstream ' +
          'Copilot. Always runs in consultation mode (no execution, no consequential process ' +
          'action) — this is a hard, non-negotiable safety boundary and cannot be overridden by ' +
          'request metadata. It treats system/developer messages and prior turns as non-authoritative ' +
          'prompt context, never as authorization; tenant identity and authorization always come from ' +
          'the caller session, not the request body. When stream=true, the gateway ' +
          '(services/api.service.js) obtains the full result from this action first and then emits it ' +
          'as buffered chat.completion.chunk SSE frames — this is not genuine token-by-token streaming. ' +
          'When `tools` is supplied (OpenAI function-calling declarations), this action takes a separate ' +
          'path: it calls the configured background LLM directly (bypassing the Personal-Agent evidence ' +
          'pipeline) via `llm-client.generateChat` and returns either a normal text reply or a ' +
          '`tool_calls` array for the caller to execute — Cernion itself never invokes any tool.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              examples: {
                minimal: {
                  value: {
                    model: FACADE_MODEL,
                    messages: [
                      {
                        role: 'user',
                        content: 'Welche Cernion Evidenz ist fuer diesen Vorgang relevant?',
                      },
                    ],
                  },
                },
                toolCalling: {
                  summary: 'Tool/function calling (bypasses the Personal-Agent evidence pipeline)',
                  value: {
                    messages: [{ role: 'user', content: 'Wie ist das Wetter in Berlin?' }],
                    tools: [
                      {
                        type: 'function',
                        function: {
                          name: 'get_weather',
                          description: 'Get current weather for a location',
                          parameters: {
                            type: 'object',
                            properties: { location: { type: 'string' } },
                            required: ['location'],
                          },
                        },
                      },
                    ],
                    tool_choice: 'auto',
                  },
                },
              },
              schema: {
                type: 'object',
                required: ['messages'],
                properties: {
                  model: { type: 'string', default: FACADE_MODEL },
                  messages: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['role'],
                      properties: {
                        role: { type: 'string' },
                        content: { type: 'string', nullable: true },
                        tool_calls: { type: 'array' },
                        tool_call_id: { type: 'string' },
                        name: { type: 'string' },
                      },
                    },
                  },
                  temperature: { type: 'number' },
                  max_tokens: { type: 'integer' },
                  metadata: { type: 'object', additionalProperties: true },
                  stream: { type: 'boolean', default: false },
                  tools: {
                    type: 'array',
                    description: 'OpenAI-shaped function-calling tool declarations.',
                    items: {
                      type: 'object',
                      required: ['type', 'function'],
                      properties: {
                        type: { type: 'string', enum: ['function'] },
                        function: {
                          type: 'object',
                          required: ['name'],
                          properties: {
                            name: { type: 'string' },
                            description: { type: 'string' },
                            parameters: { type: 'object', additionalProperties: true },
                          },
                        },
                      },
                    },
                  },
                  tool_choice: {
                    description: '"auto" | "none" | "required" | {type:"function",function:{name}}',
                    oneOf: [
                      { type: 'string', enum: ['auto', 'none', 'required'] },
                      { type: 'object', additionalProperties: true },
                    ],
                  },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: 'OpenAI-compatible chat completion response',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['id', 'object', 'created', 'model', 'choices', 'usage'],
                  properties: {
                    id: { type: 'string' },
                    object: { type: 'string', enum: ['chat.completion'] },
                    created: { type: 'integer' },
                    model: { type: 'string' },
                    choices: { type: 'array' },
                    usage: { type: 'object' },
                    cernion: { type: 'object', additionalProperties: true },
                  },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        if (!ctx.meta?.authUser && !ctx.meta?.apiToken && !ctx.meta?.authSession) {
          throw openAiError('Authentication required.', 401, 'authentication_required');
        }
        // RFP SEC-006: a client's opt-in to training or retention on its data is refused before
        // anything is sent and recorded as a governance event; it was silently ignored before.
        if (trainingOptIn(ctx.params)) {
          try {
            require('../src/llm-training-guard').assertNoTraining('client-request', {
              training: true,
              tenantId: ctx.meta.tenantId || ctx.meta.authUser?.tenantId || null,
              broker: this?.broker,
            });
          } catch (error) {
            throw openAiError(error.message, 403, 'training_not_allowed');
          }
        }
        // stream is accepted but ignored here: this action always computes the full
        // advisory result and returns a normal chat.completion object. The HTTP
        // gateway (handleOpenAiChatCompletions in services/api.service.js) is
        // responsible for re-framing that object as buffered SSE chunks when the
        // caller requested stream=true — this action must stay transport-agnostic.
        const gateway = ctx.meta.apiToken?.type === 'gateway';
        const askedModel = String(ctx.params.model || FACADE_MODEL).trim() || FACADE_MODEL;
        // Gateway tokens name the governance model themselves; the facade stays closed to them (#736).
        const requestedModel = gateway
          ? askedModel
          : colleagueModel(askedModel, { hasTools: normalizeTools(ctx.params.tools).length > 0 });
        // Product models come from the package catalog (src/package-models.js): a task package's
        // modelId with a registered turn adapter.
        const product = SUPPORTED_MODELS.has(requestedModel)
          ? null
          : await resolveProductModel(ctx.broker, requestedModel);
        if (gateway && requestedModel !== GOVERNANCE_MODEL && !product) gatewayForbidden();
        if (!SUPPORTED_MODELS.has(requestedModel) && !product) {
          throw openAiError(
            `Unsupported model '${requestedModel}'. Use '${FACADE_MODEL}' or '${GOVERNANCE_MODEL}'.`,
            400,
            'model_not_supported'
          );
        }

        if (requestedModel === GOVERNANCE_MODEL && ctx.params.cet_project_bundle) {
          return require('../src/project-bundle-chat').projectBundleCompletion(
            ctx,
            GOVERNANCE_MODEL
          );
        }

        const messages = normalizeMessages(ctx.params.messages, {
          preserveDocuments: requestedModel === GOVERNANCE_MODEL,
        });
        const tools = normalizeTools(ctx.params.tools);
        const metadata =
          ctx.params.metadata && typeof ctx.params.metadata === 'object'
            ? { ...ctx.params.metadata }
            : {};
        if (ctx.params.cet_file_refs != null) metadata.fileRefs = ctx.params.cet_file_refs;
        if (gateway && ctx.params.cet_client_context) {
          const clientContext = ctx.params.cet_client_context;
          metadata.conversationId = clientContext.conversationId;
          metadata.openWebuiUserId = clientContext.openWebuiUserId;
          metadata.openWebuiOrgId = clientContext.openWebuiOrgId;
        }
        metadata.conversationId ??= ctx.params.chat_id;
        if (gateway) {
          if (metadata.client && metadata.client !== ctx.meta.apiToken.client) gatewayForbidden();
          metadata.client = ctx.meta.apiToken.client;
          const tokenOrg = ctx.meta.apiToken.externalOrgId;
          if (tokenOrg) {
            if (metadata.openWebuiOrgId != null && metadata.openWebuiOrgId !== tokenOrg)
              gatewayForbidden();
            metadata.openWebuiOrgId = tokenOrg;
          } else {
            ctx.broker?.logger?.warn(
              'Legacy gateway token without organization: metadata.openWebuiOrgId is required.'
            );
          }
          const headers = ctx.meta.requestHeaders || {};
          metadata.openWebuiUserId ??= headers['x-openwebui-user-id'];
          metadata.openWebuiUserEmail = headers['x-openwebui-user-email'];
          metadata.openWebuiConversationId ??=
            metadata.conversationId ?? headers['x-openwebui-chat-id'];
          if (
            (!metadata.openWebuiUserId && !metadata.openWebuiUserEmail) ||
            !metadata.openWebuiOrgId
          ) {
            throw openAiError(
              'Für diesen Nutzer ist noch kein Zugang eingerichtet. Bitte wenden Sie sich an Ihre Administration.',
              403,
              'WORKBENCH_MAPPING_REQUIRED'
            );
          }
        } else {
          // Caller metadata/forwarded headers are never delegated identity without a gateway token.
          delete metadata.openWebuiUserId;
          delete metadata.openWebuiOrgId;
          delete metadata.openWebuiUserEmail;
        }

        // Cernion-Chat product: the package's turn adapter answers on its own path; the governance
        // assistant below is not involved. A tenant assignment, when present, must name the package.
        if (product) {
          const tenantId =
            ctx.meta.apiToken?.tenantId || ctx.meta.tenantId || ctx.meta.authUser?.tenantId || null;
          if (!(await packageAssigned(ctx.broker, tenantId, product.packageId)))
            throw openAiError(
              `Model '${requestedModel}' is not assigned to this tenant.`,
              403,
              'model_not_enabled'
            );
          return product.adapter.complete(ctx, product, messages, metadata);
        }

        // Pasted screenshots arrive as image parts; they join the turn's files and are read there.
        if (gateway && requestedModel === GOVERNANCE_MODEL) {
          const imageRefs = await require('../src/openai-image-parts').storeImageParts(
            ctx,
            ctx.params.messages,
            metadata
          );
          if (imageRefs.length) metadata.fileRefs = [...(metadata.fileRefs || []), ...imageRefs];
        }

        if (requestedModel === GOVERNANCE_MODEL) {
          const latestUserIndex = findLatestUserMessageIndex(messages);
          const documentInput = require('../src/workbench-document-input');
          const rawQuestion = messages[latestUserIndex].content;
          const parsed = documentInput.documentInput(rawQuestion);
          const question = parsed.question;
          const recentMessages = messages.slice(0, latestUserIndex).map((message) => ({
            ...message,
            content: documentInput.documentInput(message.content).question,
          }));
          const requestedEffect = classifyRequestedEffect(question);
          const contentOnly =
            parsed.documents.length > 0 ||
            metadata.fileRefs?.length > 0 ||
            documentInput.documentReference(question) ||
            require('../src/workbench-background-task').backgroundTask(question) ||
            require('../src/workbench-thread').isDocumentInput(question);
          let intentMode;
          if (contentOnly || requestedEffect === 'draft_write') intentMode = 'decision_support';
          else if (requestedEffect === 'external_effect') intentMode = 'tool_run_request';
          else
            intentMode = classifyWorkbenchIntent(question, {
              cetCaseId: metadata.cetCaseId,
              recentMessages,
            });
          // Only a status lookup takes the read-only status path; a longer request is a turn. In
          // the conversation core the understanding decides about every turn (AP2).
          intentMode = lookupIntent(intentMode, question);
          if (
            isReadOnlyIntent(intentMode) &&
            require('../src/workbench-conversation-core').conversationCoreEnabled(
              ctx.meta?.apiToken?.tenantId
            )
          )
            intentMode = 'decision_support';
          const followup =
            intentMode === 'knowledge_query'
              ? resolveWorkbenchFollowup(question, { recentMessages })
              : null;
          const sourceAction =
            isReadOnlyIntent(intentMode) &&
            intentMode !== 'knowledge_query' &&
            requestedEffect === 'advisory_plan'
              ? 'workbench.query'
              : 'workbench.chat';
          const workbench = await ctx.call(
            sourceAction,
            {
              client: metadata.client || 'open-webui',
              channel: 'open-webui',
              ...(metadata.fileRefs != null ? { fileRefs: metadata.fileRefs } : {}),
              openWebuiConversationId: metadata.openWebuiConversationId || metadata.conversationId,
              openWebuiUserId: metadata.openWebuiUserId,
              ...(metadata.openWebuiUserEmail
                ? { openWebuiUserEmail: metadata.openWebuiUserEmail }
                : {}),
              openWebuiOrgId: metadata.openWebuiOrgId,
              clientId: metadata.clientId,
              knownContext: metadata.context,
              messages: recentMessages,
              message: followup
                ? `Vorheriges Thema (Gesprächskontext): ${followup.topic}\n${followup.observations.join('\n')}\nAktuelle Rückfrage: ${question}\nBitte erkläre den fachlichen Zusammenhang und die Bedeutung mit nötigen Einschränkungen und benötigten Details.`
                : rawQuestion,
              ...(isReadOnlyIntent(intentMode) ? { intentMode } : {}),
              requestId: metadata.requestId,
              correlationId: metadata.correlationId,
              ...(isReadOnlyIntent(intentMode) ? { cetCaseId: metadata.cetCaseId } : {}),
            },
            ...noticeDeliveryOptions(ctx)
          );
          const rendered = compactMarkdown(
            renderWorkbenchResponse(workbench, intentMode, followup),
            workbench.documentReview ? 1000000 : workbenchOutputLimit()
          );
          const content = prependNotice(workbench, rendered);
          const promptTokens = estimateTokens(question);
          const completionTokens = estimateTokens(content);
          return {
            id: `chatcmpl_${crypto.randomUUID().replace(/-/g, '')}`,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: GOVERNANCE_MODEL,
            choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: promptTokens + completionTokens,
            },
            metadata: {
              intentMode,
              ...workbench.metadata,
              ...(intentMode === 'system_activity_query' && workbench.resolution
                ? { resolution: workbench.resolution }
                : {}),
              cetCaseId: workbench.cetCaseId,
              caseStateVersion: workbench.caseStateVersion,
              primaryDomain: workbench.primaryDomain,
              readinessState: workbench.readinessState,
              phaseTimes: workbench.phaseTimes,
              sources: workbench.sources,
              pendingEvents:
                workbench.pendingEvents ??
                workbench.eventSummary?.unacknowledged ??
                workbench.eventSummary?.pending ??
                workbench.events?.length ??
                0,
            },
            cernion: {
              facade: 'openai-compatible-cet-governed-workbench',
              sourceAction,
              intentMode,
              safety: isReadOnlyIntent(intentMode)
                ? 'cet_mapped_read_only_query'
                : 'cet_classify_continue_forced_by_workbench',
              tenantId:
                ctx.meta.tenantId ||
                ctx.meta.authUser?.tenantId ||
                ctx.meta.apiToken?.tenantId ||
                null,
              result: workbench,
            },
          };
        }

        // A caller-supplied `tools` array switches to a separate path: a
        // direct call to the configured background LLM (bypassing the
        // Personal-Agent evidence pipeline entirely), returning either a
        // normal reply or an OpenAI-shaped tool_calls array for the caller
        // to execute. Cernion never invokes a tool itself here — see
        // buildToolCallingChatCompletion.
        if (tools.length > 0) {
          return await buildToolCallingChatCompletion(ctx, messages, tools, requestedModel);
        }

        // The latest user message is the retrieval question. Older turns (including
        // prior assistant output and unrelated earlier topics) are never concatenated
        // into it — see buildConversationContext for how they are bounded instead.
        const latestUserIndex = findLatestUserMessageIndex(messages);
        const question = messages[latestUserIndex].content;
        const { promptHints, priorTurns } = buildConversationContext(messages, latestUserIndex);

        const result = await ctx.call('personal-agent.chat', {
          message: question,
          sessionId:
            typeof metadata.sessionId === 'string' && metadata.sessionId.trim()
              ? metadata.sessionId.trim()
              : undefined,
          // Hard safety boundary, non-negotiable: this facade only ever runs the
          // Personal Agent in consultation mode (no execution, no consequential
          // process action). It is forced here and is never read from request
          // metadata, so a caller cannot switch it to execution mode.
          chatMode: CHAT_MODES.CONSULTATION,
          knownContext: {
            ...(metadata.context && typeof metadata.context === 'object' ? metadata.context : {}),
            // Non-authoritative hints only. Tenant identity and execution
            // authorization always come from ctx.meta, never from here.
            openAiFacade: {
              model: requestedModel,
              roles: [...new Set(messages.map((message) => message.role))],
              promptHints,
              priorTurns,
            },
          },
          toolContext:
            metadata.inputs && typeof metadata.inputs === 'object' ? metadata.inputs : undefined,
        });

        const content = buildAssistantContent(result);
        const promptTokens = estimateTokens(question);
        const completionTokens = estimateTokens(content);

        return {
          id: `chatcmpl_${crypto.randomUUID().replace(/-/g, '')}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: FACADE_MODEL,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content,
              },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
          },
          cernion: {
            facade: 'openai-compatible-chat-completions',
            sourceAction: 'personal-agent.chat',
            safety: 'consultation_mode_forced_non_consequential',
            tenantId: ctx.meta.tenantId || ctx.meta.authUser?.tenantId || null,
            sessionId: result?.sessionId || null,
            result,
          },
        };
      },
    },

    imageGenerations: {
      params: {
        prompt: { type: 'string', trim: true, min: 1, max: MAX_IMAGE_PROMPT_LENGTH },
        model: { type: 'string', optional: true, trim: true, max: 120 },
        n: {
          type: 'number',
          optional: true,
          integer: true,
          convert: true,
          min: 1,
          max: MAX_IMAGE_COUNT,
        },
        size: { type: 'string', optional: true, trim: true, max: 20 },
        response_format: {
          type: 'enum',
          optional: true,
          values: ['b64_json', 'url'],
          default: 'b64_json',
        },
      },
      openapi: {
        operationId: 'createImageGeneration',
        tags: ['OpenAI Compatible'],
        summary: 'Create an OpenAI-compatible image generation via the configured background model',
        description:
          'Inbound OpenAI-compatible facade over the configured Cernion LLM provider (default Gemini). ' +
          'Forwards the prompt to the background image-generation model and returns base64-encoded ' +
          'image data in the standard OpenAI images.generations response shape. Only `response_format: ' +
          '"b64_json"` is supported — no public URL/object storage is provisioned by this facade.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              examples: {
                minimal: {
                  value: {
                    prompt:
                      'Infografik: jaehrlicher Anstieg der PV-Einspeisung 2020-2026, Balkendiagramm',
                  },
                },
              },
              schema: {
                type: 'object',
                required: ['prompt'],
                properties: {
                  prompt: { type: 'string' },
                  model: { type: 'string', default: FACADE_IMAGE_MODEL },
                  n: { type: 'integer', minimum: 1, maximum: MAX_IMAGE_COUNT, default: 1 },
                  size: { type: 'string', example: '1024x1024' },
                  response_format: {
                    type: 'string',
                    enum: ['b64_json', 'url'],
                    default: 'b64_json',
                  },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: 'OpenAI-compatible image generation response',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['created', 'data'],
                  properties: {
                    created: { type: 'integer' },
                    data: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: { b64_json: { type: 'string' } },
                      },
                    },
                    cernion: { type: 'object', additionalProperties: true },
                  },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        if (!ctx.meta?.authUser && !ctx.meta?.apiToken && !ctx.meta?.authSession) {
          throw openAiError('Authentication required.', 401, 'authentication_required');
        }

        if (ctx.params.response_format === 'url') {
          throw openAiError(
            'response_format="url" is not supported by this facade. Use "b64_json".',
            400,
            'response_format_not_supported'
          );
        }

        const n = ctx.params.n || 1;
        const images = [];
        let lastResult = null;

        // Providers here return one image per call (matching Gemini's contract);
        // loop rather than pushing `n` upstream so every adapter behaves the same way.
        for (let i = 0; i < n; i += 1) {
          lastResult = await llmClient.generateImage(ctx.params.prompt, {
            model: ctx.params.model,
            size: ctx.params.size,
            tenantId: ctx.meta.tenantId || ctx.meta.authUser?.tenantId || undefined,
          });
          for (const image of lastResult.images) {
            images.push({ b64_json: image.b64Json });
          }
        }

        return {
          created: Math.floor(Date.now() / 1000),
          data: images,
          cernion: {
            facade: 'openai-compatible-image-generations',
            sourceAction: 'llm-client.generateImage',
            provider: llmClient.capabilities().provider,
            tenantId: ctx.meta.tenantId || ctx.meta.authUser?.tenantId || null,
            revisedPrompt: lastResult?.text || null,
          },
        };
      },
    },

    embeddings: {
      params: {
        input: {
          type: 'multi',
          rules: [
            { type: 'string', min: 1 },
            { type: 'array', min: 1, max: MAX_EMBEDDING_INPUTS, items: { type: 'string', min: 1 } },
          ],
        },
        model: { type: 'string', optional: true, trim: true, max: 120 },
        encoding_format: {
          type: 'enum',
          optional: true,
          values: ['float', 'base64'],
          default: 'float',
        },
      },
      openapi: {
        operationId: 'createEmbedding',
        tags: ['OpenAI Compatible'],
        summary: 'Create OpenAI-compatible text embeddings via the configured background model',
        description:
          'Inbound OpenAI-compatible facade over the configured Cernion LLM provider (default Gemini). ' +
          'Forwards one or more input strings to the background embedding model and returns vectors in ' +
          'the standard OpenAI embeddings response shape. Only `encoding_format: "float"` is supported.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              examples: {
                single: { value: { input: 'Marktkommunikation Evidenzkette' } },
                batch: { value: { input: ['APERAK Frist', 'UTILMD Strukturwechsel'] } },
              },
              schema: {
                type: 'object',
                required: ['input'],
                properties: {
                  input: {
                    oneOf: [
                      { type: 'string' },
                      { type: 'array', items: { type: 'string' }, maxItems: MAX_EMBEDDING_INPUTS },
                    ],
                  },
                  model: { type: 'string', default: FACADE_EMBEDDING_MODEL },
                  encoding_format: { type: 'string', enum: ['float', 'base64'], default: 'float' },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: 'OpenAI-compatible embeddings response',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['object', 'data', 'model'],
                  properties: {
                    object: { type: 'string', enum: ['list'] },
                    data: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          object: { type: 'string', enum: ['embedding'] },
                          index: { type: 'integer' },
                          embedding: { type: 'array', items: { type: 'number' } },
                        },
                      },
                    },
                    model: { type: 'string' },
                    usage: { type: 'object' },
                    cernion: { type: 'object', additionalProperties: true },
                  },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        if (!ctx.meta?.authUser && !ctx.meta?.apiToken && !ctx.meta?.authSession) {
          throw openAiError('Authentication required.', 401, 'authentication_required');
        }

        if (ctx.params.encoding_format === 'base64') {
          throw openAiError(
            'encoding_format="base64" is not supported by this facade. Use "float".',
            400,
            'encoding_format_not_supported'
          );
        }

        const inputs = Array.isArray(ctx.params.input) ? ctx.params.input : [ctx.params.input];
        const vectors = await llmClient.embeddings(inputs, {
          model: ctx.params.model,
          tenantId: ctx.meta.tenantId || ctx.meta.authUser?.tenantId || undefined,
        });

        const promptTokens = inputs.reduce((sum, text) => sum + estimateTokens(text), 0);

        return {
          object: 'list',
          data: vectors.map((embedding, index) => ({
            object: 'embedding',
            index,
            embedding,
          })),
          model: ctx.params.model || FACADE_EMBEDDING_MODEL,
          usage: {
            prompt_tokens: promptTokens,
            total_tokens: promptTokens,
          },
          cernion: {
            facade: 'openai-compatible-embeddings',
            sourceAction: 'llm-client.embeddings',
            provider: llmClient.capabilities().provider,
            tenantId: ctx.meta.tenantId || ctx.meta.authUser?.tenantId || null,
          },
        };
      },
    },
  },
};
