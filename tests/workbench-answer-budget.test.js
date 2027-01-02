'use strict';
// P4: hard length budget for the model's answer. Synthetic texts only.
jest.mock('../src/llm-client', () => ({ generateText: jest.fn() }));
const llm = require('../src/llm-client');
const { budgetAnswer, cutAtParagraph, MORE, words } = require('../src/workbench-answer-budget');

const sentence = (n) => `Satz ${n} erklärt einen Punkt des Vorgangs mit mehreren Wörtern.`;
const paragraph = (from, count) =>
  Array.from({ length: count }, (_, i) => sentence(from + i)).join(' ');
// Four paragraphs of 100 words each: 400 words.
const LONG = [paragraph(1, 10), paragraph(11, 10), paragraph(21, 10), paragraph(31, 10)].join(
  '\n\n'
);
const situation = { turnKind: 'work', outputKind: 'analysis', requestedOutput: null };

afterEach(() => jest.resetAllMocks());

test('an answer within the budget stays as it is and is recorded', async () => {
  const reply = await budgetAnswer({ responseText: paragraph(1, 5) }, { situation });
  expect(reply.responseText).toBe(paragraph(1, 5));
  expect(reply.metadata.answerBudget).toMatchObject({ action: 'none', budget: 180 });
  expect(llm.generateText).not.toHaveBeenCalled();
});

test('a draft, an ordered output or correspondence keeps its length', async () => {
  for (const [extra, replyExtra] of [
    [{ requestedOutput: { requested: true } }, {}],
    [{ requestedAction: { draftRequested: true } }, {}],
    [{ outputKind: 'correspondence' }, {}],
    [{}, { draft: 'Guten Tag, …' }],
  ]) {
    const reply = await budgetAnswer(
      { responseText: LONG, ...replyExtra },
      { situation: { ...situation, ...extra } }
    );
    expect(reply.responseText).toBe(LONG);
    expect(reply.metadata?.answerBudget).toBeUndefined();
  }
  expect(llm.generateText).not.toHaveBeenCalled();
});

test('an answer over the budget gets one shortening pass', async () => {
  llm.generateText.mockResolvedValue(`${sentence(1)} ${sentence(2)}`);
  const reply = await budgetAnswer({ responseText: LONG }, { situation, tenantId: 't' });
  expect(llm.generateText).toHaveBeenCalledTimes(1);
  expect(String(llm.generateText.mock.calls[0][0])).toContain('höchstens 180 Wörter');
  expect(reply.responseText).toBe(`${sentence(1)} ${sentence(2)}`);
  expect(reply.metadata.answerBudget).toMatchObject({ words: 400, action: 'shortened' });
});

test('a shortened text with a new value or still too long is replaced by the cut answer', async () => {
  for (const shortened of [`${sentence(1)} Frist bis 31.12.2026.`, LONG]) {
    llm.generateText.mockResolvedValue(shortened);
    const reply = await budgetAnswer({ responseText: LONG }, { situation });
    expect(reply.metadata.answerBudget.action).toBe('cut');
    expect(reply.responseText).toBe(`${paragraph(1, 10)}\n\n${MORE}`);
    expect(words(reply.responseText)).toBeLessThanOrEqual(184);
  }
});

test('a failed shortening pass cuts at the paragraph boundary', async () => {
  llm.generateText.mockRejectedValue(new Error('timeout'));
  const reply = await budgetAnswer({ responseText: LONG }, { situation });
  expect(reply.responseText).toBe(`${paragraph(1, 10)}\n\n${MORE}`);
  expect(reply.metadata.answerBudget).toMatchObject({ action: 'cut', finalWords: 104 });
});

test('a first paragraph over the budget is cut after a whole sentence', () => {
  const text = cutAtParagraph(paragraph(1, 40), 180);
  expect(text.endsWith(MORE)).toBe(true);
  expect(words(text)).toBeLessThanOrEqual(184);
  expect(text.split('\n\n')[0].endsWith('Wörtern.')).toBe(true);
});

test('the budget can be set per installation, not below 60 words', async () => {
  const reply = await budgetAnswer(
    { responseText: paragraph(1, 10) },
    { situation, env: { WORKBENCH_ANSWER_WORDS: '40' } }
  );
  expect(reply.metadata.answerBudget.budget).toBe(180);
});

test('the transcript records the budget without any answer text', () => {
  const { transcriptOf } = require('../src/turn-transcript');
  const doc = transcriptOf({
    p: { tenantId: 't', actorId: 'a', roles: [] },
    envelope: { userRequest: 'Frage', channel: 'open-webui', conversationId: 'c' },
    response: {
      responseText: 'Kurz.',
      metadata: { answerBudget: { words: 400, budget: 180, action: 'cut', finalWords: 104 } },
    },
    at: '2027-01-01T00:00:00.000Z',
    id: 'tt:t:1',
    retentionDays: 14,
  });
  expect(doc.budget).toEqual({ words: 400, budget: 180, action: 'cut', finalWords: 104 });
});
