'use strict';

const { unmergeCommand } = require('../src/workbench-case-continuation');

// RFP FR-COR-004: a separation in the chat states its reason; without one CET asks first.
describe('separating a merged case in the chat', () => {
  const router = {
    loadCase: async (p, id) => ({ cetCaseId: id, mergedCases: [{ cetCaseId: 'src-1' }] }),
    // The router summary carries no case number (prod, UAT COR-004 2026-12-17).
    readCaseSummary: async () => ({}),
  };
  const service = {
    store: {
      resolveConversation: async () => ({ cetCaseId: 'target-1' }),
      caseDisplayRef: async ({ caseId }) => (caseId === 'src-1' ? 'F-7' : 'F-8'),
    },
    broker: { getLocalService: () => router },
  };
  const p = { tenantId: 't1' };
  const envelope = { channel: 'openwebui', conversationId: 'c1' };

  test('without a reason it asks and separates nothing', async () => {
    const ctx = { call: jest.fn() };
    const result = await unmergeCommand(service, ctx, p, envelope, {}, { action: 'case_unmerge' });
    expect(ctx.call).not.toHaveBeenCalled();
    expect(result.responseText).toContain('Aus welchem Grund soll ich F-7 wieder abtrennen?');
  });

  test('with a reason it separates and passes the reason on', async () => {
    const ctx = { call: jest.fn(async () => ({ restored: 'src-1', cetCaseId: 'target-1' })) };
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
});
