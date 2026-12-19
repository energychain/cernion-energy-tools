'use strict';

const { validateArtifact } = require('../src/workbench-artifact');

// T5 validation 19.12. (synthetic): an ordered internal analysis quoted the attached files and the
// copy check removed whole parts; the deliverable fell back although it was what was asked for.
const passage =
  'SYN-D01 Organigramm; SYN-D02 Maßnahmenliste; SYN-D03 Projektsteckbrief; SYN-D04 Key User; ' +
  'SYN-D05 Einsatzplan; SYN-D06 Prozessbeschreibung Zählerwechsel; SYN-D07 Zuständigkeiten Messwesen.';
const evidence = [{ evidenceId: 'E1', value: passage }];
const claim = (text) => ({
  text,
  origin: 'input',
  supported: 'model',
  completedAction: false,
  specific: false,
  evidenceIds: [],
});
const options = () => ({
  evidence,
  answerEvidence: evidence,
  unresolved: [],
  counts: new Map(),
  normalizeCondition: (value) => value || '',
});
const request = (part) => ({
  requested: true,
  kind: 'internal',
  subjects: [],
  forbiddenTerms: [],
  parts: [{ title: 'Dateiliste', sections: [], columns: [], layout: 'paragraphs', ...part }],
});

test('an ordered internal part may reproduce the attached material', () => {
  const parsed = { artifact: [{ title: 'Dateiliste', content: [claim(passage)] }] };
  expect(() =>
    validateArtifact(parsed, request({ audience: 'internal' }), options())
  ).not.toThrow();
  expect(parsed.artifact[0].content.map((item) => item.text)).toEqual([passage]);
});

test('a letter still may not copy the evidence verbatim', () => {
  const letter = `Guten Tag,\n\n${passage}\n\nMit freundlichen Grüßen`;
  const parsed = {
    artifact: [
      {
        title: 'Dateiliste',
        content: [claim('Guten Tag,'), claim(passage), claim('Mit freundlichen Grüßen')],
      },
    ],
  };
  expect(letter).toContain(passage);
  let reason = '';
  try {
    validateArtifact(parsed, request({ audience: 'external', letter: true }), options());
  } catch (error) {
    reason = error.fallbackReason;
  }
  expect(reason).toBe('artifact_filtered');
});
