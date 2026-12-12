'use strict';
// A chat turn with a delivered skill (#176): the skill index proposes it, the fast model picks
// it, the answer model receives its procedure with the rules, the answer names it, and the
// activation is announced once. Real skill store and index (no Qdrant, no embeddings), stubbed
// models. Synthetic skill and conversation.
jest.mock('../src/workbench-case-state', () => require('./helpers/workbench-case-state-stub'));
jest.mock('../src/llm-client', () => ({
  generateChat: jest.fn(),
  generateStructured: jest.fn(),
  generateText: jest.fn(),
}));
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
const ADMIN = { apiToken: { id: 'admin-1', tenantId: 'platform', roles: ['ROLE_ADMIN'] } };

const SKILL = [
  '---',
  'name: demo-turn-skill',
  'description: >-',
  '  Guides the clarification of a missing synthetic reading for a billing period. Use when a',
  '  reading is missing or disputed.',
  'metadata:',
  "  version: '1'",
  "  cet-valid-from: '2026-01-01'",
  '---',
  '',
  '## Procedure',
  '',
  '1. Synthetic step one: ask the source system again.',
  '2. Synthetic step two: escalate after five working days.',
  '',
].join('\n');

const UNDERSTANDING = {
  concern: 'Synthetic missing reading for a billing period',
  situation: 'A reading for the billing period is missing.',
  participants: [],
  identifiers: [],
  deadlines: [],
  hypotheses: [],
  missingInformation: [],
  requestedAction: { description: 'Vorgehen klären', externalEffect: false, draftRequested: false },
  turnKind: 'work',
  retrievalTerms: [],
  dataNeeds: '',
  outputKind: 'answer',
};

describe('skills in a chat turn', () => {
  let dir;
  const activations = [];
  const env = { ...process.env };

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-skills-turn-'));
    Object.assign(process.env, {
      SKILLS_DB_PATH: path.join(dir, 'skills'),
      SKILLS_INDEX_DB_PATH: path.join(dir, 'index'),
      SKILLS_INDEX_EMBEDDINGS: 'off',
    });
    delete process.env.SKILLS_QDRANT_URL;
  });
  afterAll(() => {
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the selected skill reaches the answer, is named and announced once', async () => {
    const { createCaseBroker } = require('./helpers/case-linking-broker');
    const environment = await createCaseBroker();
    environment.broker.createService(require('../services/skills.service'));
    environment.broker.createService(require('../services/skill-index.service'));
    environment.broker.createService({
      name: 'skills-activation-listener',
      events: {
        'skills.activated'(ctx) {
          activations.push(ctx.params);
        },
      },
    });
    llm.generateStructured.mockImplementation(async (_schema, _prompt, options = {}) =>
      options.phase === 'skill_selection'
        ? { selected: [{ name: 'demo-turn-skill', reason: 'fits the missing reading' }] }
        : UNDERSTANDING
    );
    llm.generateText.mockResolvedValue(
      JSON.stringify({
        interpretation: [{ text: 'Frage die Quelle erneut an und eskaliere nach fünf Tagen.' }],
        expectation: [],
        nextSteps: [],
        draft: [],
      })
    );
    await environment.broker.start();
    try {
      await environment.broker.call(
        'skills.putGlobal',
        { name: 'demo-turn-skill', skill: SKILL },
        { meta: { ...ADMIN } }
      );
      await new Promise((resolve) => setTimeout(resolve, 50));

      const result = await environment.call(
        'workbench.chat',
        {
          channel: 'open-webui',
          conversationId: 'synthetic-skills',
          message: 'Synthetisch: Für die Abrechnungsperiode fehlt ein reading. Wie gehe ich vor?',
        },
        meta
      );

      const selection = llm.generateStructured.mock.calls.find(
        ([, , options]) => options?.phase === 'skill_selection'
      );
      expect(selection).toBeTruthy();
      expect(JSON.parse(selection[1]).candidates.map((c) => c.name)).toEqual(['demo-turn-skill']);

      const answerPrompts = JSON.stringify(llm.generateText.mock.calls);
      expect(answerPrompts).toContain('demo-turn-skill');
      expect(answerPrompts).toContain('Synthetic step two: escalate after five working days.');
      expect(answerPrompts).toContain('kein Beleg für den einzelnen Fall');

      const text = JSON.stringify(result);
      expect(text).toContain('Genutzter Skill: demo-turn-skill v1 (Skill dieser Instanz)');
      expect(activations).toEqual([
        expect.objectContaining({
          scope: 'global',
          name: 'demo-turn-skill',
          version: 1,
          forTenantId: 'synthetic',
          conversationId: 'synthetic-skills',
        }),
      ]);
    } finally {
      await environment.cleanup();
    }
  });
});
