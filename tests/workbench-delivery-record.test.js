'use strict';

// MIT-PARTIAL run7 (2026-12-22), synthetic: an outline A–F was delivered, E was short and F lacked
// its ordered section "Kennzahlen". "Mach bitte weiter." then opened with a guess ("E und F noch
// ausstehend"). The delivery record gives the next turn the actual delivery status.

jest.mock('../src/llm-client', () => ({ generateText: jest.fn(), generateStructured: jest.fn() }));
const llm = require('../src/llm-client');
const { answer } = require('../src/workbench-understanding');
const {
  deliveryRecord,
  recordDelivery,
  deliveryView,
  resumePending,
  pendingParts,
} = require('../src/workbench-partial-delivery');
const { normalizeCaseState, createCaseState, CASE_VIEW_RULES } = require('../src/case-state');

const part = (title, sections = []) => ({
  title,
  sections,
  columns: [],
  layout: sections.length ? 'sections' : 'paragraphs',
});
const request = {
  requested: true,
  basis: 'Synthetischer Auftrag mit Gliederung A bis F',
  kind: 'internal',
  parts: [
    part('A Ausgangslage'),
    part('B Beteiligte'),
    part('C Ablauf'),
    part('D Schnittstellen'),
    part('E Risiken'),
    part('F Steuerung', ['Vorgehen', 'Kennzahlen']),
  ],
};
const body = (length) => 'Synthetischer Inhalt eines Teils. '.repeat(Math.ceil(length / 34));
const delivered = [
  `## A Ausgangslage\n\n${body(3000)}`,
  `## B Beteiligte\n\n${body(2800)}`,
  `## C Ablauf\n\n${body(3200)}`,
  `## D Schnittstellen\n\n${body(2900)}`,
  `## E Risiken\n\n${body(1000)}`,
  `## F Steuerung\n\n### Vorgehen\n\n${body(3000)}`,
].join('\n\n');
const byTitle = (record) => Object.fromEntries(record.parts.map((item) => [item.title, item]));

describe('delivery record', () => {
  test('names every part delivered and marks the short and the incomplete one thin', () => {
    const record = deliveryRecord(request, delivered, { turn: 2 });
    const parts = byTitle(record);
    expect(record.turn).toBe(2);
    expect(record.parts.every((item) => item.delivered)).toBe(true);
    const full = request.parts.slice(0, 4).map((item) => parts[item.title].thin);
    expect(full).toEqual([false, false, false, false]);
    expect(parts['E Risiken']).toMatchObject({ thin: true, missingSections: [] });
    expect(parts['E Risiken'].chars).toBeLessThan(1100);
    expect(parts['F Steuerung']).toMatchObject({ thin: true, missingSections: ['Kennzahlen'] });
  });

  test('a part without its title heading counts as not delivered, never as thin', () => {
    const text = delivered.replace(/## E Risiken[\s\S]*?(?=## F)/u, '');
    const parts = byTitle(deliveryRecord(request, text, { turn: 2 }));
    expect(parts['E Risiken']).toMatchObject({ delivered: false, thin: false, chars: 0 });
    expect(parts['D Schnittstellen'].delivered).toBe(true);
  });

  test('headings match in the format of the outline comparison', () => {
    const text = delivered.replace('## A Ausgangslage', '## 1. **A Ausgangslage:**');
    expect(byTitle(deliveryRecord(request, text, {}))['A Ausgangslage'].delivered).toBe(true);
  });

  test.each([
    ['a single ordered part', { ...request, parts: request.parts.slice(0, 1) }, delivered],
    ['no ordered output', { requested: false, parts: request.parts }, delivered],
    ['a resumed continuation', { ...request, resumed: true }, delivered],
    ['text without the outline headings', request, body(4000)],
  ])('%s leaves no record', (_name, order, text) => {
    expect(deliveryRecord(order, text, { turn: 2 })).toBeNull();
  });

  test('the case state keeps the record; a turn without outline leaves it', () => {
    const state = normalizeCaseState({ ...createCaseState(), turn: 2 });
    expect(state.deliveryRecord).toBeNull();
    recordDelivery(state, request, delivered);
    expect(state.deliveryRecord.turn).toBe(2);
    const kept = normalizeCaseState({ ...state, turn: 3 });
    recordDelivery(kept, { requested: false, parts: [] }, 'Kurze Antwort.');
    expect(kept.deliveryRecord.turn).toBe(2);
    expect(() => recordDelivery(null, request, delivered)).not.toThrow();
  });
});

describe('delivery view', () => {
  const previous = { ...createCaseState(), turn: 2 };
  recordDelivery(previous, request, delivered);

  test('a turn that goes on gets the record', () => {
    for (const followupKind of ['continue', 'next_step']) {
      const { delivery } = deliveryView({ followupKind }, previous);
      const parts = byTitle(delivery);
      expect(parts['E Risiken']).toMatchObject({ delivered: true, thin: true });
      expect(parts['F Steuerung'].missingSections).toEqual(['Kennzahlen']);
      expect(parts['A Ausgangslage']).toMatchObject({ delivered: true, thin: false });
    }
  });

  test.each([
    ['a new piece of information', { followupKind: 'new_information' }, previous],
    ['an own order', { followupKind: 'continue', requestedOutput: { requested: true } }, previous],
    ['a later turn', { followupKind: 'continue' }, { ...previous, turn: 3 }],
    ['no record', { followupKind: 'continue' }, { ...createCaseState(), turn: 2 }],
    ['no previous state', { followupKind: 'continue' }, null],
  ])('%s gets none', (_name, situation, before) => {
    expect(deliveryView(situation, before)).toEqual({});
  });

  test('missing parts keep their own continuation', () => {
    const state = {
      ...previous,
      pendingParts: pendingParts([{ ...request.parts[4], whole: true }], {
        basis: request.basis,
        cause: 'time_budget_exceeded',
        turn: 2,
      }),
    };
    const resumed = resumePending({ followupKind: 'continue' }, state);
    expect(resumed.parts.map((item) => item.title)).toEqual(['E Risiken']);
    expect(deliveryView({ followupKind: 'continue', requestedOutput: resumed }, state)).toEqual({});
  });

  test('the case view rule names thin parts as delivered and to be deepened', () => {
    const rule = CASE_VIEW_RULES.find((item) => item.startsWith('Steht delivery'));
    expect(rule).toContain('„knapp – ich vertiefe sie“');
    expect(rule).toMatch(/nie ausstehend/u);
  });
});

describe('answer prompt after a delivery', () => {
  const situation = {
    concern: 'Synthetische Gliederung A bis F',
    situation: 'Die Gliederung wurde geliefert.',
    participants: [],
    identifiers: [],
    deadlines: [],
    hypotheses: [],
    retrievalTerms: [],
    missingInformation: [],
    requestedAction: { description: '', draftRequested: false, externalEffect: false },
    turnKind: 'work',
    conversationShape: 'task',
    followupKind: 'continue',
  };
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.WORKBENCH_FREE_ANSWER = 'all';
    llm.generateText.mockResolvedValue('A bis F liegen vor; E und F sind knapp.\n\nVertiefung.');
    llm.generateStructured.mockImplementation(async () => ({
      paragraphs: [0, 1].map((index) => ({
        index,
        kind: 'statement',
        origin: 'model',
        evidenceIds: [],
        ruleClaim: false,
        completedAction: false,
        specific: false,
      })),
    }));
  });
  afterEach(() => {
    process.env = { ...saved };
    jest.clearAllMocks();
  });

  test('the continuation sees the delivery status and the rule for it', async () => {
    const previous = { ...createCaseState(), turn: 2 };
    recordDelivery(previous, request, delivered);
    const current = normalizeCaseState({ ...previous, turn: 3 });
    const caseView = {
      ...require('../src/case-state').caseStateView(current),
      ...deliveryView(situation, previous),
    };
    await answer({
      message: 'Mach bitte weiter.',
      tenantId: 't',
      situation,
      followup: true,
      retrieval: { evidence: [] },
      caseView,
    });
    const prompt = JSON.parse(llm.generateText.mock.calls[0][0]);
    const parts = byTitle(prompt.caseState.delivery);
    expect(parts['E Risiken'].thin).toBe(true);
    expect(parts['A Ausgangslage'].delivered).toBe(true);
    expect(prompt.continuationRule).toBeTruthy();
    expect(prompt.caseStateRules.join('\n')).toContain('knapp – ich vertiefe sie');
  });
});
