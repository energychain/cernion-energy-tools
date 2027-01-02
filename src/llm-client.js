'use strict';

/**
 * Centralized LLM Client (v0.23)
 *
 * Single entry-point for all Google Gemini calls in the Cernion backend.
 * Provides:
 *   - generateText(prompt)                 — free-form text generation
 *   - generateStructured(schema, prompt)   — structured JSON output (responseSchema)
 *
 * Guarantees:
 *   - PII scrubbing via prompt-scrubber before every call when LLM_PROMPT_SCRUBBING is enabled
 *   - HTTP 503 MoleculerError when GEMINI_API_KEY is not configured, so services
 *     can return a clean error to the frontend instead of crashing
 *   - Single point for future model-swap (Claude, Mistral) or rate-limit retry logic
 *
 * @module llm-client
 */

const { SchemaType } = require('@google/generative-ai');
const { MoleculerError } = require('moleculer').Errors;
const metrics = require('./metrics');
const { scrubPromptText, scrubPrompt } = require('./prompt-scrubber');
const { withPhase } = require('./llm-phases');
const tracing = require('./tracing');
const { getObservabilityContext } = require('./observability-context');
const rateQuotaStore = require('./rate-quota-store');
const llmUsage = require('./llm-usage');
const geminiAdapter = require('./adapters/gemini');
const openAiCompatAdapter = require('./adapters/openai-compat');
const ollamaAdapter = require('./adapters/ollama');

// ─── Internal helpers ─────────────────────────────────────────────────────────

/**
 * Return configured provider id.
 * @returns {string}
 */
function getProviderId() {
  return (process.env.LLM_PROVIDER || 'gemini').trim().toLowerCase();
}

function getStructuredMode() {
  const mode = (process.env.LLM_STRUCTURED_MODE || 'schema').trim().toLowerCase();
  return ['schema', 'json', 'tool'].includes(mode) ? mode : 'schema';
}

function getTimeoutMs(options = {}) {
  const timeout = Number(options.timeoutMs ?? process.env.LLM_TIMEOUT_MS ?? 90000);
  return Number.isFinite(timeout) && timeout > 0 ? timeout : 90000;
}

function getMaxRetries(options = {}) {
  const retries = Number(options.maxRetries ?? process.env.LLM_MAX_RETRIES ?? 1);
  if (!Number.isFinite(retries) || retries < 1) return 1;
  return Math.floor(retries);
}

async function withTimeout(promise, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`LLM timeout after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function transientStatus(error) {
  const status = Number(error.status || error.response?.status || error.code);
  if (status === 429 || (status >= 500 && status <= 599)) return status;
  return /timeout|budget/iu.test(String(error.message)) ? 504 : null;
}

function retryDelayMs(error) {
  const delay =
    error.retryAfter ??
    error.data?.retryAfter ??
    error.response?.headers?.['retry-after'] ??
    error.errorDetails?.find((entry) => entry.retryDelay)?.retryDelay;
  if (delay == null) return null;
  if (typeof delay === 'object')
    return Number(delay.seconds || 0) * 1000 + Number(delay.nanos || 0) / 1e6;
  const seconds = Number(String(delay).replace(/s$/u, ''));
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(delay);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

function fallbackAvailable(state, options) {
  return (
    options.transientRecovery === true &&
    options.fallbackModel &&
    !state.usedFallback &&
    options.fallbackModel !== options.model
  );
}

function attemptBudget(state, options) {
  const remaining =
    options.transientRecovery === true ? state.deadline - performance.now() : getTimeoutMs(options);
  if (remaining <= 0) throw state.lastError || new Error('LLM time budget exceeded');
  return fallbackAvailable(state, options) ? remaining / 2 : remaining;
}

async function advanceRecovery(error, state, options) {
  const status = transientStatus(error);
  if (!status) throw error;
  const delay = status === 429 ? retryDelayMs(error) : null;
  const budget = state.deadline - performance.now();
  if (status === 429 && !state.retriedQuota && delay != null && delay < budget - 1) {
    state.retriedQuota = true;
    await new Promise((resolve) => setTimeout(resolve, delay));
    return;
  }
  if (!fallbackAvailable(state, options) || budget <= 1) throw error;
  state.usedFallback = true;
  state.callOptions = { ...options, model: options.fallbackModel };
  options.onRecovery?.({ reason: status === 429 ? 'provider_quota' : 'provider_unavailable' });
}

async function withRetries(task, options = {}) {
  const recovery = options.transientRecovery === true;
  const retries = recovery ? 3 : getMaxRetries(options);
  const state = { deadline: performance.now() + getTimeoutMs(options), callOptions: options };
  for (let attempt = 1; attempt <= retries; attempt++) {
    const timeoutMs = attemptBudget(state, options);
    llmUsage.attempt();
    try {
      return await withTimeout(task({ ...state.callOptions, timeoutMs }), timeoutMs);
    } catch (error) {
      state.lastError = error;
      if (recovery) await advanceRecovery(error, state, options);
      else if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(250 * attempt, 1000)));
      }
    }
  }
  throw state.lastError;
}

function getAdapter() {
  const providers = {
    gemini: geminiAdapter,
    openai: openAiCompatAdapter,
    'openai-compat': openAiCompatAdapter,
    azure: openAiCompatAdapter,
    ollama: ollamaAdapter,
  };

  const providerId = getProviderId();
  const adapter = providers[providerId];
  if (!adapter) {
    throw new MoleculerError(
      `Unbekannter LLM Provider: ${providerId}`,
      503,
      'LLM_PROVIDER_NOT_SUPPORTED'
    );
  }
  return adapter;
}

/**
 * Adapter for image reading. LLM_VISION_PROVIDER routes vision calls to another provider than
 * LLM_PROVIDER (e.g. screenshots to a self-hosted or EU OpenAI-compatible vision model while
 * text stays with Gemini). Unset → the text provider reads images too.
 * @returns {object}
 */
function getVisionAdapter() {
  const providerId = String(process.env.LLM_VISION_PROVIDER || '')
    .trim()
    .toLowerCase();
  if (!providerId) return getAdapter();
  const providers = {
    gemini: geminiAdapter,
    openai: openAiCompatAdapter,
    'openai-compat': openAiCompatAdapter,
    ollama: ollamaAdapter,
  };
  const adapter = providers[providerId];
  if (!adapter) {
    throw new MoleculerError(
      `Unbekannter Vision-Provider: ${providerId}`,
      503,
      'LLM_PROVIDER_NOT_SUPPORTED'
    );
  }
  return adapter;
}

function visionAvailable() {
  try {
    const adapter = getVisionAdapter();
    const caps = typeof adapter.capabilities === 'function' ? adapter.capabilities() : {};
    return !!caps.vision && typeof adapter.describeImage === 'function';
  } catch {
    return false;
  }
}

// The usage status of a structured answer: empty (e.g. thinking used up the output limit) or
// invalid JSON, as parseJsonResponse would judge it.
function structuredStatus(raw) {
  try {
    parseJsonResponse(raw);
    return 'ok';
  } catch (error) {
    return llmUsage.failureStatus(error);
  }
}

/**
 * Parse JSON from text with permissive extraction.
 * @param {string|object} raw
 * @returns {object}
 */
function parseJsonResponse(raw) {
  if (raw && typeof raw === 'object') return raw;
  const text = String(raw || '').trim();
  if (!text) {
    throw new SyntaxError('LLM returned empty response for structured output.');
  }

  const fencedMatch = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fencedMatch ? fencedMatch[1] : text;

  try {
    return JSON.parse(candidate);
  } catch {
    const objectMatch = text.match(/\{[\s\S]*\}/);
    if (!objectMatch) {
      throw new SyntaxError('LLM returned non-JSON structured response.');
    }
    return JSON.parse(objectMatch[0]);
  }
}

function buildStructuredFallbackPrompt(schema, prompt) {
  return [
    'Return ONLY valid JSON that satisfies the target schema. No markdown fences, no prose.',
    `Target schema:\n${JSON.stringify(schema || {}, null, 2)}`,
    `Task:\n${prompt}`,
  ].join('\n\n');
}

function resolveQuotaTenantId(options = {}) {
  if (options?.tenantId) return String(options.tenantId).trim();
  if (options?.ctx?.meta?.tenantId) return String(options.ctx.meta.tenantId).trim();
  return getObservabilityContext().tenantId || null;
}

function resolveQuotaBroker(options = {}) {
  if (options?.broker && typeof options.broker.emit === 'function') return options.broker;
  const broker = getObservabilityContext().broker;
  return broker && typeof broker.emit === 'function' ? broker : null;
}

async function emitQuotaEvents(events, options = {}, extra = {}) {
  const broker = resolveQuotaBroker(options);
  const tenantId = resolveQuotaTenantId(options);
  if (!Array.isArray(events) || events.length === 0) return 0;
  for (const event of events) {
    if (event.type === 'quota.threshold.reached' && event.resource === 'llm_tokens_per_day')
      (options.logger || broker?.logger || console).warn('Tenant daily LLM quota warning', {
        tenantHash: metrics.tenantHashLabel(tenantId),
        used: event.used,
        limit: event.limit,
        threshold: event.threshold,
        audience: 'tenant_admin',
      });
  }
  if (!broker) return 0;

  for (const event of events) {
    await broker.emit(event.type, {
      eventId: event.id,
      tenantId,
      resource: event.resource,
      window: event.window,
      limit: event.limit,
      used: event.used,
      threshold: event.threshold,
      ...extra,
    });
  }

  return events.length;
}

async function enforceLlmQuota(options = {}, usageInput) {
  const tenantId = resolveQuotaTenantId(options);
  if (!tenantId) return;

  const quota = rateQuotaStore.checkLlmQuota({
    tenantId,
    requiredTokens: rateQuotaStore.estimateTextTokens(usageInput),
  });
  await emitQuotaEvents(quota.newEvents || [], options, { source: 'llm-precheck' });
  if (!quota.allowed) {
    throw new MoleculerError('LLM quota exceeded for tenant.', 429, 'LLM_QUOTA_EXCEEDED', {
      tenantId,
      resource: quota.resource,
      limit: quota.limit,
      used: quota.used,
      remaining: quota.remaining,
      resetAt: quota.resetAt,
      retryAfter: quota.retryAfter,
      responseHeaders: quota.responseHeaders,
      _rateQuotaEventsEmitted: true,
    });
  }
}

async function recordLlmUsageSafely({
  options,
  provider,
  model,
  operation,
  prompt,
  completion,
  usage,
  trainingExclusion,
}) {
  const tenantId = resolveQuotaTenantId(options);
  if (!tenantId) return;

  try {
    const snapshot = rateQuotaStore.recordLlmUsage({
      tenantId,
      provider,
      model,
      operation,
      prompt,
      completion,
      usage,
      trainingExclusion,
    });
    await emitQuotaEvents(snapshot.newEvents || [], options, { source: 'llm-postcall', operation });
  } catch (error) {
    if (process.env.NODE_ENV !== 'test') {
      console.warn(`[rate-quota] failed to record LLM usage: ${error.message}`);
    }
  }
}

// One usage record per observed call (src/llm-usage.js): no prompt, answer or case content.
function emitUsage(record, options) {
  try {
    metrics.recordLlmUsage(record);
    require('./logger').emitStructuredLog('info', 'LLM usage', {
      tenantId: resolveQuotaTenantId(options) || undefined,
      extra: { llmUsage: record },
    });
  } catch (error) {
    if (process.env.NODE_ENV !== 'test') {
      console.warn(`[llm-usage] failed to record a model call: ${error.message}`);
    }
  }
}

// classify(result) names the outcome of an answered call that its caller still rejects (an empty
// or non-JSON structured answer); without it an answered call counts as ok.
async function observeLlmCall(adapter, operation, options, usageInput, task, { classify } = {}) {
  const startedAt = Date.now();
  const provider = adapter?.id || getProviderId();
  const model = options?.model || process.env.LLM_MODEL || 'default';
  const jobId = options?.jobId || null;
  const accounting = llmUsage.track();
  const usageRecord = (status) =>
    emitUsage(
      llmUsage.recordOf({
        scope: accounting.scope,
        provider,
        operation,
        options: { ...options, model },
        latencyMs: Date.now() - startedAt,
        status,
      }),
      options
    );

  return tracing.withSpan(
    `llm.${operation}`,
    {
      kind: tracing.SpanKind.CLIENT,
      parentCarrier: getObservabilityContext().traceCarrier || null,
      attributes: {
        'cernion.provider': provider,
        'cernion.model': model,
        'cernion.operation': operation,
      },
    },
    async (span) => {
      try {
        // Log LLM call start if jobId provided
        if (jobId) {
          const jobStore = require('./job-store');
          const timeUntil = jobStore.getTimeUntilDeadline(jobId);
          jobStore.appendLog(
            jobId,
            `llm_${operation}_start`,
            0,
            `Calling LLM (${provider}/${model})...`,
            {
              provider,
              model,
              operation,
              deadlineExceeded: jobStore.isDeadlineExceeded(jobId),
              timeUntilDeadlineMs: timeUntil,
            }
          );
        }

        // RFP SEC-006: no call that allows training on the data; the exclusion mode is recorded.
        const exclusion = require('./llm-training-guard').assertNoTraining(provider, {
          ...options,
          broker: resolveQuotaBroker(options),
        });
        span?.setAttribute?.('cernion.training_exclusion', exclusion.mode);
        // RFP AI-006: in strict mode no call with a model configuration lacking a gate approval.
        // A regression run of the configuration itself is the way to its approval (AI-006).
        require('./model-activation').assertActivated(process.env, {
          regression: options.modelRegression === true,
        });
        await enforceLlmQuota(options, usageInput);
        const result = await accounting.run(task);
        usageRecord(classify ? classify(result) : 'ok');
        const elapsedMs = Date.now() - startedAt;
        // RFP AI-001: the call is a step of the processing record of the running turn, if any.
        require('./processing-record').recordLlmCall({ phase: options?.phase, operation, model });

        // Log LLM call success if jobId provided
        if (jobId) {
          const jobStore = require('./job-store');
          jobStore.appendLog(
            jobId,
            `llm_${operation}_complete`,
            0,
            `LLM responded in ${elapsedMs}ms`,
            {
              provider,
              model,
              operation,
              elapsedMs,
            }
          );
        }

        tracing.setOk(span);
        metrics.recordLlmRequest({
          provider,
          model,
          operation,
          status: 'success',
          durationMs: elapsedMs,
        });
        await recordLlmUsageSafely({
          options,
          provider,
          model,
          operation,
          prompt: usageInput,
          completion: result,
          usage: options?.usage,
          trainingExclusion: exclusion.mode,
        });
        return result;
      } catch (error) {
        const elapsedMs = Date.now() - startedAt;
        if (!accounting.scope.closed) usageRecord(llmUsage.failureStatus(error));

        // Log LLM call error if jobId provided
        if (jobId) {
          const jobStore = require('./job-store');
          jobStore.appendLog(
            jobId,
            `llm_${operation}_error`,
            0,
            `LLM error after ${elapsedMs}ms: ${error.message}`,
            {
              provider,
              model,
              operation,
              elapsedMs,
              error: error.message,
            }
          );
        }

        tracing.setError(span, error);
        metrics.recordLlmRequest({
          provider,
          model,
          operation,
          status: 'error',
          durationMs: elapsedMs,
        });
        throw error;
      }
    }
  );
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Generate free-form text from a prompt.
 * PII is scrubbed from the prompt before the call when LLM_PROMPT_SCRUBBING is enabled.
 *
 * @param {string} prompt  The user prompt (may contain PII).
 * @param {object} [options] Optional provider call options (timeout/retries/model hints).
 * @returns {Promise<string>}  Raw response text from the model.
 * @throws {MoleculerError}  503 LLM_NOT_CONFIGURED if GEMINI_API_KEY is not set.
 */
async function generateText(prompt, options = {}) {
  options = withPhase(options);
  const adapter = getAdapter();
  const scrubbedPrompt = scrubPrompt(prompt);
  return await observeLlmCall(adapter, 'generate_text', options, scrubbedPrompt, () =>
    withRetries((attemptOptions) => adapter.generateText(scrubbedPrompt, attemptOptions), options)
  );
}

/**
 * Generate a structured JSON response from a prompt using Gemini responseSchema.
 * PII is scrubbed from the prompt before the call when LLM_PROMPT_SCRUBBING is enabled.
 *
 * @param {object} responseSchema  Gemini SchemaType-compatible schema object.
 * @param {string} prompt          The prompt (may contain PII).
 * @param {object} [options]       Optional provider call options.
 * @returns {Promise<object>}  Parsed JSON object conforming to responseSchema.
 * @throws {MoleculerError}  503 LLM_NOT_CONFIGURED if GEMINI_API_KEY is not set.
 * @throws {SyntaxError}     If the model returns non-parseable JSON (unexpected).
 */
async function generateStructured(responseSchema, prompt, options = {}) {
  options = withPhase(options);
  const adapter = getAdapter();
  const mode = (options.structuredMode || getStructuredMode()).toLowerCase();
  const scrubbedPrompt = scrubPrompt(prompt);

  try {
    const raw = await observeLlmCall(
      adapter,
      'generate_structured',
      options,
      scrubbedPrompt,
      () =>
        withRetries(
          (attemptOptions) =>
            adapter.generateStructured(responseSchema, scrubbedPrompt, {
              ...attemptOptions,
              structuredMode: mode,
            }),
          options
        ),
      { classify: structuredStatus }
    );
    return parseJsonResponse(raw);
  } catch (_error) {
    if (
      options.structuredFallback === false ||
      _error.type === 'LLM_QUOTA_EXCEEDED' ||
      Number(_error.status || _error.response?.status || _error.code) === 429
    )
      throw _error;
    process.stderr.write(
      `[llm-client] silent-catch-fallback (line 387): ${_error && _error.message}\n`
    );
    const fallbackPrompt = buildStructuredFallbackPrompt(responseSchema, scrubbedPrompt);
    const fallbackRaw = await observeLlmCall(
      adapter,
      'generate_structured_fallback',
      options,
      fallbackPrompt,
      () => withRetries(() => adapter.generateText(fallbackPrompt, options), options),
      { classify: structuredStatus }
    );
    return parseJsonResponse(fallbackRaw);
  }
}

/**
 * Generate embeddings for a list of text snippets.
 * PII is scrubbed before embedding calls.
 *
 * @param {string[]} texts
 * @param {object} [options]
 * @returns {Promise<number[][]>} Embedding vectors in input order.
 */
async function embeddings(texts, options = {}) {
  const adapter = getAdapter();
  const caps = typeof adapter.capabilities === 'function' ? adapter.capabilities() : {};
  if (!caps.embeddings || typeof adapter.embeddings !== 'function') {
    throw new MoleculerError(
      'Der konfigurierte LLM Provider unterstützt keine Embeddings.',
      503,
      'LLM_CAPABILITY_MISSING'
    );
  }

  const scrubbed = (Array.isArray(texts) ? texts : []).map((text) =>
    scrubPromptText(String(text || ''))
  );
  return await observeLlmCall(adapter, 'embeddings', options, scrubbed, () =>
    withRetries(() => adapter.embeddings(scrubbed, options), options)
  );
}

const VISION_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_VISION_BYTES = Number(process.env.LLM_VISION_MAX_BYTES || 10 * 1024 * 1024);

/**
 * Read an image (e.g. a screenshot) together with a text instruction.
 * The instruction is PII-scrubbed like every prompt. The image itself cannot be scrubbed and
 * reaches the provider unchanged (operator decision for screenshots, 2026-11-06). With
 * LLM_VISION_PROVIDER set, images go to that provider instead of LLM_PROVIDER.
 *
 * @param {{data: Buffer|string, mimeType: string}} image  Raw bytes or base64.
 * @param {string} prompt  The instruction (may contain PII).
 * @param {object} [options] Optional provider call options.
 * @returns {Promise<string>}  The model's text.
 * @throws {MoleculerError} 503 LLM_CAPABILITY_MISSING if the provider cannot read images.
 */
async function describeImage(image, prompt, options = {}) {
  options = withPhase(options);
  const adapter = getVisionAdapter();
  if (!options.model && adapter.getVisionModelName?.()) {
    options = { ...options, model: adapter.getVisionModelName() };
  }
  const caps = typeof adapter.capabilities === 'function' ? adapter.capabilities() : {};
  if (!caps.vision || typeof adapter.describeImage !== 'function') {
    throw new MoleculerError(
      `LLM provider "${adapter.id || getProviderId()}" cannot read images.`,
      503,
      'LLM_CAPABILITY_MISSING'
    );
  }
  const mimeType = String(image?.mimeType || '').toLowerCase();
  if (!VISION_MIME_TYPES.has(mimeType))
    throw new MoleculerError('Unsupported image type for vision.', 400, 'INVALID_IMAGE_TYPE');
  const bytes = Buffer.isBuffer(image?.data)
    ? image.data
    : Buffer.from(String(image?.data || ''), 'base64');
  if (!bytes.length || bytes.length > MAX_VISION_BYTES)
    throw new MoleculerError('Image is empty or too large for vision.', 413, 'IMAGE_TOO_LARGE');
  const input = { base64: bytes.toString('base64'), mimeType };
  const scrubbedPrompt = scrubPrompt(prompt);
  return await observeLlmCall(adapter, 'describe_image', options, scrubbedPrompt, () =>
    withRetries(
      (attemptOptions) => adapter.describeImage(input, scrubbedPrompt, attemptOptions),
      options
    )
  );
}

/**
 * Generate an image from a text prompt.
 * PII is scrubbed from the prompt before the call when LLM_PROMPT_SCRUBBING is enabled.
 *
 * @param {string} prompt  The image prompt (may contain PII).
 * @param {object} [options] Optional provider call options (model/size/n hints).
 * @returns {Promise<{images: {b64Json: string, mimeType: string}[], text: (string|null)}>}
 * @throws {MoleculerError} 503 LLM_CAPABILITY_MISSING if the provider does not support image generation.
 * @throws {MoleculerError} 503 LLM_NOT_CONFIGURED if the provider's API key is not set.
 */
async function generateImage(prompt, options = {}) {
  const adapter = getAdapter();
  const caps = typeof adapter.capabilities === 'function' ? adapter.capabilities() : {};
  if (!caps.imageGeneration || typeof adapter.generateImage !== 'function') {
    throw new MoleculerError(
      'Der konfigurierte LLM Provider unterstützt keine Bildgenerierung.',
      503,
      'LLM_CAPABILITY_MISSING'
    );
  }

  const scrubbedPrompt = scrubPrompt(prompt);
  return await observeLlmCall(adapter, 'generate_image', options, scrubbedPrompt, () =>
    withRetries(() => adapter.generateImage(scrubbedPrompt, options), options)
  );
}

/**
 * Chat completion with OpenAI-shaped tool/function-calling support.
 * PII is scrubbed from every string message content before the call when
 * LLM_PROMPT_SCRUBBING is enabled. Callers that never pass `options.tools` still work
 * (the adapter falls back to a plain text reply), but the capability gate
 * below applies regardless — providers without any chat/tool support (per
 * their `capabilities().toolCalling` flag) are rejected up front.
 *
 * @param {Array<{role: string, content?: string, tool_calls?: object[], tool_call_id?: string, name?: string}>} messages
 * @param {object} [options] Optional provider call options (model/tools/toolChoice hints).
 * @returns {Promise<{content: (string|null), toolCalls: ({name: string, args: object}[]|null), finishReason: string}>}
 * @throws {MoleculerError} 503 LLM_CAPABILITY_MISSING if the provider does not support chat/tool calling.
 * @throws {MoleculerError} 503 LLM_NOT_CONFIGURED if the provider's API key is not set.
 */
async function generateChat(messages, options = {}) {
  options = withPhase(options);
  const adapter = getAdapter();
  const caps = typeof adapter.capabilities === 'function' ? adapter.capabilities() : {};
  if (!caps.toolCalling || typeof adapter.generateChat !== 'function') {
    throw new MoleculerError(
      'Der konfigurierte LLM Provider unterstützt kein Tool-/Function-Calling.',
      503,
      'LLM_CAPABILITY_MISSING'
    );
  }

  const scrubbedMessages = (Array.isArray(messages) ? messages : []).map((message) => ({
    ...message,
    content: typeof message?.content === 'string' ? scrubPrompt(message.content) : message?.content,
  }));
  const usageInput = scrubbedMessages.map((message) => message.content || '').join('\n');

  return await observeLlmCall(adapter, 'generate_chat', options, usageInput, () =>
    withRetries(() => adapter.generateChat(scrubbedMessages, options), options)
  );
}

/**
 * Return provider capability matrix.
 *
 * @returns {{provider: string, structured: boolean, embeddings: boolean, vision: boolean, imageGeneration: boolean, toolCalling: boolean, contextWindow: (number|null)}}
 */
function capabilities() {
  const adapter = getAdapter();
  const caps = typeof adapter.capabilities === 'function' ? adapter.capabilities() : {};
  return {
    provider: adapter.id || getProviderId(),
    structured: !!caps.structured,
    embeddings: !!caps.embeddings,
    vision: visionAvailable(),
    imageGeneration: !!caps.imageGeneration,
    toolCalling: !!caps.toolCalling,
    contextWindow: caps.contextWindow ?? null,
  };
}

/** Effective embedding identity, resolved by the configured adapter. */
function embeddingConfiguration() {
  const adapter = getAdapter();
  return { provider: adapter.id, model: adapter.getEmbeddingModelName() };
}

module.exports = {
  describeImage,
  retryDelayMs,
  SchemaType,
  embeddingConfiguration,
  generateText,
  generateStructured,
  embeddings,
  generateChat,
  generateImage,
  capabilities,
};
