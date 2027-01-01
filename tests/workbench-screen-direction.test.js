'use strict';
// Gate G2 S1: a transfer log shown as a picture listed one row with direction "Eingang" (a file the
// counterpart sent to us); the answer read it as proof that our own message had been delivered.
// The screen answer form makes the direction a finding of its own and lets the reading follow it.
jest.mock('../src/workbench-case-state', () => require('./helpers/workbench-case-state-stub'));
jest.mock('../src/llm-client', () => ({ generateText: jest.fn(), generateStructured: jest.fn() }));
const llm = require('../src/llm-client');
const { answer } = require('../src/workbench-understanding');
const { SCREEN_ANSWER_FORM } = require('../src/workbench-screen-answer');

// Synthetic transcription of a transfer log: invented references and market-partner numbers.
const TRANSCRIPTION = [
  'Bildabschrift von „bild.png“ (Screenshot, maschinell gelesen):',
  'Archiv · Übertragungen anzeigen',
  'Richtung | Dateiname | Absender | Empfänger | Übertragen am | Status | Bestätigungsstatus',
  'Eingang | SYN_0000000000011_0000000000012_SYNREF1 | 0000000000011 | 0000000000012 | 05.10.2026 07:51:12 | bestätigt | positiv',
].join('\n');

const situation = {
  concern: 'Das Gegenüber verlangt einen Nachweis, dass unsere Meldung zugestellt wurde.',
  situation: 'Die Person zeigt das Übertragungsprotokoll.',
  participants: ['Gegenüber'],
  identifiers: [],
  deadlines: [],
  hypotheses: [],
  missingInformation: [],
  requestedAction: {
    description: 'Nachweis prüfen.',
    draftRequested: false,
    externalEffect: false,
  },
  turnKind: 'work',
  retrievalTerms: [],
};

afterEach(() => jest.resetAllMocks());

test('the form names who sent to whom as a finding; an incoming transfer proves no delivery of ours', () => {
  expect(SCREEN_ANSWER_FORM).toMatch(/Richtung, Absender, Empfänger/u);
  expect(SCREEN_ANSWER_FORM).toMatch(/eigener Befund mit dem Wert aus dem Bild/u);
  expect(SCREEN_ANSWER_FORM).toMatch(
    /eingegangene Übertragung ist eine Nachricht des Gegenübers an uns und belegt keinen Versand/u
  );
});

test('a shown transfer log reaches the answer with the screen form and its direction column', async () => {
  llm.generateText.mockResolvedValue(
    JSON.stringify({
      expectation: [],
      interpretation: [
        {
          text: 'Die Übertragung ist ein Eingang vom Gegenüber; ein Versand von uns ist damit nicht belegt.',
          supported: 'model',
          evidenceIds: [],
          specific: false,
          completedAction: false,
        },
      ],
      nextSteps: [],
      draft: [],
    })
  );
  await answer({
    situation,
    retrieval: {
      evidence: [
        {
          source: 'bild.png',
          retrievalSource: 'documents',
          value: TRANSCRIPTION,
          metadata: { name: 'bild.png', ownConversation: true },
        },
      ],
    },
    message: 'Folgend das Übertragungsprotokoll:',
    followup: true,
    screenShown: true,
  });
  const sent = llm.generateText.mock.calls.map((call) => String(call[0]));
  expect(sent.some((prompt) => prompt.includes('eigener Befund mit dem Wert aus dem Bild'))).toBe(
    true
  );
  expect(sent.some((prompt) => prompt.includes('Eingang | SYN_0000000000011'))).toBe(true);
});
