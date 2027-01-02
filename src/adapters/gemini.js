'use strict';

const { GoogleGenerativeAI } = require('@google/generative-ai');
const { MoleculerError } = require('moleculer').Errors;
const llmUsage = require('../llm-usage');

const DEFAULT_MODEL = 'gemini-2.0-flash';
const SKIP_THOUGHT_SIGNATURE = 'skip_thought_signature_validator';
const DEFAULT_EMBEDDING_MODEL = 'gemini-embedding-001';
const DEFAULT_IMAGE_MODEL = 'gemini-2.5-flash-image';

function requireGeminiApiKey() {
  const key = process.env.LLM_API_KEY || process.env.GEMINI_API_KEY;
  if (!key) {
    throw new MoleculerError(
      'Cernion KI-Funktionen erfordern einen konfigurierten API-Key (LLM_API_KEY oder GEMINI_API_KEY).',
      503,
      'LLM_NOT_CONFIGURED'
    );
  }
  return key;
}

function getModelName() {
  return process.env.LLM_MODEL || process.env.GEMINI_MODEL || DEFAULT_MODEL;
}

function getEmbeddingModelName() {
  return (
    process.env.LLM_EMBEDDING_MODEL || process.env.GEMINI_EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL
  );
}

function getImageModelName() {
  return process.env.LLM_IMAGE_MODEL || process.env.GEMINI_IMAGE_MODEL || DEFAULT_IMAGE_MODEL;
}

function getClient() {
  const apiKey = requireGeminiApiKey();
  return new GoogleGenerativeAI(apiKey);
}

// Gemini's response_schema (OpenAPI subset) rejects `additionalProperties` and `uniqueItems`
// with HTTP 400. Callers keep their full JSON Schema for local Ajv validation; only the
// provider copy is reduced.
const UNSUPPORTED_SCHEMA_KEYS = new Set(['additionalProperties', 'uniqueItems']);
function providerSchema(value) {
  if (Array.isArray(value)) return value.map(providerSchema);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !UNSUPPORTED_SCHEMA_KEYS.has(key))
      .map(([key, entry]) => [key, providerSchema(entry)])
  );
}

function generationOptions(options) {
  const config = options.temperature != null ? { temperature: options.temperature } : {};
  if (options.responseMimeType) config.responseMimeType = options.responseMimeType;
  if (Number.isInteger(options.maxOutputTokens) && options.maxOutputTokens > 0)
    config.maxOutputTokens = options.maxOutputTokens;
  if (options.responseSchema) {
    config.responseMimeType = 'application/json';
    config.responseSchema = providerSchema(options.responseSchema);
  }
  if (options.thinkingConfig) config.thinkingConfig = options.thinkingConfig;
  else if (options.thinking != null) {
    const value = String(options.thinking).toLowerCase();
    if (['minimal', 'low', 'medium', 'high'].includes(value))
      config.thinkingConfig = { thinkingLevel: value };
    else if (Number.isInteger(Number(value)) && Number(value) >= -1)
      config.thinkingConfig = { thinkingBudget: Number(value) };
  }
  return config;
}

// Every provider answer reports its usage (model version, input, output and thinking tokens).
function reported(result, extra = {}) {
  llmUsage.report({ ...llmUsage.fromGemini(result?.response), ...extra });
  return result;
}

async function contentWithThinkingFallback(modelParams, input, options) {
  const client = getClient();
  try {
    return reported(await client.getGenerativeModel(modelParams).generateContent(input));
  } catch (error) {
    const status = error.status || error.response?.status || error.code;
    if (
      Number(status) !== 400 ||
      !/thinking/i.test(error.message || '') ||
      !modelParams.generationConfig?.thinkingConfig
    )
      throw error;
    const { thinkingConfig: _thinking, ...generationConfig } = modelParams.generationConfig;
    require('../workbench-llm-errors').logLlmError(
      options.logger,
      'thinking retry without configuration',
      error
    );
    return reported(
      await client.getGenerativeModel({ ...modelParams, generationConfig }).generateContent(input),
      { thinkingRetry: true }
    );
  }
}

async function generateText(prompt, options = {}) {
  const result = await contentWithThinkingFallback(
    {
      model: options.model || getModelName(),
      generationConfig: generationOptions(options),
    },
    prompt,
    options
  );
  const text = result.response.text();
  options.onResponseMetadata?.({
    outputLength: text.length,
    truncated: result.response.candidates?.[0]?.finishReason === 'MAX_TOKENS',
  });
  return text;
}

async function generateStructured(schema, prompt, options = {}) {
  const mode = options.structuredMode || 'schema';

  if (mode === 'json' || mode === 'tool') {
    return await generateText(prompt, options);
  }

  const result = await contentWithThinkingFallback(
    {
      model: options.model || getModelName(),
      generationConfig: {
        ...generationOptions(options),
        responseMimeType: 'application/json',
        responseSchema: providerSchema(schema),
      },
    },
    prompt,
    options
  );
  return result.response.text();
}

async function embeddings(texts, options = {}) {
  const model = getClient().getGenerativeModel({ model: getEmbeddingModelName() });
  const vectors = [];

  for (const text of texts) {
    const input = String(text || '');
    const request =
      options.outputDimensionality == null
        ? input
        : {
            content: { role: 'user', parts: [{ text: input }] },
            outputDimensionality: options.outputDimensionality,
          };
    const response = await model.embedContent(request);
    vectors.push(Array.isArray(response?.embedding?.values) ? response.embedding.values : []);
  }

  return vectors;
}

// Reads an image next to a text instruction (screenshots, scans). The image travels as an
// inline part; the instruction is the already scrubbed prompt.
async function describeImage(image, prompt, options = {}) {
  const result = await contentWithThinkingFallback(
    {
      model: options.model || getModelName(),
      generationConfig: generationOptions(options),
    },
    [{ inlineData: { data: image.base64, mimeType: image.mimeType } }, { text: prompt }],
    options
  );
  return result.response.text();
}

// Requests both modalities: Gemini image-generation models only return image
// parts when TEXT is also requested (an IMAGE-only request is rejected).
const IMAGE_GENERATION_CONFIG = { responseModalities: ['TEXT', 'IMAGE'] };

async function generateImage(prompt, options = {}) {
  const model = getClient().getGenerativeModel({
    model: options.model || getImageModelName(),
    generationConfig: IMAGE_GENERATION_CONFIG,
  });
  const result = reported(await model.generateContent(prompt));
  const parts = result?.response?.candidates?.[0]?.content?.parts || [];

  const images = parts
    .filter((part) => part?.inlineData?.data)
    .map((part) => ({
      b64Json: part.inlineData.data,
      mimeType: part.inlineData.mimeType || 'image/png',
    }));

  if (images.length === 0) {
    throw new MoleculerError(
      'Gemini returned no image data for this prompt (it may have been blocked or the model only produced text).',
      502,
      'IMAGE_GENERATION_NO_IMAGE'
    );
  }

  const text = parts
    .filter((part) => typeof part?.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();

  return { images, text: text || null };
}

// Translates OpenAI-shaped chat messages (role, content, and — for the
// tool-calling turn sequence — tool_calls / tool_call_id / name) into
// Gemini's `contents` array plus a combined systemInstruction string.
// System/developer messages never become part of `contents`: Gemini has no
// "system" role, and mixing prompt-context into a user/model turn would let
// it compete with the actual conversation on equal footing.
function buildGeminiContents(messages) {
  const contents = [];
  const systemParts = [];
  const toolCallNameById = new Map();

  for (const message of messages) {
    const role = message?.role;

    if (role === 'system' || role === 'developer') {
      if (message.content) systemParts.push(String(message.content));
      continue;
    }

    if (role === 'user') {
      contents.push({ role: 'user', parts: [{ text: String(message.content || '') }] });
      continue;
    }

    if (role === 'assistant') {
      if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
        const parts = message.tool_calls.map((call) => {
          const name = call?.function?.name || 'unknown_function';
          let args = {};
          try {
            args = JSON.parse(call?.function?.arguments || '{}');
          } catch (_err) {
            process.stderr.write(
              `[gemini] silent-catch-fallback (line 144): ${_err && _err.message}\n`
            );
            args = {};
          }
          if (call?.id) toolCallNameById.set(call.id, name);
          return {
            functionCall: { name, args },
            // A call without its signature (client-built history, restart) uses the validator
            // skip Gemini documents for transferred function calls; thinking models require one.
            thoughtSignature: call.thoughtSignature || SKIP_THOUGHT_SIGNATURE,
          };
        });
        contents.push({ role: 'model', parts });
      } else {
        contents.push({ role: 'model', parts: [{ text: String(message.content || '') }] });
      }
      continue;
    }

    if (role === 'tool') {
      const name = toolCallNameById.get(message.tool_call_id) || message.name || 'unknown_function';
      let responsePayload;
      try {
        responsePayload = JSON.parse(message.content);
      } catch (_err) {
        process.stderr.write(
          `[gemini] silent-catch-fallback (line 162): ${_err && _err.message}\n`
        );
        responsePayload = { result: message.content ?? null };
      }
      const part = { functionResponse: { name, response: responsePayload } };
      const previous = contents.at(-1);
      if (previous?.role === 'user' && previous.parts.every((item) => item.functionResponse))
        previous.parts.push(part);
      else contents.push({ role: 'user', parts: [part] });
    }
  }

  return {
    contents,
    systemInstruction: systemParts.length > 0 ? systemParts.join('\n') : undefined,
  };
}

const TOOL_CHOICE_MODE = { auto: 'AUTO', none: 'NONE', required: 'ANY' };

// Translates an OpenAI-shaped `tool_choice` (string or {type,function:{name}})
// into Gemini's toolConfig.functionCallingConfig. Returns undefined when no
// tools were supplied — Gemini's default (AUTO) applies without an explicit
// toolConfig block.
function buildGeminiToolConfig(toolChoice) {
  if (toolChoice == null) return undefined;
  if (typeof toolChoice === 'string') {
    const mode = TOOL_CHOICE_MODE[toolChoice];
    return mode ? { functionCallingConfig: { mode } } : undefined;
  }
  const name = toolChoice?.function?.name;
  if (toolChoice?.type === 'function' && name) {
    return { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [name] } };
  }
  return undefined;
}

function toGeminiFunctionDeclarations(tools) {
  return (Array.isArray(tools) ? tools : [])
    .filter((tool) => tool?.type === 'function' && tool?.function?.name)
    .map((tool) => ({
      name: tool.function.name,
      description: tool.function.description || '',
      parametersJsonSchema: tool.function.parameters || { type: 'object', properties: {} },
    }));
}

// Chat completion with OpenAI-shaped tool/function-calling support. Only
// meaningfully differs from generateText once `options.tools` is supplied —
// callers without tools get a plain text reply, same as generateText.
async function generateChat(messages, options = {}) {
  const { contents, systemInstruction } = buildGeminiContents(messages);
  const functionDeclarations = toGeminiFunctionDeclarations(options.tools);

  const modelParams = {
    model: options.model || getModelName(),
    generationConfig: generationOptions(options),
  };
  if (systemInstruction) modelParams.systemInstruction = systemInstruction;
  if (functionDeclarations.length > 0) {
    modelParams.tools = [{ functionDeclarations }];
    const toolConfig = buildGeminiToolConfig(options.toolChoice);
    if (toolConfig) modelParams.toolConfig = toolConfig;
  }

  const result = await contentWithThinkingFallback(modelParams, { contents }, options);
  const response = result.response;

  const functionCalls =
    typeof response.functionCalls === 'function' ? response.functionCalls() : null;
  if (Array.isArray(functionCalls) && functionCalls.length > 0) {
    return {
      content: null,
      toolCalls: functionCalls.map((call, index) => {
        const part = response.candidates?.[0]?.content?.parts?.filter(
          (entry) => entry.functionCall
        )[index];
        return {
          name: call.name,
          args: call.args || {},
          ...(part?.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
        };
      }),
      finishReason: 'tool_calls',
    };
  }

  return { content: response.text(), toolCalls: null, finishReason: 'stop' };
}

function capabilities() {
  return {
    structured: true,
    embeddings: true,
    vision: true,
    imageGeneration: true,
    toolCalling: true,
    contextWindow: null,
  };
}

module.exports = {
  getEmbeddingModelName,
  id: 'gemini',
  generateText,
  generateStructured,
  embeddings,
  generateImage,
  describeImage,
  generateChat,
  capabilities,
};
