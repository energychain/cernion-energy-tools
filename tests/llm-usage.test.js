'use strict';

// Usage accounting per model call: model version, tokens incl. thinking, outcome; never the prompt.

jest.mock('../src/adapters/gemini', () => ({
  id: 'gemini',
  generateText: jest.fn(),
  generateStructured: jest.fn(),
  embeddings: jest.fn(async () => [[0.1]]),
  capabilities: jest.fn(() => ({ structured: true })),
}));

const gemini = require('../src/adapters/gemini');
const llmUsage = require('../src/llm-usage');
const logger = require('../src/logger');
const metrics = require('../src/metrics');
const llm = require('../src/llm-client');

const PROMPT = 'Fall F-1: Frau Beispiel, Zählernummer 1ESY0000000001';

function records() {
  return logger.emitStructuredLog.mock.calls
    .filter(([, message]) => message === 'LLM usage')
    .map(([, , entry]) => entry.extra.llmUsage);
}

beforeEach(() => {
  jest.spyOn(logger, 'emitStructuredLog').mockImplementation(() => {});
  jest.spyOn(metrics, 'recordLlmUsage');
  gemini.generateText.mockReset();
  gemini.generateStructured.mockReset();
});

afterEach(() => jest.restoreAllMocks());

const answered = (text, usage) => async () => {
  llmUsage.report(usage);
  return text;
};

test('an answered call records model version, input, output and thinking tokens', async () => {
  gemini.generateStructured.mockImplementation(
    answered('{"ok":true}', {
      modelVersion: 'served-version',
      inputTokens: 1200,
      outputTokens: 80,
      thinkingTokens: 3300,
      finishReason: 'STOP',
    })
  );

  await expect(
    llm.generateStructured({ type: 'object' }, PROMPT, {
      model: 'requested-model',
      phase: 'case_reflection',
      tenantId: 't',
    })
  ).resolves.toEqual({ ok: true });

  const [record] = records();
  expect(record).toMatchObject({
    operation: 'generate_structured',
    phase: 'case_reflection',
    requestedModel: 'requested-model',
    modelVersion: 'served-version',
    inputTokens: 1200,
    outputTokens: 80,
    thinkingTokens: 3300,
    usage: 'reported',
    attempts: 1,
    status: 'ok',
    structuredFallback: false,
  });
  expect(typeof record.latencyMs).toBe('number');
  // No prompt, no answer, no case content in the record.
  expect(JSON.stringify(record)).not.toMatch(/Beispiel|1ESY|F-1|ok":true/);
  expect(metrics.recordLlmUsage).toHaveBeenCalledWith(record);
});

test('a timed-out call has unknown usage, never 0; a late answer is not counted', async () => {
  let lateReport;
  gemini.generateStructured.mockImplementation(
    () =>
      new Promise((resolve) => {
        lateReport = () => {
          llmUsage.report({ inputTokens: 10, outputTokens: 1, thinkingTokens: 999 });
          resolve('{}');
        };
      })
  );

  await expect(
    llm.generateStructured({ type: 'object' }, PROMPT, {
      timeoutMs: 20,
      structuredFallback: false,
      phase: 'answer',
    })
  ).rejects.toThrow(/timeout/);
  lateReport();
  await new Promise((resolve) => setImmediate(resolve));

  const all = records();
  expect(all).toHaveLength(1);
  expect(all[0]).toMatchObject({
    status: 'timeout',
    usage: 'unknown',
    inputTokens: null,
    outputTokens: null,
    thinkingTokens: null,
  });
});

test('an empty answer (thinking used up the output limit) and the structured fallback are both recorded', async () => {
  gemini.generateStructured.mockImplementation(
    answered('', {
      inputTokens: 900,
      outputTokens: null,
      thinkingTokens: 32768,
      finishReason: 'MAX_TOKENS',
    })
  );
  gemini.generateText.mockImplementation(
    answered('{"a":1}', { inputTokens: 950, outputTokens: 12, thinkingTokens: 400 })
  );

  await expect(
    llm.generateStructured({ type: 'object' }, PROMPT, { phase: 'case_reflection' })
  ).resolves.toEqual({ a: 1 });

  const [first, fallback] = records();
  expect(first).toMatchObject({
    operation: 'generate_structured',
    status: 'empty',
    usage: 'reported',
    thinkingTokens: 32768,
    finishReason: 'MAX_TOKENS',
  });
  expect(fallback).toMatchObject({
    operation: 'generate_structured_fallback',
    structuredFallback: true,
    status: 'ok',
    thinkingTokens: 400,
  });
});

test('without the structured fallback an empty answer stays one recorded call', async () => {
  gemini.generateStructured.mockImplementation(
    answered('', { inputTokens: 5, thinkingTokens: 50 })
  );

  await expect(
    llm.generateStructured({ type: 'object' }, PROMPT, { structuredFallback: false })
  ).rejects.toThrow(/empty/);
  expect(records().map((record) => record.status)).toEqual(['empty']);
  expect(gemini.generateText).not.toHaveBeenCalled();
});

test('usage states: partial when an attempt has no answer, not_sent without an attempt', () => {
  const partial = llmUsage.track();
  partial.scope.attempts = 2;
  partial.scope.reports.push({ inputTokens: 3, outputTokens: 1, thinkingTokens: null });
  expect(llmUsage.recordOf({ scope: partial.scope, status: 'ok' })).toMatchObject({
    usage: 'partial',
    inputTokens: 3,
    thinkingTokens: null,
    attempts: 2,
  });

  const none = llmUsage.track();
  expect(llmUsage.recordOf({ scope: none.scope, status: 'quota' })).toMatchObject({
    usage: 'not_sent',
    inputTokens: null,
    attempts: 0,
  });
});

test('provider usage is normalised to input, visible output and thinking', () => {
  expect(
    llmUsage.fromOpenAi({
      model: 'm-2026',
      usage: {
        prompt_tokens: 10,
        completion_tokens: 30,
        completion_tokens_details: { reasoning_tokens: 20 },
      },
    })
  ).toMatchObject({
    modelVersion: 'm-2026',
    inputTokens: 10,
    outputTokens: 10,
    thinkingTokens: 20,
  });
  expect(
    llmUsage.fromGemini({
      modelVersion: 'v',
      usageMetadata: { promptTokenCount: 41, candidatesTokenCount: 2, thoughtsTokenCount: 79 },
      candidates: [{ finishReason: 'STOP' }],
    })
  ).toEqual({
    modelVersion: 'v',
    inputTokens: 41,
    outputTokens: 2,
    thinkingTokens: 79,
    finishReason: 'STOP',
  });
  expect(llmUsage.fromOllama({ model: 'o', prompt_eval_count: 7, eval_count: 3 })).toMatchObject({
    inputTokens: 7,
    outputTokens: 3,
    thinkingTokens: null,
  });
  expect(llmUsage.failureStatus(Object.assign(new Error('x'), { status: 429 }))).toBe('quota');
  expect(llmUsage.failureStatus(new Error('LLM time budget exceeded'))).toBe('timeout');
  expect(
    llmUsage.failureStatus(new SyntaxError('LLM returned non-JSON structured response.'))
  ).toBe('invalid');
});
