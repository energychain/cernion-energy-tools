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
