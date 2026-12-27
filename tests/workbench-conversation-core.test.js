'use strict';

jest.mock('../src/project-manifest-evidence', () => ({ projectManifestAnswer: jest.fn() }));
const evidence = require('../src/project-manifest-evidence');
const {
  conversationCoreEnabled,
  storedEvidence,
  wantsStoredMaterial,
} = require('../src/workbench-conversation-core');

afterEach(() => jest.clearAllMocks());

test('the switch enables all tenants or listed ones only', () => {
  expect(conversationCoreEnabled('t', {})).toBe(false);
  expect(conversationCoreEnabled('t', { WORKBENCH_CONVERSATION_CORE: 'all' })).toBe(true);
  expect(conversationCoreEnabled('t', { WORKBENCH_CONVERSATION_CORE: 'a,t' })).toBe(true);
});

test('stored material is asked for only when the understanding wants it', async () => {
  expect(wantsStoredMaterial({ contextScope: 'conversation' })).toBe(false);
  expect(wantsStoredMaterial({ selfKnowledge: { requested: true } })).toBe(true);
  const ctx = { call: jest.fn() };
  await expect(
    storedEvidence({}, ctx, { p: {}, envelope: { userRequest: 'x' }, situation: {} })
  ).resolves.toEqual([]);
  expect(evidence.projectManifestAnswer).not.toHaveBeenCalled();
});

test("another conversation's material becomes labelled evidence for the gate", async () => {
  evidence.projectManifestAnswer.mockResolvedValue({
    evidence: [
      { source: 'Akte', value: 'Eigener Bestand', metadata: {} },
      { source: 'Sitzung', value: 'Fremder Fall', metadata: { otherConversation: true } },
    ],
  });
  const result = await storedEvidence(
    { settings: {} },
    { call: jest.fn() },
    {
      p: { tenantId: 't' },
      envelope: { userRequest: 'Was wissen wir dazu?', conversationId: 'c' },
      pending: {},
      meta: {},
      situation: { selfKnowledge: { requested: true } },
    }
  );
  expect(result[0].metadata.scopeOrigin).toBeUndefined();
  expect(result[1].metadata.scopeOrigin).toBe('aus anderem Gespräch');
});

test('a failing stored-material read leaves the evidence empty', async () => {
  evidence.projectManifestAnswer.mockRejectedValue(new Error('down'));
  const logger = { warn: jest.fn() };
  await expect(
    storedEvidence(
      { logger },
      { call: jest.fn() },
      {
        p: {},
        envelope: { userRequest: 'x' },
        situation: { caseSearch: { requested: true } },
      }
    )
  ).resolves.toEqual([]);
  expect(logger.warn).toHaveBeenCalled();
});

describe('stored material within its time budget (scope phase tempo)', () => {
  const { sourceMetadata } = require('../src/workbench-retrieval');
  const { sourceFaultNote } = require('../src/turn-source-faults');
  const args = (extra = {}) => ({
    envelope: { userRequest: 'Zeig mir alle Notizen von Fall F-7.', conversationId: 'c' },
    pending: {},
    meta: {},
    situation: { caseSearch: { requested: true } },
    ...extra,
  });

  test('the budget defaults to 20 s and follows settings or the environment', () => {
    const { storedEvidenceBudgetMs } = require('../src/workbench-conversation-core');
    expect(storedEvidenceBudgetMs({}, {})).toBe(20000);
    expect(storedEvidenceBudgetMs({}, { WORKBENCH_CONVERSATION_CORE_BUDGET_MS: '7000' })).toBe(
      7000
    );
    expect(storedEvidenceBudgetMs({ settings: { conversationCore: { budgetMs: 50 } } }, {})).toBe(
      50
    );
    expect(storedEvidenceBudgetMs({}, { WORKBENCH_CONVERSATION_CORE_BUDGET_MS: 'x' })).toBe(20000);
  });

  test('the budget ends with the time the turn has left, never below one second (Tempo T1)', () => {
    const { cappedBudgetMs } = require('../src/workbench-conversation-core');
    expect(cappedBudgetMs(20000, 7000)).toBe(7000);
    expect(cappedBudgetMs(20000, 45000)).toBe(20000);
    expect(cappedBudgetMs(20000, -500)).toBe(1000);
    expect(cappedBudgetMs(20000, undefined)).toBe(20000);
  });

  test('a caller budget shorter than the configured one ends the step at the caller budget', async () => {
    evidence.projectManifestAnswer.mockImplementation(async () => new Promise(() => {}));
    const trace = [];
    const started = performance.now();
    const result = await storedEvidence(
      { settings: { conversationCore: { budgetMs: 60000 } }, logger: { warn: jest.fn() } },
      { call: jest.fn() },
      args({ trace, budgetMs: 1000 })
    );
    expect(performance.now() - started).toBeLessThan(3000);
    expect(result).toEqual([]);
    expect(trace).toEqual([
      expect.objectContaining({ source: 'stored-material', status: 'timeout' }),
    ]);
  });

  test('an exhausted budget is a timeout fault of the source, never an empty finding', async () => {
    let lateLap = null;
    evidence.projectManifestAnswer.mockImplementation(async (_ctx, _question, options) => {
      lateLap = options.laps(performance.now());
      // Never settles within the budget.
      return new Promise(() => {});
    });
    const trace = [];
    const phaseTimes = {};
    const logger = { warn: jest.fn() };
    const started = performance.now();
    const result = await storedEvidence(
      { settings: { conversationCore: { budgetMs: 30 } }, logger },
      { call: jest.fn() },
      args({
        trace,
        laps: () => (name) => {
          phaseTimes[name] = (phaseTimes[name] || 0) + 1;
        },
      })
    );
    expect(performance.now() - started).toBeLessThan(2000);
    expect(result).toEqual([]);
    expect(trace).toEqual([
      expect.objectContaining({ source: 'stored-material', called: true, status: 'timeout' }),
    ]);
    // The answer names the source as not usable (same note as the self-knowledge sources).
    const note = sourceFaultNote(sourceMetadata(trace), { requestId: 'request-123' });
    expect(note.faults).toEqual([{ name: 'stored-material', status: 'timeout' }]);
    expect(note.text).toContain('Abgelegtes Material (Zeitbudget überschritten)');
    // A step still running after the budget writes no laps of this turn any more.
    lateLap('scopeCoreReadMs');
    expect(phaseTimes).toEqual({});
  });

  test('sub-laps of the step reach the turn and a failure stays silent as before', async () => {
    evidence.projectManifestAnswer.mockImplementation(async (_ctx, _question, options) => {
      const lap = options.laps(performance.now());
      lap('scopeCoreCandidatesMs');
      lap('scopeCoreReadMs');
      return { evidence: [{ source: 'Akte', value: 'Bestand', metadata: {} }] };
    });
    const trace = [];
    const phaseTimes = {};
    const result = await storedEvidence(
      { settings: {} },
      { call: jest.fn() },
      args({
        trace,
        laps: (start) => (name) => {
          phaseTimes[name] = Math.round(performance.now() - start);
        },
      })
    );
    expect(result).toHaveLength(1);
    expect(Object.keys(phaseTimes)).toEqual(['scopeCoreCandidatesMs', 'scopeCoreReadMs']);
    expect(trace).toEqual([]);
  });
});
