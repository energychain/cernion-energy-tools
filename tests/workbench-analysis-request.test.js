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

// BM-004 T2: "korrigiere deine Antwort … kompakte Endfassung" without new sub-questions.
test('a review of the previous analysis keeps its frame and sub-questions', async () => {
  const { createCaseBroker } = require('./helpers/case-linking-broker');
  const environment = await createCaseBroker();
  const base = {
    concern: 'Vorgang rekonstruieren',
    situation: 'Ein Teilvorgang ist negativ beendet, der Endzustand zeigt das Gegenteil.',
    participants: [],
    identifiers: [],
    deadlines: [],
    hypotheses: [],
    missingInformation: [],
    requestedAction: { description: 'Analysieren', externalEffect: false, draftRequested: false },
    retrievalTerms: [],
    dataNeeds: '',
    outputKind: 'analysis',
  };
  llm.generateStructured.mockResolvedValue({
    ...base,
    turnKind: 'work',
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
    const chat = (message) =>
      environment.call(
        'workbench.chat',
        { channel: 'open-webui', conversationId: 'synthetic-review', message },
        meta
      );
    await chat('Synthetisch: Bitte kläre 1. Was ist belegt? 2. Welche Prüfungen sind nötig?');
    llm.generateStructured.mockResolvedValue({
      ...base,
      turnKind: 'review',
      analysisRequest: { asked: false, basis: '', questions: [] },
    });
    jest.clearAllMocks();
    llm.generateText.mockResolvedValue(
      JSON.stringify({ interpretation: [], expectation: [], nextSteps: [], draft: [] })
    );
    await chat('Synthetisch: Korrigiere deine Antwort und liefere eine kompakte Endfassung.');
    const prompts = JSON.stringify([
      ...llm.generateText.mock.calls,
      ...llm.generateStructured.mock.calls,
      ...llm.generateChat.mock.calls,
    ]);
    expect(prompts).toContain('Fachliches Zwischenurteil');
    expect(prompts).toContain('Grenzen der Aussage');
    expect(prompts).toContain('jede der 2 Teilfragen');
  } finally {
    await environment.cleanup();
  }
});

// Practice replay on 2026-12-14: four numbered asks, outputKind analysis, analysisRequest not set.
test('a work turn classified as analysis reaches the micro-agents as an analysis', async () => {
  jest.resetModules();
  jest.doMock('../src/workbench-case-state', () => require('./helpers/workbench-case-state-stub'));
  const runMicroAgents = jest.fn(async () => ({ evidence: [], findings: [], trace: [] }));
  jest.doMock('../src/micro-agents/orchestrator', () => ({
    microAgentsEnabled: () => true,
    runMicroAgents,
  }));
  const freshLlm = require('../src/llm-client');
  freshLlm.generateStructured.mockResolvedValue({
    concern: 'Rechnungen bleiben aus',
    situation: 'Zwei Monatsrechnungen fehlen.',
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
  freshLlm.generateText.mockResolvedValue(
    JSON.stringify({ interpretation: [], expectation: [], nextSteps: [], draft: [] })
  );
  const { createCaseBroker } = require('./helpers/case-linking-broker');
  const environment = await createCaseBroker();
  await environment.broker.start();
  try {
    await environment.call(
      'workbench.chat',
      {
        channel: 'open-webui',
        conversationId: 'synthetic-billing',
        message: 'Synthetisch: Bitte 1) trenne Tatsachen 2) nenne Prüfungen.',
      },
      meta
    );
    expect(runMicroAgents).toHaveBeenCalledWith(expect.objectContaining({ analysis: true }));
  } finally {
    await environment.cleanup();
  }
});
