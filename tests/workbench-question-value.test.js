'use strict';

// Mitdenken 1.4 (synthetic): CET asks exactly the question with the greatest value of
// clarification, graded by the understanding; a clarification the result does not depend on is
// not asked. No wording is read, only the graded value.

const { questionsFor } = require('../src/workbench-understanding');

const item = (key, question, extra = {}) => ({
  key,
  question,
  blocking: false,
  decisive: true,
  reason: 'decisive',
  ...extra,
});

test('two readings: the separating question is asked, not the earlier decisive one', () => {
  const missing = [
    item('deadline', 'Bis wann brauchst du die Auswertung?', { clarificationValue: 1 }),
    item('reading', 'Geht es um den Zählerwechsel oder um die Zählerablesung?', {
      clarificationValue: 3,
    }),
    item('format', 'Soll die Übersicht als Tabelle kommen?', {
      decisive: false,
      clarificationValue: 2,
    }),
  ];
  expect(questionsFor({ missingInformation: missing }).map((entry) => entry.key)).toEqual([
    'reading',
  ]);
});

test('a clear situation asks nothing: the result holds without the clarification', () => {
  const missing = [
    item('contact', 'Wer ist bei dir die Ansprechperson im Messwesen?', {
      decisive: false,
      clarificationValue: 0,
    }),
  ];
  expect(questionsFor({ missingInformation: missing })).toEqual([]);
});

test('a gap graded decisive is asked even with value 0 (contradicting grades)', () => {
  const missing = [item('start', 'Seit wann besteht die Störung?', { clarificationValue: 0 })];
  expect(questionsFor({ missingInformation: missing }).map((entry) => entry.key)).toEqual([
    'start',
  ]);
});

test('a blocking gap is asked even when graded without value', () => {
  const missing = [
    item('meter', 'Welche Zählernummer hat die Anlage?', {
      blocking: true,
      clarificationValue: 0,
    }),
  ];
  expect(questionsFor({ missingInformation: missing }).map((entry) => entry.key)).toEqual([
    'meter',
  ]);
});

test('without graded values the decisive question still comes first', () => {
  const missing = [
    item('scope', 'Welche Anlagen gehören dazu?', { decisive: false, blocking: true }),
    item('start', 'Seit wann besteht die Störung?'),
  ];
  expect(questionsFor({ missingInformation: missing }).map((entry) => entry.key)).toEqual([
    'start',
  ]);
});

test('when the person asked for questions, up to three come in order of their value', () => {
  const missing = [
    item('a', 'Welche Anlage ist betroffen?', { clarificationValue: 1 }),
    item('b', 'Gilt der Vertrag mit Leistungsmessung?', { clarificationValue: 3 }),
    item('c', 'Liegt eine Sperrfrist vor?', { clarificationValue: 2 }),
    item('d', 'Wer hat den Auftrag erteilt?', { decisive: false, clarificationValue: 0 }),
  ];
  const situation = {
    missingInformation: missing,
    conversationPreferences: { questions: 'requested' },
  };
  expect(questionsFor(situation).map((entry) => entry.key)).toEqual(['b', 'c', 'a']);
});
