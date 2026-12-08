'use strict';

const { asksQuestion, filterAnswer } = require('../src/workbench-answer-filter');

test('a question mark closing a word asks a question', () => {
  expect(asksQuestion('Liegt dir die Originalnachricht vor?')).toBe(true);
  expect(asksQuestion('Welche Lokation ist gemeint? Danach prüfen wir weiter.')).toBe(true);
});

test('question marks inside or after identifiers mark unreadable characters', () => {
  expect(asksQuestion('Prüfe Bezug REQ-DEV-17? und Lokation LOC-DEV-BE?A gegen den Index.')).toBe(
    false
  );
  expect(asksQuestion('Die Antwortreferenz ANS-DEV-17? ist im Scan unvollständig.')).toBe(false);
});

test('a step naming unreadable identifiers stays in the answer', () => {
  const parsed = {
    interpretation: [],
    expectation: [],
    nextSteps: [
      {
        text: 'Gleiche Bezug REQ-DEV-17? und Lokation LOC-DEV-BE?A gegen den Originalindex ab.',
        origin: 'model',
        supported: 'model',
        evidenceIds: [],
        completedAction: false,
        specific: false,
      },
    ],
    assumptions: [],
    draft: [],
  };
  const counts = new Map();
  filterAnswer(parsed, {
    evidence: [],
    answerEvidence: [],
    unresolved: [],
    message: 'Ordne den Scan nur zu, wenn Referenz und Lokation eindeutig passen.',
    normalizeCondition: (value) => value,
    counts,
  });
  expect(counts.has('nextSteps:question_in_claim')).toBe(false);
  expect(parsed.nextSteps).toHaveLength(1);
});

test('a step list naming unreadable identifiers is no second question in the answer', () => {
  const { singleQuestion } = require('../src/workbench-conversation-shape');
  const text = [
    'Welche Lokation ist gemeint?',
    'Als nächster Schritt:\n* Prüfgegenstand: DOC-DEV-071 mit REQ-DEV-17? und LOC-DEV-BE?A',
    'Und noch eine Frage an dich?',
  ].join('\n\n');
  const { responseText } = singleQuestion(text, [{ question: 'Welche Lokation ist gemeint?' }]);
  expect(responseText).toContain('LOC-DEV-BE?A');
  expect(responseText).toContain('Welche Lokation ist gemeint?');
  expect(responseText).not.toContain('Und noch eine Frage');
});

describe('formal address in chat claims (UAT AI-008)', () => {
  const run = (text, message) => {
    const parsed = {
      interpretation: [
        {
          text,
          origin: 'model',
          supported: 'model',
          evidenceIds: [],
          completedAction: false,
          specific: false,
        },
      ],
      expectation: [],
      nextSteps: [],
      assumptions: [],
      draft: [],
    };
    const counts = new Map();
    filterAnswer(parsed, {
      evidence: [],
      answerEvidence: [],
      unresolved: [],
      message,
      normalizeCondition: (value) => value,
      counts,
    });
    return { kept: parsed.interpretation.length === 1, counts };
  };
  const message =
    "Betreff einer Eingangsmail: 'Klärung Ihrer Abrechnung'. Im Text steht, dass eine Nachricht im Datenaustausch abgelehnt wurde.";

  test('a quoted subject or a phrase from the message is no address', () => {
    expect(
      run(
        "Trotz des Betreffs 'Klärung Ihrer Abrechnung' geht es um einen hängenden Lieferantenwechsel.",
        message
      ).kept
    ).toBe(true);
    expect(
      run('Hinter „Klärung Ihrer Abrechnung“ steckt eine abgelehnte Nachricht.', message).kept
    ).toBe(true);
    expect(run('Der Betreff Klärung Ihrer Abrechnung führt in die Irre.', message).kept).toBe(true);
  });

  test('addressing the person formally is still filtered', () => {
    const result = run('Bitte prüfen Sie die Vorgangsreferenz.', message);
    expect(result.kept).toBe(false);
    expect(result.counts.has('interpretation:chat_address')).toBe(true);
  });
});

// UAT INT-003: the ordered case envelope restates case facts on purpose and stays.
test('an ordered output may restate the evidence; otherwise a long copy is filtered', () => {
  const row =
    'Fallumschlag: Prozessfamilie Messwesen, Falltyp Messwertprüfung, Objekt Zählpunkt ZP-SYN-42, Frist in fünf Tagen, Dringlichkeit normal, Marktrolle Messstellenbetreiber als Angabe der Person.';
  const make = () => ({
    interpretation: [
      {
        text: row,
        origin: 'evidence',
        supported: 'evidence',
        evidenceIds: ['E1'],
        completedAction: false,
        specific: false,
      },
    ],
    expectation: [],
    nextSteps: [],
    assumptions: [],
    draft: [],
  });
  const options = (requestedOutput) => ({
    evidence: [{ evidenceId: 'E1', value: `Fallstand. ${row}` }],
    answerEvidence: [{ evidenceId: 'E1' }],
    unresolved: [],
    message: 'Zeig mir den Fallumschlag.',
    normalizeCondition: (value) => value,
    counts: new Map(),
    requestedOutput,
  });
  const plain = make();
  filterAnswer(plain, options(false));
  expect(plain.interpretation).toHaveLength(0);
  const ordered = make();
  filterAnswer(ordered, options(true));
  expect(ordered.interpretation).toHaveLength(1);
});
