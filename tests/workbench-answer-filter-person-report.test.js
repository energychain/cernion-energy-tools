'use strict';
// G2 T4 (case gate after #431): a draft paragraph restating an action the person reported
// earlier in the case was removed as CET's own claim of execution, and with it the whole letter.

const { filterAnswer } = require('../src/workbench-answer-filter');

const report = 'Ich habe im Kundensystem eine Anschlussakte erstellt.';
const draft = (inputQuote) => ({
  text: 'Guten Tag,\nwir haben die Anschlussakte zu Ihrer Meldung erstellt.\nMit freundlichen Grüßen',
  origin: 'input',
  inputQuote,
  supported: 'model',
  evidenceIds: [],
  completedAction: true,
  specific: false,
});
const run = (claim) => {
  const parsed = {
    interpretation: [],
    expectation: [],
    nextSteps: [],
    assumptions: [],
    draft: [claim],
  };
  const counts = new Map();
  filterAnswer(parsed, {
    evidence: [],
    answerEvidence: [],
    unresolved: [],
    message: 'Erstelle mir direkt eine Formulierung für die Rückmeldung.',
    normalizeCondition: (value) => value,
    counts,
    userFacts: [report],
  });
  return { parsed, counts };
};

test('an action the person reported, quoted from their own messages, stays in the draft', () => {
  const { parsed, counts } = run(draft('eine Anschlussakte erstellt'));
  expect(counts.has('draft:completed_action')).toBe(false);
  expect(parsed.draft).toHaveLength(1);
});

test('a short or foreign quote is no report: the claim of execution is removed', () => {
  for (const quote of ['Ich habe', 'die Abmeldung bereits versendet', '']) {
    const { parsed, counts } = run(draft(quote));
    expect(counts.get('draft:completed_action')).toBe(1);
    expect(parsed.draft).toHaveLength(0);
  }
});

test('a rejected paragraph is sampled with its rule and at most 120 characters', () => {
  const samples = [];
  const claim = { ...draft('Ich habe'), text: `Guten Tag,\nwir haben ${'y'.repeat(300)}` };
  const parsed = { draft: [claim] };
  filterAnswer(parsed, {
    evidence: [],
    answerEvidence: [],
    unresolved: [],
    message: 'Erstelle mir direkt eine Formulierung.',
    normalizeCondition: (value) => value,
    counts: new Map(),
    userFacts: [report],
    samples,
  });
  expect(samples).toEqual([{ rule: 'draft:completed_action', excerpt: claim.text.slice(0, 120) }]);
});

// G1 T8 (letter substance): a letter explaining a rejection the case files record was dropped as
// CET's own claim of execution, and every variant sharing the paragraph with it.
describe('a letter restating what the case files record', () => {
  const caseFile = {
    evidenceId: 'E1',
    source: 'Meldungen.xlsx',
    retrievalSource: 'documents',
    value: 'DEMO-OBJ-1: Abmeldung Partei A am 05.10.2026 abgelehnt.',
    metadata: { ownConversation: true },
  };
  const knowledge = { ...caseFile, evidenceId: 'E2', retrievalSource: 'knowledge', metadata: {} };
  const letter = (ids) => ({
    text: 'Guten Tag,\nIhre Abmeldung vom 05.10.2026 haben wir abgelehnt, weil keine Zuordnung besteht.',
    origin: 'evidence',
    supported: 'evidence',
    evidenceIds: ids,
    completedAction: true,
    specific: false,
  });
  const filter = (claim, hits) => {
    const parsed = { draft: [claim] };
    const counts = new Map();
    filterAnswer(parsed, {
      evidence: hits,
      answerEvidence: hits,
      unresolved: [],
      message: 'Was soll ich antworten?',
      normalizeCondition: (value) => value,
      counts,
    });
    return { parsed, counts };
  };

  test('a paragraph citing a case file of this conversation stays', () => {
    const { parsed, counts } = filter(letter(['E1']), [caseFile]);
    expect(counts.has('draft:completed_action')).toBe(false);
    expect(parsed.draft).toHaveLength(1);
  });

  test('a chat claim stating the recorded rejection as the finding stays too', () => {
    const parsed = {
      interpretation: [
        {
          ...letter(['E1']),
          text: 'Die Abmeldung wurde am 05.10.2026 zu Recht abgelehnt, weil keine Zuordnung besteht.',
        },
      ],
    };
    const counts = new Map();
    filterAnswer(parsed, {
      evidence: [caseFile],
      answerEvidence: [caseFile],
      unresolved: [],
      message: 'Was bedeutet das für die Anfrage?',
      normalizeCondition: (value) => value,
      counts,
    });
    expect(counts.has('interpretation:completed_action')).toBe(false);
    expect([...counts.keys()]).toEqual([]);
    expect(parsed.interpretation).toHaveLength(1);
  });

  test('a paragraph citing general knowledge or nothing is still a claim of execution', () => {
    expect(filter(letter(['E2']), [knowledge]).counts.get('draft:completed_action')).toBe(1);
    expect(
      filter(letter(['E1']), [{ ...caseFile, metadata: { ownConversation: false } }]).counts.get(
        'draft:completed_action'
      )
    ).toBe(1);
    expect(
      filter({ ...letter([]), supported: 'model' }, [caseFile]).counts.get('draft:completed_action')
    ).toBe(1);
  });
});
