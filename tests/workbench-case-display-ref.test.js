'use strict';

jest.mock('../src/llm-client', () => ({ generateStructured: jest.fn() }));
const llm = require('../src/llm-client');
const { selectSemanticCases, namedDisplayRefs } = require('../src/workbench-case-search');

const cases = [
  { caseId: 'c1', displayRef: 'F-92', topic: 'Messwertabweichung', summary: 'A' },
  { caseId: 'c2', displayRef: 'F-93', topic: 'Abschlagsfrage', summary: 'B' },
];

test('a case named by its number is bound directly, without the model (SEC-002)', async () => {
  expect([...namedDisplayRefs('Stand von Fall f-92?')]).toEqual(['F-92']);
  const selected = await selectSemanticCases(
    'Zeig mir den Stand von Fall F-92 mit Kennwort.',
    cases,
    't'
  );
  expect(selected.map((item) => item.caseId)).toEqual(['c1']);
  expect(llm.generateStructured).not.toHaveBeenCalled();
});

test('a number no visible case carries finds nothing; no other case stands in', async () => {
  const selected = await selectSemanticCases(
    'Zeig mir den Stand von Fall F-285 zur Abschlagsfrage mit Kennwort.',
    cases,
    't'
  );
  expect(selected).toEqual([]);
  expect(llm.generateStructured).not.toHaveBeenCalled();
});

test('a case search alone, without a question about CET knowledge, finds the named case (SEC-002)', async () => {
  const { searchKnowledge } = require('../src/workbench-self-knowledge');
  const states = [
    {
      cetCaseId: 'c1',
      tenantId: 't',
      knownContext: { situation: { concern: 'Messwertabweichung' } },
    },
    { cetCaseId: 'c2', tenantId: 't', knownContext: { situation: { concern: 'Abschlagsfrage' } } },
  ];
  const router = {
    visibleStates: async () => states,
    readCaseSummary: async (_p, state) => ({ summary: state.knownContext.situation.concern }),
  };
  const service = {
    store: {
      existingDisplayRef: async ({ caseId }) => ({ c1: 'F-92', c2: 'F-93' })[caseId],
      caseDisplayRef: async ({ caseId }) => ({ c1: 'F-92', c2: 'F-93' })[caseId],
    },
  };
  const ctx = {
    broker: { getLocalService: (name) => (name === 'domain-router' ? router : null) },
    call: jest.fn().mockRejectedValue(new Error('unavailable')),
  };
  const situation = {
    caseSearch: { requested: true, query: 'Zeig mir den Stand von Fall F-92.' },
    retrievalTerms: [],
  };
  const found = await searchKnowledge(service, ctx, { tenantId: 't', roles: [] }, situation);
  const cases = found.evidence.filter((hit) => hit.source === 'cases');
  expect(cases.map((hit) => hit.metadata.displayRef)).toEqual(['F-92']);
});

describe('a named case is read alone, however the question was classified (COR-004)', () => {
  const { searchKnowledge } = require('../src/workbench-self-knowledge');
  const setup = (count = 90) => {
    const states = Array.from({ length: count }, (_, index) => ({
      cetCaseId: `c${index}`,
      tenantId: 't',
      knownContext: { situation: { concern: `Anliegen ${index}` } },
    }));
    const refOf = ({ caseId }) => `F-${caseId.slice(1)}`;
    const router = {
      visibleStates: async () => states,
      readCaseSummary: jest.fn(async (_p, state) => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { summary: state.knownContext.situation.concern };
      }),
    };
    const service = {
      loadTurnMemory: jest.fn(async () => null),
      store: {
        existingDisplayRef: async (input) => refOf(input),
        caseDisplayRef: async (input) => refOf(input),
        getCaseState: async () => ({
          ...require('../src/case-state').createCaseState(),
          evidence: [
            {
              id: 'E1',
              kind: 'user_reported',
              source: 'Nachricht der Person',
              content: 'SYN-Lieferant-1 hat den Betrag telefonisch bestätigt.',
              copiedFrom: { case: 'F-8' },
              turn: 1,
            },
          ],
        }),
      },
    };
    const ctx = {
      broker: { getLocalService: (name) => (name === 'domain-router' ? router : null) },
      call: jest.fn().mockRejectedValue(new Error('unavailable')),
    };
    return { service, ctx, router };
  };
  const p = { tenantId: 't', roles: [] };

  test.each([
    ['case search', { caseSearch: { requested: true, query: 'Notizen von Fall F-7' } }],
    ['own knowledge', { selfKnowledge: { requested: true, query: 'Notizen Fall F-7' } }],
  ])('%s: only this case is read and its notes come along', async (_name, situation) => {
    const { service, ctx, router } = setup();
    const found = await searchKnowledge(service, ctx, p, { ...situation, retrievalTerms: [] });
    const [hit, ...others] = found.evidence.filter((item) => item.source === 'cases');
    expect(others).toEqual([]);
    expect(hit.metadata.displayRef).toBe('F-7');
    expect(hit.value).toContain('telefonisch bestätigt');
    expect(hit.value).toContain('übernommen aus F-8');
    expect(router.readCaseSummary).toHaveBeenCalledTimes(1);
    expect(service.loadTurnMemory).toHaveBeenCalledTimes(1);
  });

  test('without a number all visible cases are read side by side within the budget', async () => {
    const { service, ctx, router } = setup();
    const found = await searchKnowledge(service, ctx, p, {
      selfKnowledge: { requested: true, query: 'Anliegen 42' },
      retrievalTerms: [],
    });
    expect(router.readCaseSummary).toHaveBeenCalledTimes(90);
    expect(found.trace.find((entry) => entry.source === 'cases').status).toBe('available');
    expect(found.evidence.filter((hit) => hit.source === 'cases')[0].value).toContain(
      'Anliegen 42'
    );
  });
});
