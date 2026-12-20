'use strict';

const { validateArtifact } = require('../src/workbench-artifact');

// T5 validation after #270 (synthetic): every one of eight ordered parts, the file list
// included, had to name every subject of the request; three repairs ran into the time budget.
const evidence = [{ evidenceId: 'E1', value: 'SYN-D14 Risikoliste und SYN-D05 Einsatzplan.' }];
const options = () => ({
  evidence,
  answerEvidence: evidence,
  unresolved: [],
  counts: new Map(),
  normalizeCondition: (value) => value || '',
  message: 'Bewerte die Risiken aus der Risikoliste gegen den Einsatzplan.',
});
const claim = (text) => ({
  text,
  origin: 'evidence',
  supported: 'evidence',
  completedAction: false,
  specific: false,
  evidenceIds: ['E1'],
});
const part = (title) => ({ title, sections: [], columns: [], layout: 'paragraphs' });
const request = {
  requested: true,
  kind: 'internal',
  subjects: ['Risikoliste', 'Einsatzplan'],
  forbiddenTerms: [],
  parts: [part('Dateiliste'), part('Risiken')],
};

test('subjects named somewhere in the deliverable satisfy the request', () => {
  const parsed = {
    artifact: [
      { title: 'Dateiliste', content: [claim('SYN-D14 und SYN-D05 sind ganz gelesen.')] },
      {
        title: 'Risiken',
        content: [claim('Die Risikoliste deckt sich nicht mit dem Einsatzplan für Dezember.')],
      },
    ],
  };
  expect(() => validateArtifact(parsed, request, options())).not.toThrow();
});

test('a subject missing from the whole deliverable is named in the repair instruction', () => {
  const parsed = {
    artifact: [
      { title: 'Dateiliste', content: [claim('SYN-D14 und SYN-D05 sind ganz gelesen.')] },
      { title: 'Risiken', content: [claim('Die Risikoliste nennt vier offene Punkte.')] },
    ],
  };
  let error;
  try {
    validateArtifact(parsed, request, options());
  } catch (caught) {
    error = caught;
  }
  expect(error).toEqual(expect.objectContaining({ fallbackReason: 'artifact_subject_missing' }));
  expect(error.repairInstruction).toContain('Fehlende Gegenstände: ["Einsatzplan"]');
});

test('a lenient salvage keeps a deliverable with a missing subject', () => {
  const parsed = {
    artifact: [
      { title: 'Dateiliste', content: [claim('SYN-D14 und SYN-D05 sind ganz gelesen.')] },
      { title: 'Risiken', content: [claim('Die Risikoliste nennt vier offene Punkte.')] },
    ],
  };
  expect(() => validateArtifact(parsed, request, { ...options(), lenient: true })).not.toThrow();
});
