'use strict';

// Usage accounting per model call: the requested model, the model version the provider actually
// served, input, output and thinking tokens, latency, the functional area (phase and operation),
// the attempts and the outcome. Thinking tokens are billed as output, and a provider may serve
// an alias under another version, so neither shows in the requested model name alone.
//
// A record never holds a prompt, an answer or case content. A call without a provider answer
// (timeout, abort, transport error) has no usage: it is marked unknown, never counted as 0.
//
// The adapters report what a provider response says about the call (report()); llm-client opens
// one accounting scope per observed call (track()) and turns it into a record (recordOf()).

const { AsyncLocalStorage } = require('node:async_hooks');

const storage = new AsyncLocalStorage();

const TOKEN_FIELDS = Object.freeze(['inputTokens', 'outputTokens', 'thinkingTokens']);

function count(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

// Gemini: usageMetadata counts the visible output (candidates) apart from the thoughts.
function fromGemini(response) {
  const usage = response?.usageMetadata || {};
  return {
    modelVersion: response?.modelVersion || null,
    inputTokens: count(usage.promptTokenCount),
    outputTokens: count(usage.candidatesTokenCount),
    thinkingTokens: count(usage.thoughtsTokenCount),
    finishReason: response?.candidates?.[0]?.finishReason || null,
  };
}

// OpenAI-compatible: completion_tokens includes the reasoning tokens; the visible output is the
// rest, so that the fields mean the same for every provider.
function fromOpenAi(data) {
  const usage = data?.usage || {};
  const completion = count(usage.completion_tokens);
  const reasoning = count(usage.completion_tokens_details?.reasoning_tokens);
  return {
    modelVersion: data?.model || null,
    inputTokens: count(usage.prompt_tokens),
    outputTokens:
      completion != null && reasoning != null ? Math.max(0, completion - reasoning) : completion,
    thinkingTokens: reasoning,
    finishReason: data?.choices?.[0]?.finish_reason || null,
  };
}

function fromOllama(data) {
  return {
    modelVersion: data?.model || null,
    inputTokens: count(data?.prompt_eval_count),
    outputTokens: count(data?.eval_count),
    thinkingTokens: null,
    finishReason: data?.done_reason || null,
  };
}

/** Called by an adapter for every provider answer inside an observed call. */
function report(entry = {}) {
  const scope = storage.getStore();
  if (scope && !scope.closed) scope.reports.push(entry);
}

/** Called once per attempt (llm-client withRetries), answered or not. */
function attempt() {
  const scope = storage.getStore();
  if (scope && !scope.closed) scope.attempts += 1;
}

/** One accounting scope for an observed call; run() executes the task inside it. */
function track() {
  const scope = { reports: [], attempts: 0, closed: false };
  return { scope, run: (task) => storage.run(scope, task) };
}

// The outcome of a failed call, from the error alone (no message text leaves this function).
function failureStatus(error) {
  const code = Number(error?.status || error?.response?.status || error?.code);
  if (error?.type === 'LLM_QUOTA_EXCEEDED' || code === 429) return 'quota';
  if (/timeout|time budget|timed out|aborted/iu.test(String(error?.message || '')))
    return 'timeout';
  if (error instanceof SyntaxError) {
    return /empty/iu.test(String(error.message)) ? 'empty' : 'invalid';
  }
  return 'error';
}

// reported: every attempt has a provider answer with usage; partial: some attempts do not (the
// token sums are a lower bound); unknown: none does; not_sent: no attempt reached the provider.
function usageState(scope) {
  const answered = scope.reports.length;
  const attempts = Math.max(scope.attempts, answered);
  if (attempts === 0) return 'not_sent';
  if (answered === 0) return 'unknown';
  const withUsage = scope.reports.filter((entry) =>
    TOKEN_FIELDS.some((field) => entry[field] != null)
  ).length;
  if (withUsage === 0) return 'unknown';
  // A thinking retry answers twice within one attempt; only missing answers make it partial.
  return scope.reports.length - withUsage > 0 || answered < attempts ? 'partial' : 'reported';
}

function sum(reports, field) {
  const values = reports.map((entry) => entry[field]).filter((value) => value != null);
  return values.length ? values.reduce((total, value) => total + value, 0) : null;
}

/**
 * The record of one observed call. Closes the scope: a provider answer that arrives after a
 * timeout is not counted into a record that was already written.
 */
function recordOf({ scope, provider, operation, options = {}, latencyMs, status }) {
  scope.closed = true;
  const usage = usageState(scope);
  const known = usage === 'reported' || usage === 'partial';
  const last = scope.reports[scope.reports.length - 1] || {};
  const tokens = Object.fromEntries(
    TOKEN_FIELDS.map((field) => [field, known ? sum(scope.reports, field) : null])
  );
  return {
    provider: provider || null,
    operation: operation || null,
    phase: options.phase || null,
    requestedModel: options.model || null,
    modelVersion: last.modelVersion || null,
    ...tokens,
    usage,
    latencyMs: Math.max(0, Math.round(Number(latencyMs) || 0)),
    attempts: Math.max(scope.attempts, scope.reports.length ? 1 : 0),
    providerCalls: scope.reports.length,
    thinkingRetry: scope.reports.some((entry) => entry.thinkingRetry === true),
    structuredFallback: operation === 'generate_structured_fallback',
    thinking: options.thinking == null ? null : String(options.thinking),
    status,
    finishReason: last.finishReason || null,
  };
}

module.exports = {
  TOKEN_FIELDS,
  attempt,
  failureStatus,
  fromGemini,
  fromOllama,
  fromOpenAi,
  recordOf,
  report,
  track,
};
