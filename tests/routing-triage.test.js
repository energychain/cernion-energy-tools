'use strict';

const { requestTriage } = require('../src/routing-triage');
const { applyCaseUpdate, createCaseState } = require('../src/case-state');

const openCase = () =>
  applyCaseUpdate(createCaseState(), { workIntent: { object: 'Baulärm', task: 'weiterleiten' } });

afterEach(() => {
  delete process.env.CET_ROUTING_TRIAGE;
  delete process.env.CET_TRIAGE_ROLE;
});

test('an open responsibility goes to human triage once per case (FR-ROU-003/004)', async () => {
  process.env.CET_TRIAGE_ROLE = 'ROLE_TRIAGE';
  const call = jest.fn(async () => ({ item: { id: 'item-1' } }));
  const first = await requestTriage(
    { call },
    { tenantId: 't' },
    { caseId: 'c1', caseState: openCase() }
  );
  expect(call).toHaveBeenCalledWith(
    'hitl.create',
    expect.objectContaining({
      kind: 'routing-triage',
      governance: true,
      responsibleRole: 'ROLE_TRIAGE',
      payload: expect.objectContaining({ caseId: 'c1', reason: 'Keine zuständige Stelle benannt' }),
    }),
    { meta: { tenantId: 't' } }
  );
  expect(first.caseState.triageRequest).toMatchObject({ itemId: 'item-1', role: 'ROLE_TRIAGE' });
  expect(first.note).toContain('Triage an ROLE_TRIAGE übergeben');
  const second = await requestTriage({ call }, {}, { caseId: 'c1', caseState: first.caseState });
  expect(call).toHaveBeenCalledTimes(1);
  expect(second.note).toBe('');
});

test('no triage with a named route, without a case, or when switched off', async () => {
  const call = jest.fn();
  const named = applyCaseUpdate(createCaseState(), {
    workIntent: { object: 'x', task: 'y', primaryRoute: 'Netzbetrieb' },
  });
  expect((await requestTriage({ call }, {}, { caseId: 'c', caseState: named })).note).toBe('');
  expect((await requestTriage({ call }, {}, { caseState: openCase() })).note).toBe('');
  process.env.CET_ROUTING_TRIAGE = 'off';
  expect((await requestTriage({ call }, {}, { caseId: 'c', caseState: openCase() })).note).toBe('');
  expect(call).not.toHaveBeenCalled();
});
