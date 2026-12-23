'use strict';

// MIT-PARTIAL run5 (2026-12-21), synthetic: after a complete delivery "Mach bitte weiter." got a
// note on responsibility instead of the next piece of work.

jest.mock('../src/llm-client', () => ({ generateText: jest.fn(), generateStructured: jest.fn() }));
const llm = require('../src/llm-client');
const { answer, SITUATION_SCHEMA } = require('../src/workbench-understanding');
const { goesOn, resumePending, pendingParts } = require('../src/workbench-partial-delivery');

const situation = {
  concern: 'Rückstau bei synthetischen Aufträgen',
  situation: 'Lagebild und Maßnahmenplan liegen vor.',
  participants: [],
  identifiers: [],
  deadlines: [],
  hypotheses: [],
  retrievalTerms: [],
  missingInformation: [],
  requestedAction: { description: '', draftRequested: false, externalEffect: false },
  turnKind: 'work',
  conversationShape: 'task',
};
const saved = { ...process.env };
beforeEach(() => {
  process.env.WORKBENCH_FREE_ANSWER = 'all';
  llm.generateText.mockResolvedValue('Lagebild und Maßnahmenplan liegen vor.\n\nPrioritätenliste.');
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

const promptOf = async (options) => {
  await answer({ message: 'Mach bitte weiter.', tenantId: 't', ...options });
  return llm.generateText.mock.calls[0];
};
const retrieval = { evidence: [] };

test('a request to carry on is written freely and works out the next step', async () => {
  const [prompt, options] = await promptOf({
    situation: { ...situation, followupKind: 'continue' },
    followup: true,
    retrieval,
  });
  expect(options.responseMimeType).toBe('text/plain');
  expect(JSON.parse(prompt).continuationRule).toMatch(/arbeite ihn in dieser Antwort aus/u);
});

test.each([
  ['a question about the next step', { followupKind: 'next_step' }, true, true],
  ['another follow-up', { followupKind: 'question' }, true, false],
  ['a first message', { followupKind: 'continue' }, false, false],
])('%s has no continuation rule', async (_name, kind, followup, nextStepOnly) => {
  const [prompt] = await promptOf({
    situation: { ...situation, ...kind },
    followup,
    nextStepOnly,
    retrieval,
  });
  expect(prompt).not.toContain('continuationRule');
});

test('the structured path follows the rule too instead of staying short', async () => {
  process.env.WORKBENCH_FREE_ANSWER = '';
  const [prompt] = await promptOf({
    situation: { ...situation, followupKind: 'continue' },
    followup: true,
    retrieval,
  });
  const request = JSON.parse(prompt);
  expect(request.turnInstruction).toMatch(/Folge continuationRule/u);
  expect(request.turnInstruction).not.toMatch(/höchstens zwei/u);
});

test('missing parts of a partial delivery still come first', () => {
  const pending = pendingParts([{ title: 'E Risiken', sections: [], columns: [], whole: true }], {
    basis: 'Synthetischer Auftrag',
    cause: 'time_budget_exceeded',
    turn: 2,
  });
  const previous = { turn: 2, pendingParts: pending };
  expect(resumePending({ followupKind: 'continue' }, previous).parts[0].title).toBe('E Risiken');
  expect(goesOn({ followupKind: 'continue' })).toBe(true);
  expect(goesOn({ followupKind: 'new_information' })).toBe(false);
  expect(SITUATION_SCHEMA.properties.followupKind.enum).toContain('continue');
});
