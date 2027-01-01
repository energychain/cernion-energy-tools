'use strict';
// PR-A post-check: the answer to a shown screen is checked against the form. Synthetic texts only.
jest.mock('../src/llm-client', () => ({ generateText: jest.fn() }));
const llm = require('../src/llm-client');
const { checkScreenAnswer, deviations, shortenedForm } = require('../src/workbench-screen-check');
const { words } = require('../src/workbench-answer-budget');

const GOOD = [
  'Befund:',
  '- Richtung: Eingang, Absender 0000000000011, Empfänger 0000000000012.',
  '- Status bestätigt am 05.10.2026.',
  '',
  'Einordnung: Das ist eine Nachricht des Gegenübers an uns; ein Versand von uns ist nicht belegt (wahrscheinlich).',
  '',
  'Nächster Schritt: Stell in derselben Ansicht die Richtung auf „Ausgang“ und drück „Suchen“.',
].join('\n');

// Gate G2 after the form shipped: no finding, the answer begins with the classification.
const G2 = [
  'Einordnung:',
  'Das Protokoll zeigt den positiven Bestätigungsstatus vom 05.10.2026.',
  '',
  'Übermittle die Übertragungsdaten an das Gegenüber.',
].join('\n');

// Synthetic transcript of the shown screen, with the values the finding takes from it.
const SCREEN = [
  'Bildabschrift von „image.png“ (Screenshot, maschinell gelesen):',
  'Richtung | Absender | Empfänger | Status | Bestätigt am',
  'Eingang | 0000000000011 | 0000000000012 | bestätigt | 05.10.2026',
].join('\n');

afterEach(() => jest.resetAllMocks());

test('an answer in the form has no deviations', () => {
  expect(deviations(GOOD)).toEqual([]);
  expect(deviations(GOOD.replace('Befund:', '**Befund:**'))).toEqual([]);
  expect(deviations(GOOD.replace('Befund:', '### Befund'))).toEqual([]);
});

test('the gate answer without finding and step is caught', () => {
  expect(deviations(G2)).toEqual(expect.arrayContaining(['finding_missing', 'step_missing']));
});

test('order, several steps and length are caught; the go list does not count', () => {
  const reordered = ['Nächster Schritt: Drück „Suchen“.', 'Befund: Die Liste ist leer.'].join('\n');
  expect(deviations(reordered)).toEqual(expect.arrayContaining(['finding_not_first', 'order']));
  const two = `${GOOD}\n1. Drück „Suchen“.\n2. Öffne den Eintrag.`;
  expect(deviations(two)).toContain('steps');
  const long = GOOD.replace('Status bestätigt', `${'Wort '.repeat(120)}Status bestätigt`);
  expect(deviations(long)).toContain('words');
  const withGo = `${GOOD}\n${Array.from({ length: 30 }, (_, i) => `✅ Kriterium ${i} ist erfüllt und belegt durch den Fall.`).join('\n')}`;
  expect(deviations(withGo)).toEqual([]);
});

test('a deviating answer gets one repair with the concrete deviations', async () => {
  llm.generateText.mockResolvedValue(GOOD);
  const text = `Einordnung: ${GOOD.split('\n')[4].slice(12)}\n\n${GOOD}`;
  const reply = await checkScreenAnswer({ responseText: text }, { tenantId: 't' });
  expect(llm.generateText).toHaveBeenCalledTimes(1);
  expect(String(llm.generateText.mock.calls[0][0])).toContain('Die Antwort beginnt nicht mit');
  expect(reply.responseText).toBe(GOOD);
  expect(reply.metadata.screenForm).toMatchObject({ action: 'repaired', remaining: [] });
});

test('a repaired finding may take its values from the screen, not from anywhere else', async () => {
  llm.generateText.mockResolvedValue(GOOD);
  const accepted = await checkScreenAnswer({ responseText: G2 }, { sources: [SCREEN] });
  expect(accepted.metadata.screenForm.action).toBe('repaired');
  expect(String(llm.generateText.mock.calls[0][0])).toContain('0000000000011');
  const rejected = await checkScreenAnswer({ responseText: G2 }, { sources: [] });
  expect(rejected.metadata.screenForm.action).toBe('shortened');
});

test('a repair with a new value or still deviating is replaced by the shortened form', async () => {
  for (const repaired of [`${GOOD}\n\nFrist: 31.12.2026.`, G2]) {
    llm.generateText.mockResolvedValue(repaired);
    const long = GOOD.replace(
      'Status bestätigt',
      `${'Der Eintrag zeigt einen Wert. '.repeat(40)}Status bestätigt`
    );
    const reply = await checkScreenAnswer({ responseText: long }, {});
    expect(reply.metadata.screenForm.action).toBe('shortened');
    expect(reply.responseText.startsWith('Befund:')).toBe(true);
    expect(reply.responseText).toContain('Nächster Schritt: Stell in derselben Ansicht');
    expect(words(reply.responseText)).toBeLessThanOrEqual(120);
  }
});

test('a failed repair shortens in the form and records the parts the answer never had', async () => {
  llm.generateText.mockRejectedValue(new Error('timeout'));
  const reply = await checkScreenAnswer({ responseText: G2 }, {});
  expect(reply.metadata.screenForm.action).toBe('shortened');
  expect(reply.responseText.startsWith('Einordnung: Das Protokoll')).toBe(true);
  expect(reply.responseText).not.toContain('Übermittle');
  // No finding or step is invented; what is still missing stays recorded for the gate.
  expect(reply.metadata.screenForm.remaining).toEqual(
    expect.arrayContaining(['finding_missing', 'step_missing'])
  );
});

test('the shortened form takes the first step and keeps the go list', () => {
  const text = `${GOOD}\n1. Drück „Suchen“.\n2. Öffne den Eintrag.\n✅ Bestand geprüft`;
  const shortened = shortenedForm(text);
  expect(shortened).toContain('✅ Bestand geprüft');
  expect(deviations(shortened)).not.toContain('steps');
});

test('a reply with a draft is left as it is', async () => {
  const reply = await checkScreenAnswer({ responseText: G2, draft: 'Guten Tag' }, {});
  expect(reply.responseText).toBe(G2);
  expect(llm.generateText).not.toHaveBeenCalled();
});

test('the transcript records the deviation codes, no text', () => {
  const { transcriptOf } = require('../src/turn-transcript');
  const doc = transcriptOf({
    p: { tenantId: 't', actorId: 'a', roles: [] },
    envelope: { userRequest: 'Bild', channel: 'open-webui', conversationId: 'c' },
    response: {
      responseText: GOOD,
      metadata: {
        screenForm: { deviations: ['finding_missing'], action: 'repaired', remaining: [] },
      },
    },
    at: '2027-01-01T00:00:00.000Z',
    id: 'tt:t:2',
    retentionDays: 14,
  });
  expect(doc.screenForm).toEqual({
    deviations: ['finding_missing'],
    action: 'repaired',
    remaining: [],
  });
});

// Through the turn: a picture uploaded into the chat is a shown screen, and the post-check runs on
// the answer to it (gate G2: the form was in the prompt, nothing checked the answer).
test('a chat image upload gets the screen post-check in the turn', async () => {
  jest.resetModules();
  jest.doMock('../src/workbench-case-state', () => require('./helpers/workbench-case-state-stub'));
  jest.doMock('../src/llm-client', () => ({
    generateChat: jest.fn(),
    generateStructured: jest.fn(),
    generateText: jest.fn(),
  }));
  const freshLlm = require('../src/llm-client');
  const policy = require('../src/file-channel-policy');
  const { createCaseBroker } = require('./helpers/case-linking-broker');
  const environment = await createCaseBroker();
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(32),
  ]);
  const stored = policy.validateFile({ name: 'image.png', contentBase64: png.toString('base64') });
  const file = { ...stored, fileId: 'f'.repeat(64) };
  environment.broker.createService({
    name: 'files',
    actions: {
      read: () => ({
        name: 'image.png',
        id: file.fileId,
        text: SCREEN,
        original: { fileId: file.fileId, mimeType: file.mimeType },
        reference: policy.reference(file),
      }),
    },
  });
  freshLlm.generateStructured.mockResolvedValue({
    concern: 'Übertragung prüfen',
    situation: 'Die Person zeigt ein Übertragungsprotokoll.',
    participants: [],
    identifiers: [],
    deadlines: [],
    hypotheses: [],
    missingInformation: [],
    requestedAction: { description: 'Prüfen', externalEffect: false, draftRequested: false },
    turnKind: 'work',
    retrievalTerms: [],
    dataNeeds: '',
    outputKind: 'analysis',
    analysisRequest: { asked: false, basis: '', questions: [] },
  });
  freshLlm.generateText.mockImplementation(async (prompt) =>
    String(prompt).includes('Abweichungen:')
      ? GOOD
      : JSON.stringify({
          expectation: [],
          interpretation: [
            {
              text: 'Einordnung: Das Protokoll zeigt den positiven Status.',
              origin: 'model',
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
  // The tenant runs the conversation core, as the gate tenant does: uploads are evidence of the
  // regular answer, not a document answer of their own.
  process.env.WORKBENCH_CONVERSATION_CORE = 'synthetic';
  await environment.broker.start();
  try {
    const result = await environment.call(
      'workbench.chat',
      {
        channel: 'open-webui',
        conversationId: 'synthetic-screen-upload',
        message: 'Synthetisch: Folgend das Übertragungsprotokoll.',
        fileRefs: [{ fileId: file.fileId }],
      },
      {
        tenantId: 'synthetic',
        authUser: {
          tenantId: 'synthetic',
          userId: 'person',
          roles: ['ROLE_USER'],
          scope: 'read-only',
          sensitivityFlags: [],
        },
      }
    );
    const prompts = freshLlm.generateText.mock.calls.map((call) => String(call[0]));
    // The turn's answer is the repaired form, without appended case blocks or storage note.
    expect(String(result.responseText).startsWith('Befund:')).toBe(true);
    expect(String(result.responseText)).not.toContain('als Beleg dieses Falls gespeichert');
    expect(String(result.responseText)).not.toContain('Wiedervorlage vorgeschlagen');
    expect(prompts.some((prompt) => prompt.includes('Befund: was die Ansicht'))).toBe(true);
    expect(prompts.some((prompt) => prompt.includes('Abweichungen:'))).toBe(true);
  } finally {
    delete process.env.WORKBENCH_CONVERSATION_CORE;
    await environment.cleanup();
  }
});
