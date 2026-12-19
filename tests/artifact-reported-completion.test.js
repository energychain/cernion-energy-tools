'use strict';

const { validateArtifact } = require('../src/workbench-artifact');
const { filterAnswer } = require('../src/workbench-answer-filter');

// T5 validation 19.12. after #265 (synthetic): an ordered analysis reported what the meeting
// minutes record as done, citing them; the completed-action check accepted only paragraphs
// contained word for word in the evidence, removed all 15 and the deliverable fell back.
const minutes =
  'SYN-D10 Protokoll Jour fixe November: Die Schulung SYN-ERP für das Messwesen wurde am 12.11. durchgeführt.';
const evidence = [{ evidenceId: 'E1', value: minutes }];
const reported = (text, ids = ['E1']) => ({
  text,
  origin: 'evidence',
  supported: 'evidence',
  completedAction: true,
  specific: true,
  evidenceIds: ids,
});
const options = () => ({
  evidence,
  answerEvidence: evidence,
  unresolved: [],
  counts: new Map(),
  normalizeCondition: (value) => value || '',
  message: 'Analysiere die Unterlagen.',
});
const request = (part) => ({
  requested: true,
  kind: 'internal',
  subjects: [],
  forbiddenTerms: [],
  parts: [{ title: 'Umsetzungsstand', sections: [], columns: [], layout: 'paragraphs', ...part }],
});
const text = 'Laut Protokoll vom November ist die SYN-ERP-Schulung für das Messwesen erfolgt.';

test('an ordered analysis may report a completed step its cited evidence records', () => {
  const parsed = { artifact: [{ title: 'Umsetzungsstand', content: [reported(text)] }] };
  expect(() =>
    validateArtifact(parsed, request({ audience: 'internal' }), options())
  ).not.toThrow();
  expect(parsed.artifact[0].content.map((item) => item.text)).toEqual([text]);
});

test('without existing evidence, or in a letter, the completed step is still removed', () => {
  const unknown = { artifact: [{ title: 'Umsetzungsstand', content: [reported(text, ['E9'])] }] };
  expect(() => validateArtifact(unknown, request({ audience: 'internal' }), options())).toThrow(
    expect.objectContaining({ fallbackReason: 'artifact_filtered' })
  );
  const letter = { artifact: [{ title: 'Umsetzungsstand', content: [reported(text)] }] };
  expect(() =>
    validateArtifact(letter, request({ audience: 'external', letter: true }), options())
  ).toThrow(expect.objectContaining({ fallbackReason: 'artifact_filtered' }));
});

test('a chat claim keeps the word-for-word condition', () => {
  const parsed = { interpretation: [reported(text)] };
  filterAnswer(parsed, { ...options(), requestedOutput: false });
  expect(parsed.interpretation).toEqual([]);
});
