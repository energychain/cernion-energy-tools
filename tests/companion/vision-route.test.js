'use strict';

jest.mock('axios');
const axios = require('axios');
const llm = require('../../src/llm-client');
const gemini = require('../../src/adapters/gemini');

const KEYS = [
  'LLM_PROVIDER',
  'LLM_VISION_PROVIDER',
  'LLM_VISION_BASE_URL',
  'LLM_VISION_API_KEY',
  'LLM_VISION_MODEL',
  'LLM_BASE_URL',
  'LLM_API_KEY',
  'LLM_MODEL',
];
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  jest.restoreAllMocks();
  axios.post.mockReset();
});

describe('vision provider routing', () => {
  test('LLM_VISION_PROVIDER sends images to the OpenAI-compatible vision endpoint', async () => {
    process.env.LLM_PROVIDER = 'gemini';
    process.env.LLM_VISION_PROVIDER = 'openai-compat';
    process.env.LLM_VISION_BASE_URL = 'https://vision.example.test/v1/';
    process.env.LLM_VISION_API_KEY = 'vision-key';
    process.env.LLM_VISION_MODEL = 'vision-model';
    const geminiSpy = jest.spyOn(gemini, 'describeImage');
    axios.post.mockResolvedValue({ data: { choices: [{ message: { content: 'gelesen' } }] } });

    await expect(
      llm.describeImage({ data: png, mimeType: 'image/png' }, 'Was ist zu sehen?')
    ).resolves.toBe('gelesen');

    expect(geminiSpy).not.toHaveBeenCalled();
    const [url, body, config] = axios.post.mock.calls[0];
    expect(url).toBe('https://vision.example.test/v1/chat/completions');
    expect(config.headers.Authorization).toBe('Bearer vision-key');
    expect(body.model).toBe('vision-model');
    expect(body.store).toBe(false);
    expect(body.messages[0].content[0].image_url.url).toMatch(/^data:image\/png;base64,/);
    expect(body.messages[0].content[1]).toEqual({ type: 'text', text: 'Was ist zu sehen?' });
    expect(llm.capabilities().vision).toBe(true);
  });

  test('without a vision model the OpenAI-compatible provider still cannot read images', async () => {
    process.env.LLM_PROVIDER = 'openai-compat';
    delete process.env.LLM_VISION_PROVIDER;
    delete process.env.LLM_VISION_MODEL;
    await expect(
      llm.describeImage({ data: png, mimeType: 'image/png' }, 'x')
    ).rejects.toMatchObject({ code: 503, type: 'LLM_CAPABILITY_MISSING' });
    expect(llm.capabilities().vision).toBe(false);
  });

  test('an unknown vision provider fails closed', async () => {
    process.env.LLM_VISION_PROVIDER = 'nope';
    await expect(
      llm.describeImage({ data: png, mimeType: 'image/png' }, 'x')
    ).rejects.toMatchObject({ code: 503, type: 'LLM_PROVIDER_NOT_SUPPORTED' });
    expect(llm.capabilities().vision).toBe(false);
  });
});
