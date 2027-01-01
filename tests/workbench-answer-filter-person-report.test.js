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
