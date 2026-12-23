'use strict';
jest.mock('../src/workbench-case-state', () => require('./helpers/workbench-case-state-stub'));
jest.mock('../src/llm-client', () => ({
  generateChat: jest.fn(),
  generateStructured: jest.fn(),
  generateText: jest.fn(),
}));
const llm = require('../src/llm-client');

// VL-05: the main chat grades the triggers of the tenant's packages and offers to continue the
// input as a case; the explicit command starts the package case with that input.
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
  concern: 'Anfrage einordnen',
  situation: 'Eine synthetische Anfrage der Art A liegt vor.',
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
const trigger = {
  packageId: 'pkg-a',
  modelId: 'model-a',
  packageTitle: 'Paket A',
  id: 'eingang_a',
  label: 'Eingang A',
  casetype: 'fall_a',
  casetypeLabel: 'Fall A',
  inputKind: 'anfrage',
  description: 'Eine Anfrage der Art A.',
  examples: [],
};

async function run(score) {
  const { createCaseBroker } = require('./helpers/case-linking-broker');
  const environment = await createCaseBroker();
  const chatFor = jest.fn(async () => ({ content: 'Prüfliste Fall A', metadata: {} }));
  environment.broker.createService({
    name: 'packages',
    actions: {
      triggers: (ctx) => (ctx.params.tenantId === 'synthetic' ? [trigger] : []),
      chatFor: (ctx) => chatFor(ctx.params),
    },
  });
  llm.generateStructured.mockImplementation(async (schema) =>
    JSON.stringify(schema).includes('triggerMatches')
      ? {
          ...situation,
          triggerMatches: [{ id: 'pkg-a/eingang_a', score, basis: 'Anfrage' }],
        }
      : situation
  );
  llm.generateText.mockResolvedValue(
    JSON.stringify({ interpretation: [], expectation: [], nextSteps: [], draft: [] })
  );
  await environment.broker.start();
  const chat = (message) =>
    environment.call(
      'workbench.chat',
      { channel: 'open-webui', conversationId: 'synthetic-offer', message },
      meta
    );
  return { environment, chat, chatFor };
}

afterEach(() => jest.resetAllMocks());

test('a matching input gets the offer once, and the command starts the package case', async () => {
  const { environment, chat, chatFor } = await run(0.9);
  try {
    const first = await chat('Synthetisch: Hier ist eine Anfrage der Art A von Kundin X.');
    expect(first.responseText).toContain('Das ist ein Eingang der Art „Eingang A“');
    expect(first.responseText).toContain('„Als Fall bearbeiten“');
    const graded = llm.generateStructured.mock.calls.find(([schema]) =>
      JSON.stringify(schema).includes('triggerMatches')
    );
    expect(JSON.parse(graded[1]).packageTriggers[0].id).toBe('pkg-a/eingang_a');

    const second = await chat('Als Fall bearbeiten');
    expect(chatFor).toHaveBeenCalledWith(
      expect.objectContaining({
        packageId: 'pkg-a',
        tenantId: 'synthetic',
        conversationId: 'synthetic-offer',
        message: 'Synthetisch: Hier ist eine Anfrage der Art A von Kundin X.',
      })
    );
    expect(second.state).toBe('package_case_started');
    expect(second.responseText).toMatch(/^Prüfliste Fall A/);

    const third = await chat('Synthetisch: Noch eine Anfrage der Art A.');
    expect(third.responseText).not.toContain('Das ist ein Eingang der Art');
  } finally {
    await environment.cleanup();
  }
});

test('a low graded match gets no offer', async () => {
  const { environment, chat } = await run(0.3);
  try {
    const reply = await chat('Synthetisch: Was bedeutet Art A allgemein?');
    expect(reply.responseText).not.toContain('Das ist ein Eingang der Art');
    const accepted = await chat('Als Fall bearbeiten');
    expect(accepted.responseText).toContain('kein Angebot');
  } finally {
    await environment.cleanup();
  }
});
