'use strict';

const { requestTriage } = require('../src/routing-triage');
const { applyCaseUpdate, createCaseState } = require('../src/case-state');

const openCase = () =>
  applyCaseUpdate(createCaseState(), { workIntent: { object: 'Baulärm', task: 'weiterleiten' } });

afterEach(() => {
  delete process.env.CET_ROUTING_TRIAGE;
  delete process.env.CET_TRIAGE_ROLE;
});

// UAT 2026-12-24-e: the answer said "Triage an ROLE_TENANT_ADMIN übergeben".
test('the default triage role is named by its product role, never by its id', async () => {
  const call = jest.fn(async () => ({ item: { id: 'item-0' } }));
  const result = await requestTriage(
    { call },
    { tenantId: 't' },
    { caseId: 'c0', caseState: openCase() }
  );
  expect(call).toHaveBeenCalledWith(
    'hitl.create',
    expect.objectContaining({ responsibleRole: 'ROLE_TENANT_ADMIN' }),
    expect.anything()
  );
  expect(result.note).toBe(
    'Die Zuständigkeit ist offen; ich habe die Triage an Mandantenverantwortung übergeben.'
  );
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
  expect(first.note).toContain('Triage an zuständige Funktion übergeben');
  expect(first.note).not.toMatch(/ROLE_/);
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

describe('a decision assigned by the organisation model (UAT ROU-005)', () => {
  const { requestDecision } = require('../src/routing-triage');
  const { applyOrgRoute } = require('../src/org-routing');
  const resolved = {
    version: 2,
    primary: { function: 'Abrechnung', absent: true, rights: ['responsible', 'execute'] },
    acting: { function: 'Kundenservice Backoffice', as: 'deputy', rights: ['execute'] },
    deputies: [{ function: 'Kundenservice Backoffice', rights: ['execute'] }],
    competences: [{ function: 'Teamleitung Abrechnung', rights: ['decide', 'gate'] }],
    escalation: 'Teamleitung Abrechnung',
    gaps: [],
  };
  const waitingForDecision = () =>
    applyCaseUpdate(createCaseState(), {
      workIntent: { object: 'Gutschrift', task: 'Gutschrift prüfen', processFamily: 'Abrechnung' },
      // FR-EVI-003: a seen item supports the decision stage only with its validity scope.
      evidence: [
        {
          ref: 'r',
          kind: 'source_observed',
          source: 'Rechnung',
          content: 'Betrag',
          scope: 'diese Gutschrift',
        },
      ],
      decisionUpdates: [
        {
          statement: 'Gutschrift über der Befugnisgrenze freigeben',
          status: 'open',
          evidenceRefs: [],
        },
      ],
    });

  afterEach(() => delete process.env.CET_DECISION_ROLE);

  test('the decision goes to the deciding function once, as a governance item', async () => {
    process.env.CET_DECISION_ROLE = 'ROLE_PROCESS_OWNER';
    const routed = await applyOrgRoute({ call: async () => resolved }, {}, waitingForDecision());
    const call = jest.fn(async () => ({ item: { id: 'd-1' } }));
    const first = await requestDecision({ call }, {}, { caseId: 'c9', caseState: routed });
    expect(call).toHaveBeenCalledWith(
      'hitl.create',
      expect.objectContaining({
        kind: 'decision-escalation',
        governance: true,
        responsibleRole: 'ROLE_PROCESS_OWNER',
        payload: expect.objectContaining({
          caseId: 'c9',
          decidingFunctions: ['Teamleitung Abrechnung'],
          actingFunction: 'Kundenservice Backoffice',
          decisions: ['Gutschrift über der Befugnisgrenze freigeben'],
        }),
      }),
      { meta: {} }
    );
    expect(first.note).toContain('bei Teamleitung Abrechnung');
    expect(first.note).toContain('als Prüfpunkt an Prozessverantwortung übergeben');
    expect(first.note).not.toMatch(/ROLE_/);
    expect(first.caseState.decisionRequest).toMatchObject({ itemId: 'd-1' });
    await requestDecision({ call }, {}, { caseId: 'c9', caseState: first.caseState });
    expect(call).toHaveBeenCalledTimes(1);
  });

  test('the access role of the deciding function decides, not the configured one (FR-GAT-003)', async () => {
    process.env.CET_DECISION_ROLE = 'ROLE_PROCESS_OWNER';
    const withRoles = {
      ...resolved,
      competences: [
        {
          function: 'Teamleitung Abrechnung',
          rights: ['decide', 'gate'],
          accessRole: 'ROLE_TEAMLEITUNG_ABRECHNUNG',
        },
      ],
    };
    const routed = await applyOrgRoute({ call: async () => withRoles }, {}, waitingForDecision());
    const call = jest.fn(async () => ({ item: { id: 'd-2' } }));
    const result = await requestDecision({ call }, {}, { caseId: 'c9', caseState: routed });
    expect(call).toHaveBeenCalledWith(
      'hitl.create',
      expect.objectContaining({
        governance: true,
        responsibleRole: 'ROLE_TEAMLEITUNG_ABRECHNUNG',
      }),
      { meta: {} }
    );
    expect(result.caseState.decisionRequest.roles).toEqual(['ROLE_TEAMLEITUNG_ABRECHNUNG']);
  });

  test("the tenant's escalation policy travels with the decision item (FR-GAT-002)", async () => {
    const withPolicy = {
      ...resolved,
      escalationPolicy: { role: 'ROLE_UTILITY_HQ', maxLevels: 1 },
    };
    const routed = await applyOrgRoute({ call: async () => withPolicy }, {}, waitingForDecision());
    const call = jest.fn(async () => ({ item: { id: 'd-3' } }));
    await requestDecision({ call }, {}, { caseId: 'c9', caseState: routed });
    expect(call).toHaveBeenCalledWith(
      'hitl.create',
      expect.objectContaining({ escalationRole: 'ROLE_UTILITY_HQ', maxEscalations: 1 }),
      { meta: {} }
    );
  });

  test('no escalation without a deciding function in the model', async () => {
    const call = jest.fn();
    const result = await requestDecision(
      { call },
      {},
      { caseId: 'c9', caseState: waitingForDecision() }
    );
    expect(call).not.toHaveBeenCalled();
    expect(result.note).toBe('');
  });
});
