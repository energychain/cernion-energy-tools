'use strict';
// Gate G2 S1: a transfer log shown as a picture listed one row with direction "Eingang" (a file the
// counterpart sent to us); the answer read it as proof that our own message had been delivered.
// The screen answer form makes the direction a finding of its own and lets the reading follow it.
jest.mock('../src/workbench-case-state', () => require('./helpers/workbench-case-state-stub'));
jest.mock('../src/llm-client', () => ({ generateText: jest.fn(), generateStructured: jest.fn() }));
const llm = require('../src/llm-client');
const { answer } = require('../src/workbench-understanding');
const { SCREEN_ANSWER_FORM, screenShown } = require('../src/workbench-screen-answer');
const policy = require('../src/file-channel-policy');
const { freeAnswerPrompt } = require('../src/workbench-free-answer');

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

// Gate G2 after the form shipped: a picture uploaded into the chat of a running case is a file
// reference without a declared type; its document still marks the turn as a shown screen, and the
// form leads over the general layout rules of both answer paths.
test('a chat image upload in a running case shows a screen and the form leads the answer rules', () => {
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(32),
  ]);
  const stored = policy.validateFile({ name: 'image.png', contentBase64: png.toString('base64') });
  expect(stored.mimeType).toBe('image/png');
  // The document files.read hands to the turn: extracted text plus the original's reference.
  const document = {
    name: 'image.png',
    text: TRANSCRIPTION,
    original: { mimeType: stored.mimeType },
    reference: policy.reference({ ...stored, fileId: 'f'.repeat(64) }),
  };
  expect(screenShown({ systemMap: null, documents: [document] })).toBe(true);
  expect(SCREEN_ANSWER_FORM).toMatch(/auch mitten in einem laufenden Fall/u);
  expect(SCREEN_ANSWER_FORM).toMatch(
    /geht den übrigen Regeln zu Aufbau, Länge und Gliederung vor/u
  );
  expect(SCREEN_ANSWER_FORM).toMatch(/der Befund steht immer zuerst/u);
  const prompt = JSON.parse(
    freeAnswerPrompt({
      screenAnswerRule: SCREEN_ANSWER_FORM,
      caseView: { caseId: 'case-1', status: 'open' },
    })
  );
  expect(prompt.instruction.endsWith(SCREEN_ANSWER_FORM)).toBe(true);
});
