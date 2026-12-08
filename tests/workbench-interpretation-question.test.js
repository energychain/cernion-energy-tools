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
const situation = {
  concern: 'Eingangsmail einordnen',
  situation: 'Betreff nennt eine Klärung, der Text eine abgelehnte Nachricht.',
  participants: [],
  identifiers: [],
  deadlines: [],
  hypotheses: [],
  missingInformation: [],
  requestedAction: { description: 'Einordnen', externalEffect: false, draftRequested: false },
  turnKind: 'work',
  retrievalTerms: [],
  dataNeeds: '',
  outputKind: 'analysis',
};

// RFP AI-008: asked what a matter is about and how certain that is, the answer is asked for the
// main reading, ranked alternatives, the uncertainty in words, the separating context and a safe step.
test('an interpretation question asks the answer for reading, alternatives and certainty', async () => {
  const { createCaseBroker } = require('./helpers/case-linking-broker');
  const environment = await createCaseBroker();
  llm.generateStructured.mockResolvedValue({
    ...situation,
    interpretationQuestion: {
      asked: true,
      basis: 'Worum geht es hier, und wie sicher bist du dir?',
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
        conversationId: 'synthetic-reading',
        message: 'Synthetisch: Worum geht es hier, und wie sicher bist du dir?',
      },
      meta
    );
    const prompts = JSON.stringify([
      ...llm.generateText.mock.calls,
      ...llm.generateStructured.mock.calls,
      ...llm.generateChat.mock.calls,
    ]);
    for (const section of ['Einordnung', 'Alternativen', 'Wie sicher', 'Fehlender Kontext'])
      expect(prompts).toContain(section);
    expect(prompts).toContain('nach Plausibilität geordnet');
  } finally {
    await environment.cleanup();
  }
});
