'use strict';
// P4: hard length budget for the model's answer. Synthetic texts only.
jest.mock('../src/llm-client', () => ({ generateStructured: jest.fn() }));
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
  expect(llm.generateStructured).not.toHaveBeenCalled();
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
  expect(llm.generateStructured).not.toHaveBeenCalled();
});

test('an answer over the budget gets one shortening pass', async () => {
  llm.generateStructured.mockResolvedValue({
    detailed: false,
    text: `${sentence(1)} ${sentence(2)}`,
  });
  const reply = await budgetAnswer({ responseText: LONG }, { situation, tenantId: 't' });
  expect(llm.generateStructured).toHaveBeenCalledTimes(1);
  expect(String(llm.generateStructured.mock.calls[0][1])).toContain('höchstens 180 Wörter');
  expect(reply.responseText).toBe(`${sentence(1)} ${sentence(2)}`);
  expect(reply.metadata.answerBudget).toMatchObject({ words: 400, action: 'shortened' });
});

test('a shortened text with a new value or still too long is replaced by the cut answer', async () => {
  for (const shortened of [`${sentence(1)} Frist bis 31.12.2026.`, LONG]) {
    llm.generateStructured.mockResolvedValue({ detailed: false, text: shortened });
    const reply = await budgetAnswer({ responseText: LONG }, { situation });
    expect(reply.metadata.answerBudget.action).toBe('cut');
    expect(reply.responseText).toBe(`${paragraph(1, 10)}\n\n${MORE}`);
    expect(words(reply.responseText)).toBeLessThanOrEqual(184);
  }
});

test('a failed shortening pass cuts at the paragraph boundary', async () => {
  llm.generateStructured.mockRejectedValue(new Error('timeout'));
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
  expect(doc.budget).toEqual({
    words: 400,
    budget: 180,
    depth: 'normal',
    action: 'cut',
    finalWords: 104,
  });
});

// Follow-up of the budget: whoever explicitly asks for detail is not cut at the normal budget. The
// shortening pass reads that from the message by meaning; the understanding schema stays as it is.
test('an explicit request for detail gets three times the budget', async () => {
  llm.generateStructured.mockResolvedValue({ detailed: true, text: '' });
  const kept = await budgetAnswer(
    { responseText: LONG },
    { situation, message: 'Synthetisch: Erklär mir das bitte ganz ausführlich.' }
  );
  expect(String(llm.generateStructured.mock.calls[0][1])).toContain('ganz ausführlich');
  expect(kept.responseText).toBe(LONG);
  expect(kept.metadata.answerBudget).toMatchObject({
    budget: 540,
    depth: 'detailed',
    action: 'none',
  });
  // Over the larger budget the same rules apply: shortened, otherwise cut at 540 words.
  const longer = [LONG, LONG].join('\n\n');
  const cut = await budgetAnswer({ responseText: longer }, { situation, message: 'ausführlich' });
  expect(cut.metadata.answerBudget).toMatchObject({
    budget: 540,
    depth: 'detailed',
    action: 'cut',
  });
  expect(words(cut.responseText)).toBeLessThanOrEqual(544);
});

test('without an explicit request the normal budget applies', async () => {
  llm.generateStructured.mockResolvedValue({ detailed: false, text: '' });
  const reply = await budgetAnswer({ responseText: LONG }, { situation, message: 'Kurze Frage.' });
  expect(reply.metadata.answerBudget).toMatchObject({
    budget: 180,
    depth: 'normal',
    action: 'cut',
  });
});
