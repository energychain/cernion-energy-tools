'use strict';

const axios = require('axios');
const llmUsage = require('../llm-usage');

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-4o-mini';
const DEFAULT_EMBEDDING_MODEL = 'text-embedding-3-small';

function getBaseUrl() {
  return (process.env.LLM_BASE_URL || DEFAULT_BASE_URL).replace(/\/$/, '');
}

function getModelName() {
  return process.env.LLM_MODEL || DEFAULT_MODEL;
}

function getEmbeddingModelName() {
  return process.env.LLM_EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL;
}

function buildHeaders() {
  const apiKey = process.env.LLM_API_KEY;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

// A connection override ({ baseUrl, apiKey }) lets image reading use its own endpoint
// (LLM_VISION_*) while text generation keeps LLM_BASE_URL/LLM_API_KEY.
async function post(path, body, connection = {}) {
  // RFP SEC-006: chat requests are never stored by the provider for training or evaluation.
  const payload = path === '/chat/completions' ? { ...body, store: false } : body;
  const baseUrl = (connection.baseUrl || getBaseUrl()).replace(/\/$/, '');
  const headers = connection.apiKey
    ? { 'Content-Type': 'application/json', Authorization: `Bearer ${connection.apiKey}` }
    : buildHeaders();
  const response = await axios.post(`${baseUrl}${path}`, payload, {
    headers,
    timeout: connection.timeoutMs || Number(process.env.LLM_TIMEOUT_MS) || 30000,
  });
  llmUsage.report(llmUsage.fromOpenAi(response.data));
  return response.data;
}

async function generateText(prompt, options = {}) {
  const data = await post('/chat/completions', {
    model: options.model || getModelName(),
    messages: [{ role: 'user', content: prompt }],
    temperature: 0,
  });

  return data?.choices?.[0]?.message?.content || '';
}

async function generateStructured(_schema, prompt, options = {}) {
  const mode = options.structuredMode || 'json';

  if (mode === 'tool') {
    return await generateText(prompt, options);
  }

  const data = await post('/chat/completions', {
    model: options.model || getModelName(),
    messages: [{ role: 'user', content: prompt }],
    response_format: { type: 'json_object' },
    temperature: 0,
  });

  return data?.choices?.[0]?.message?.content || '';
}

async function embeddings(texts, options = {}) {
  const data = await post('/embeddings', {
    model: getEmbeddingModelName(),
    input: texts,
    ...(options.outputDimensionality == null ? {} : { dimensions: options.outputDimensionality }),
  });

  return Array.isArray(data?.data) ? data.data.map((item) => item.embedding || []) : [];
}

function getImageModelName() {
  return process.env.LLM_IMAGE_MODEL || 'dall-e-3';
}

// The upstream is already OpenAI-shaped, so this is a thin, direct forward:
// no Cernion-specific translation of the request or response happens here.
async function generateImage(prompt, options = {}) {
  const data = await post('/images/generations', {
    model: options.model || getImageModelName(),
    prompt,
    n: options.n || 1,
    size: options.size || undefined,
    response_format: 'b64_json',
  });

  const items = Array.isArray(data?.data) ? data.data : [];
  const images = items
    .filter((item) => item?.b64_json)
    .map((item) => ({ b64Json: item.b64_json, mimeType: 'image/png' }));

  return { images, text: null };
}

// The upstream is already OpenAI-shaped, so messages/tools/tool_choice are
// forwarded almost as-is — only the tool-call-carrying assistant messages
// need their extra fields (tool_calls/tool_call_id/name) preserved, since a
// plain {role, content} would drop the OpenAI tool-calling turn sequence.
function toUpstreamMessage(message) {
  const out = { role: message.role, content: message.content ?? null };
  if (Array.isArray(message.tool_calls)) out.tool_calls = message.tool_calls;
  if (message.tool_call_id) out.tool_call_id = message.tool_call_id;
  if (message.name) out.name = message.name;
  return out;
}

function safeParseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch (_err) {
    process.stderr.write(
      `[openai-compat] silent-catch-fallback (line 112): ${_err && _err.message}\n`
    );
    return {};
  }
}

async function generateChat(messages, options = {}) {
  const body = {
    model: options.model || getModelName(),
    messages: messages.map(toUpstreamMessage),
  };
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    body.tools = options.tools;
    if (options.toolChoice != null) body.tool_choice = options.toolChoice;
  }

  const data = await post('/chat/completions', body);
  const choice = data?.choices?.[0];
  const toolCalls = choice?.message?.tool_calls;

  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    return {
      content: null,
      toolCalls: toolCalls.map((call) => ({
        name: call?.function?.name,
        args: safeParseJson(call?.function?.arguments),
      })),
      finishReason: 'tool_calls',
    };
  }

  return {
    content: choice?.message?.content || '',
    toolCalls: null,
    finishReason: choice?.finish_reason || 'stop',
  };
}

// Image reading needs a vision model. LLM_VISION_MODEL names it; LLM_VISION_BASE_URL and
// LLM_VISION_API_KEY point at its endpoint when it differs from the text endpoint.
function getVisionModelName() {
  return String(process.env.LLM_VISION_MODEL || '').trim();
}

// callTimeoutMs: the time this call may take (the caller's budget); the request is cut off at the
// shorter of it and LLM_VISION_TIMEOUT_MS, so it does not run on after the caller gave up.
function visionConnection(callTimeoutMs) {
  // Reading a full screen can take longer than a text call.
  const configured = Number(process.env.LLM_VISION_TIMEOUT_MS) || 0;
  const call = Number(callTimeoutMs) || 0;
  const timeoutMs = Math.min(configured || Infinity, call || Infinity);
  return {
    baseUrl: process.env.LLM_VISION_BASE_URL || undefined,
    apiKey: process.env.LLM_VISION_API_KEY || undefined,
    timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : undefined,
  };
}

// Reads an image next to a text instruction. The image travels as an OpenAI-style data URL;
// the instruction is the already scrubbed prompt.
async function describeImage(image, prompt, options = {}) {
  const data = await post(
    '/chat/completions',
    {
      model: options.model || getVisionModelName() || getModelName(),
      temperature: 0,
      ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image_url',
              image_url: { url: `data:${image.mimeType};base64,${image.base64}` },
            },
            { type: 'text', text: prompt },
          ],
        },
      ],
    },
    visionConnection(options.timeoutMs)
  );
  return data?.choices?.[0]?.message?.content || '';
}

function capabilities() {
  return {
    structured: true,
    embeddings: true,
    vision: Boolean(getVisionModelName()),
    imageGeneration: true,
    toolCalling: true,
    contextWindow: null,
  };
}

module.exports = {
  getEmbeddingModelName,
  id: 'openai-compat',
  generateText,
  generateStructured,
  embeddings,
  generateImage,
  generateChat,
  describeImage,
  getVisionModelName,
  capabilities,
};
