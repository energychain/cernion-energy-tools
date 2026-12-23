'use strict';

// Mitdenken: the main chat offers to continue an input as a case of a package the tenant uses.
// Graded trigger matches from the understanding; acceptance only by the explicit command.

jest.mock('../src/llm-client', () => ({ generateStructured: jest.fn(), generateText: jest.fn() }));

const llm = require('../src/llm-client');
const offer = require('../src/workbench-package-suggestion');

const trigger = (overrides = {}) => ({
  packageId: 'pkg-a',
  modelId: 'model-a',
  packageTitle: 'Paket A',
  id: 'eingang_a',
  label: 'Eingang A',
  casetype: 'fall_a',
  casetypeLabel: 'Fall A',
  inputKind: 'anfrage',
  description: 'Eine Anfrage der Art A.',
  examples: ['Beispiel 1'],
  ...overrides,
});

const situation = (extra = {}) => ({
  concern: 'Anfrage einordnen',
  situation: 'Eine Anfrage liegt vor.',
  participants: [],
  identifiers: [],
  deadlines: [],
  hypotheses: [],
  missingInformation: [],
  requestedAction: { description: '', externalEffect: false, draftRequested: false },
  turnKind: 'work',
  retrievalTerms: [],
  ...extra,
});

describe('graded selection', () => {
  const list = [trigger(), trigger({ id: 'eingang_b', label: 'Eingang B' })];

  afterEach(() => delete process.env.PACKAGE_TRIGGER_THRESHOLD);

  it('keeps only known candidates, once, with clamped scores', () => {
    expect(
      offer.normalizeMatches(
        [
          { id: 'pkg-a/eingang_a', score: 1.4, basis: 'x' },
          { id: 'pkg-a/eingang_a', score: 0.1, basis: '' },
          { id: 'other/unknown', score: 0.9, basis: '' },
          { id: 'pkg-a/eingang_b', score: -1 },
        ],
        list
      )
    ).toEqual([
      { id: 'pkg-a/eingang_a', score: 1, basis: 'x' },
      { id: 'pkg-a/eingang_b', score: 0, basis: '' },
    ]);
    expect(offer.normalizeMatches(undefined, list)).toEqual([]);
  });

  it('offers the best candidate at or above the threshold, once per conversation', () => {
    const matches = [
      { id: 'pkg-a/eingang_a', score: 0.72, basis: '' },
      { id: 'pkg-a/eingang_b', score: 0.9, basis: '' },
    ];
    expect(offer.selectSuggestion(matches, list)).toMatchObject({
      key: 'pkg-a/eingang_b',
      score: 0.9,
      candidate: { label: 'Eingang B' },
    });
    expect(offer.selectSuggestion(matches, list, ['pkg-a/eingang_b'])).toMatchObject({
      key: 'pkg-a/eingang_a',
    });
    expect(offer.selectSuggestion([{ id: 'pkg-a/eingang_a', score: 0.69 }], list)).toBeNull();
    process.env.PACKAGE_TRIGGER_THRESHOLD = '0.95';
    expect(offer.selectSuggestion(matches, list)).toBeNull();
    process.env.PACKAGE_TRIGGER_THRESHOLD = 'nonsense';
    expect(offer.threshold()).toBe(0.7);
  });

  it('accepts only the explicit command', () => {
    expect(offer.isCommand('Als Fall bearbeiten')).toBe(true);
    expect(offer.isCommand(' als fall bearbeiten! ')).toBe(true);
    expect(offer.isCommand('Kannst du das als Fall bearbeiten?')).toBe(false);
    expect(offer.isCommand('ja')).toBe(false);
  });

  it('bounds the stored input and keeps attached documents', () => {
    const input = offer.suggestionInput({
      userRequest: 'Bitte ansehen',
      documents: [{ name: 'form.pdf', text: 'x'.repeat(10000) }, { name: 'leer' }],
    });
    expect(input.startsWith('Bitte ansehen\n\nDokument: form.pdf\n')).toBe(true);
    expect(input.length).toBeLessThanOrEqual(12000);
    expect(input).not.toContain('leer');
  });

  it('phrases the offer in the conversation register', () => {
    const selected = { candidate: trigger() };
    expect(offer.suggestionText(selected)).toMatch(/Antworte mit „Als Fall bearbeiten“/);
    expect(offer.suggestionText(selected, 'Sie')).toMatch(
      /Antworten Sie mit „Als Fall bearbeiten“/
    );
    expect(offer.suggestionText(selected)).toMatch(/als Fall „Fall A“/);
  });
});

describe('candidates', () => {
  it('reads the triggers of the tenant and falls back to none', async () => {
    const call = jest.fn().mockResolvedValue([trigger()]);
    await expect(offer.candidates({ call }, 't1')).resolves.toHaveLength(1);
    expect(call).toHaveBeenCalledWith(
      'packages.triggers',
      { tenantId: 't1' },
      { retries: 0, timeout: 3000 }
    );
    await expect(offer.candidates({ call }, '')).resolves.toEqual([]);
    const missing = Object.assign(new Error('no service'), { name: 'ServiceNotFoundError' });
    const logger = { warn: jest.fn() };
    await expect(
      offer.candidates({ call: jest.fn().mockRejectedValue(missing) }, 't1', logger)
    ).resolves.toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
    await expect(
      offer.candidates({ call: jest.fn().mockRejectedValue(new Error('down')) }, 't1', logger)
    ).resolves.toEqual([]);
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe('understanding with candidate triggers', () => {
  const { understand } = require('../src/workbench-understanding');
  beforeEach(() => jest.resetAllMocks());

  it('leaves schema and prompt unchanged without candidates', async () => {
    llm.generateStructured.mockResolvedValue(situation());
    const result = await understand({ message: 'Eine Anfrage liegt vor.', tenantId: 't1' });
    const [schema, prompt] = llm.generateStructured.mock.calls[0];
    expect(JSON.stringify(schema)).not.toContain('triggerMatches');
    expect(JSON.parse(prompt)).not.toHaveProperty('packageTriggers');
    expect(result).not.toHaveProperty('triggerMatches');
  });

  it('grades the candidates and returns the matches normalised', async () => {
    llm.generateStructured.mockResolvedValue(
      situation({
        triggerMatches: [
          { id: 'pkg-a/eingang_a', score: 0.86, basis: 'Anfrage' },
          { id: 'invented', score: 1, basis: '' },
        ],
      })
    );
    const result = await understand({
      message: 'Eine Anfrage liegt vor.',
      tenantId: 't1',
      packageTriggers: [trigger()],
    });
    const [schema, prompt] = llm.generateStructured.mock.calls[0];
    expect(JSON.stringify(schema)).toContain('triggerMatches');
    const parsed = JSON.parse(prompt);
    expect(parsed.packageTriggers).toEqual([
      {
        id: 'pkg-a/eingang_a',
        label: 'Eingang A',
        inputKind: 'anfrage',
        description: 'Eine Anfrage der Art A.',
        examples: ['Beispiel 1'],
      },
    ]);
    expect(parsed.packageTriggerInstruction).toMatch(/nicht nach einzelnen Wörtern/);
    expect(result.triggerMatches).toEqual([
      { id: 'pkg-a/eingang_a', score: 0.86, basis: 'Anfrage' },
    ]);
  });
});

describe('confirmation', () => {
  const p = { tenantId: 't1', actorId: 'u1' };
  const envelope = { userRequest: 'Als Fall bearbeiten', conversationId: 'c1' };

  function fakeService(turn) {
    const saved = [];
    const docs = {
      get: jest.fn(async () => {
        if (!turn) throw Object.assign(new Error('missing'), { status: 404 });
        return { _id: 'x', expiresAt: Date.now() + 60000, ...turn };
      }),
      put: jest.fn(async (doc) => {
        saved.push(doc);
        return { ok: true };
      }),
    };
    return { service: { conversationsDb: docs }, saved };
  }

  it('ignores any other message', async () => {
    const { service } = fakeService();
    await expect(
      offer.confirmSuggestion(
        service,
        { call: jest.fn() },
        { p, envelope: { userRequest: 'Danke' } }
      )
    ).resolves.toBeNull();
  });

  it('says so when no offer is pending', async () => {
    const { service } = fakeService({});
    const call = jest.fn();
    const result = await offer.confirmSuggestion(service, { call }, { p, envelope });
    expect(result.responseText).toMatch(/kein Angebot/);
    expect(call).not.toHaveBeenCalled();
  });

  it('starts the package case with the stored input and clears the offer', async () => {
    const pending = {
      packageId: 'pkg-a',
      modelId: 'model-a',
      casetypeLabel: 'Fall A',
      input: 'Die ursprüngliche Anfrage',
    };
    const { service, saved } = fakeService({ packageSuggestion: pending });
    const call = jest
      .fn()
      .mockResolvedValue({ content: 'Prüfliste …', metadata: { level: 'junior' } });
    const result = await offer.confirmSuggestion(service, { call }, { p, envelope });
    expect(call).toHaveBeenCalledWith('packages.chatFor', {
      packageId: 'pkg-a',
      tenantId: 't1',
      actorId: 'u1',
      conversationId: 'c1',
      message: 'Die ursprüngliche Anfrage',
    });
    expect(result).toMatchObject({ state: 'package_case_started', packageId: 'pkg-a' });
    expect(result.responseText).toMatch(/^Prüfliste …/);
    expect(result.responseText).toMatch(/Weiter geht es im Modell „model-a“/);
    expect(saved.at(-1).packageSuggestion).toBeNull();
  });
});
