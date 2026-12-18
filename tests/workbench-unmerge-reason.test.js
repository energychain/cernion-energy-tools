'use strict';

const { unmergeCommand } = require('../src/workbench-case-continuation');
const { createCaseState } = require('../src/case-state');

// An in-memory stand-in for the conversation database (get/put with 404).
function memoryDb() {
  const docs = new Map();
  return {
    async get(id) {
      if (!docs.has(id)) throw Object.assign(new Error('missing'), { status: 404 });
      return structuredClone(docs.get(id));
    },
    async put(doc) {
      docs.set(doc._id, structuredClone(doc));
      return { ok: true };
    },
  };
}

// RFP FR-COR-004: a separation in the chat states its reason; without one CET asks first. What was
// added after the merge is assigned by the person before the separation (UAT COR-004 edge case).
function setup({ targetCaseTurn, caseState = createCaseState() } = {}) {
  const states = new Map([['target-1', caseState]]);
  const router = {
    loadCase: async (p, id) => ({
      cetCaseId: id,
      mergedCases: [{ cetCaseId: 'src-1', ...(targetCaseTurn != null ? { targetCaseTurn } : {}) }],
    }),
    // The router summary carries no case number (prod, UAT COR-004 2026-12-17).
    readCaseSummary: async () => ({}),
  };
  const service = {
    conversationsDb: memoryDb(),
    store: {
      resolveConversation: async () => ({ cetCaseId: 'target-1' }),
      caseDisplayRef: async ({ caseId }) => (caseId === 'src-1' ? 'F-7' : 'F-8'),
      getCaseState: async ({ caseId }) => states.get(caseId) || null,
      saveCaseState: async ({ caseId, caseState: next }) => states.set(caseId, next),
    },
    broker: { getLocalService: () => router },
  };
  return { service, states };
}

describe('separating a merged case in the chat', () => {
  const p = { tenantId: 't1' };
  const envelope = { channel: 'openwebui', conversationId: 'c1' };
  const restored = () => ({
    call: jest.fn(async () => ({ restored: 'src-1', cetCaseId: 'target-1' })),
  });

  test('without a reason it asks and separates nothing', async () => {
    const { service } = setup();
    const ctx = { call: jest.fn() };
    const result = await unmergeCommand(service, ctx, p, envelope, {}, { action: 'case_unmerge' });
    expect(ctx.call).not.toHaveBeenCalled();
    expect(result.responseText).toContain('Aus welchem Grund soll ich F-7 wieder abtrennen?');
  });

  test('with a reason it separates and passes the reason on', async () => {
    const { service } = setup({ targetCaseTurn: 0 });
    const ctx = restored();
    const result = await unmergeCommand(
      service,
      ctx,
      p,
      envelope,
      {},
      { action: 'case_unmerge', reason: 'Verschiedene Lieferstellen' }
    );
    expect(ctx.call).toHaveBeenCalledWith(
      'domain-router.cases.unmergeConfirmed',
      expect.objectContaining({ confirmed: true, reason: 'Verschiedene Lieferstellen' }),
      { meta: {} }
    );
    expect(result.responseText).toContain('F-7 ist wieder ein eigenständiger');
  });

  test('a note added after the merge is assigned by the person before the separation', async () => {
    const caseState = {
      ...createCaseState(),
      turn: 3,
      evidence: [
        { id: 'E1', content: 'Reklamation', turn: 1 },
        { id: 'E2', content: 'Lieferant bestätigt Zusammenhang', turn: 3 },
      ],
    };
    const { service, states } = setup({ targetCaseTurn: 2, caseState });
    const ctx = restored();
    const asked = await unmergeCommand(
      service,
      ctx,
      p,
      envelope,
      {},
      { action: 'case_unmerge', reason: 'Eigener Vorgang' }
    );
    expect(ctx.call).not.toHaveBeenCalled();
    expect(asked.responseText).toContain('1. Notiz/Beleg: Lieferant bestätigt Zusammenhang');
    expect(asked.responseText).toContain('bei F-8 bleiben, zu F-7 wechseln oder in beide Fälle');

    // The answer names no reason again; the pending separation keeps it.
    const done = await unmergeCommand(
      service,
      ctx,
      p,
      envelope,
      {},
      { action: 'case_unmerge', reason: '', assignments: [{ item: 1, to: 'both' }] }
    );
    expect(ctx.call).toHaveBeenCalledWith(
      'domain-router.cases.unmergeConfirmed',
      expect.objectContaining({
        sourceCaseId: 'src-1',
        reason: 'Eigener Vorgang',
        assignment: [{ kind: 'evidence', id: 'E2', to: 'both' }],
      }),
      { meta: {} }
    );
    expect(done.responseText).toContain('in F-7 übernommen; nichts ist gelöscht');
    expect(states.get('src-1').evidence[0]).toMatchObject({
      content: 'Lieferant bestätigt Zusammenhang',
      copiedFrom: { case: 'F-8', id: 'E2' },
    });
    expect(states.get('target-1').evidence).toHaveLength(2);
  });

  test('a merge from before the merge turn was recorded keeps its material and says so', async () => {
    const { service } = setup();
    const result = await unmergeCommand(
      service,
      restored(),
      p,
      envelope,
      {},
      { action: 'case_unmerge', reason: 'Eigener Vorgang' }
    );
    expect(result.responseText).toContain('bleibt bei F-8');
  });
});
