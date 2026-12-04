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
