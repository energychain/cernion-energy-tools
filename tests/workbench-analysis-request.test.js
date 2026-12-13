'use strict';
jest.mock('../src/workbench-case-state', () => require('./helpers/workbench-case-state-stub'));
jest.mock('../src/llm-client', () => ({
  generateChat: jest.fn(),
  generateStructured: jest.fn(),
  generateText: jest.fn(),
}));
const llm = require('../src/llm-client');

const meta = {
  tenantId: 'synthetic',
  authUser: {
    tenantId: 'synthetic',
    userId: 'person',
    roles: ['ROLE_USER'],
    scope: 'read-only',
    sensitivityFlags: [],
  },
};

// Practical-use requirement 2026-12-09: the analysis frame reaches the answer generation.
test('a multi-part analysis assignment asks the answer for the compact analysis frame', async () => {
  const { createCaseBroker } = require('./helpers/case-linking-broker');
  const environment = await createCaseBroker();
  llm.generateStructured.mockResolvedValue({
    concern: 'Vorgang rekonstruieren',
    situation: 'Ein Teilvorgang ist negativ beendet, der Endzustand zeigt das Gegenteil.',
    participants: [],
    identifiers: [],
    deadlines: [],
    hypotheses: [],
    missingInformation: [],
    requestedAction: { description: 'Analysieren', externalEffect: false, draftRequested: false },
    turnKind: 'work',
    retrievalTerms: [],
    dataNeeds: '',
    outputKind: 'analysis',
    analysisRequest: {
      asked: true,
      basis: 'Bitte kläre',
      questions: ['Was ist tatsächlich belegt?', 'Welche Prüfungen sind als Nächstes nötig?'],
    },
  });
  llm.generateText.mockResolvedValue(
    JSON.stringify({ interpretation: [], expectation: [], nextSteps: [], draft: [] })
  );
  await environment.broker.start();
  try {
    await environment.call(
      'workbench.chat',
      {
        channel: 'open-webui',
        conversationId: 'synthetic-analysis',
        message: 'Synthetisch: Bitte kläre 1. Was ist belegt? 2. Welche Prüfungen sind nötig?',
      },
      meta
    );
    const prompts = JSON.stringify([
      ...llm.generateText.mock.calls,
      ...llm.generateStructured.mock.calls,
      ...llm.generateChat.mock.calls,
    ]);
    for (const section of [
      'Fachliches Zwischenurteil',
      'Antworten auf die Teilfragen',
      'Grenzen der Aussage',
    ])
      expect(prompts).toContain(section);
    expect(prompts).toContain('jede der 2 Teilfragen');
  } finally {
    await environment.cleanup();
  }
});
