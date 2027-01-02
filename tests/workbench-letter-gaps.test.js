'use strict';
// Gate parity run: after a review timeout a letter kept the model's "[… Datum …]". The letter is
// checked where it is final: a sentence with a gap goes, a named placeholder stays, and a letter
// left without a body is unusable (the answer then gets another attempt).
jest.mock('../src/llm-client', () => ({ generateText: jest.fn(), generateStructured: jest.fn() }));
const llm = require('../src/llm-client');
const { answer } = require('../src/workbench-understanding');
const { dropLetterGaps, withoutGaps, lineSentences } = require('../src/workbench-letter-gaps');

const claim = (text, extra = {}) => ({
  text,
  origin: 'model',
  supported: 'model',
  specific: false,
  completedAction: false,
  evidenceIds: [],
  ...extra,
});
const BODY =
  'die Marktlokation ist Ihrem Unternehmen seit dem 01.10.2026 zugeordnet, z. B. laut Nr. 5.';

test('a sentence with a gap is dropped, a named placeholder stays', () => {
  const parsed = {
    draft: [
      claim(
        `Guten Tag,\n\n${BODY} Ihre Nachricht vom [… Datum …] ist eingegangen. Bitte nennen Sie [… Referenz].\n\nMit freundlichen Grüßen`
      ),
    ],
  };
  const result = dropLetterGaps(parsed);
  expect(result).toMatchObject({ dropped: 1, droppedParagraphs: 0, unusable: false });
  expect(parsed.draft[0].text).toContain(BODY);
  expect(parsed.draft[0].text).toContain('[… Referenz]');
  expect(parsed.draft[0].text).not.toContain('Datum');
});

test.each([['[...]'], ['[…]'], ['[ ]'], ['…'], ['...']])('%s counts as a gap', (gap) => {
  expect(withoutGaps(`${BODY} Der Vertrag lief bis ${gap} und endete.`).dropped).toBe(1);
});

test('dates, abbreviations and three dots are no sentence ends', () => {
  expect(lineSentences(`${BODY} Danach folgt der Rest.`)).toHaveLength(2);
  expect(lineSentences('Sie erhalten ... die Antwort. Danach mehr.')).toHaveLength(2);
});

test('a letter left with salutation and closing only is unusable', () => {
  const parsed = {
    draft: [
      claim('Guten Tag,'),
      claim('der bisherige Vertrag lief bis [… Datum …], danach ist nichts hinterlegt.'),
      claim('Mit freundlichen Grüßen'),
    ],
  };
  expect(dropLetterGaps(parsed)).toMatchObject({ unusable: true, droppedParagraphs: 1 });
});

test('a letter without a gap is left as it is', () => {
  const parsed = { draft: [claim(`Guten Tag,\n\n${BODY}\n\nMit freundlichen Grüßen`)] };
  const before = structuredClone(parsed);
  expect(dropLetterGaps(parsed)).toMatchObject({ dropped: 0, unusable: false });
  expect(parsed).toEqual(before);
});

test('the final answer carries no gap and an unusable letter gets another attempt', async () => {
  jest.resetAllMocks();
  llm.generateStructured.mockResolvedValue({ paragraphs: [] });
  const situation = {
    concern: 'Ein Marktpartner verlangt eine Antwort.',
    situation: '',
    participants: [],
    identifiers: [],
    deadlines: [],
    hypotheses: [],
    missingInformation: [],
    requestedAction: {
      description: 'Antwort entwerfen',
      draftRequested: true,
      externalEffect: false,
    },
    turnKind: 'work',
    outputKind: 'draft',
    retrievalTerms: [],
    conversationShape: 'task',
  };
  const gapOnly = {
    interpretation: [claim('Die Antwort bestätigt die Zuordnung.')],
    expectation: [],
    nextSteps: [],
    assumptions: [],
    draft: [claim('Guten Tag,\n\nder Vertrag lief bis [… Datum …].\n\nMit freundlichen Grüßen')],
  };
  const clean = {
    ...gapOnly,
    draft: [
      claim(
        `Guten Tag,\n\n${BODY} Ihre Nachricht vom [… Datum …] liegt vor.\n\nMit freundlichen Grüßen`
      ),
    ],
  };
  llm.generateText
    .mockResolvedValueOnce(JSON.stringify(gapOnly))
    .mockResolvedValue(JSON.stringify(clean));
  const result = await answer({
    situation,
    message: 'Bitte entwirf die Antwort.',
    retrieval: { evidence: [] },
    tenantId: 'synthetic',
  });
  expect(llm.generateText).toHaveBeenCalledTimes(2);
  expect(JSON.parse(llm.generateText.mock.calls[1][0]).repairInstruction).toContain('Lücken');
  expect(result.draft).toContain('seit dem 01.10.2026 zugeordnet');
  expect(result.draft).not.toContain('…');
});
