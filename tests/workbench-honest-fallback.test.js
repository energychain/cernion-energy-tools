'use strict';

jest.mock('../src/llm-client', () => ({
  generateText: jest.fn(),
  generateStructured: jest.fn(),
  generateChat: jest.fn(),
}));
const { fallbackAnswer } = require('../src/workbench-understanding');

// Mitdenken 1.1: the fallback says what happened and what helps now, from the reason code and
// the turn state only. Synthetic situation; no model call.
const situation = (parts = 0) => ({
  concern: 'Synthetische Analyse',
  requestedOutput: parts
    ? {
        requested: true,
        kind: 'internal',
        parts: Array.from({ length: parts }, (_, index) => ({ title: `Teil ${index + 1}` })),
      }
    : { requested: false, parts: [] },
});
const MODEL = 'Das Modell ist gerade nicht verfügbar';

test('a turn that ran out of time after several attempts says so instead of blaming the model', () => {
  const text = fallbackAnswer(situation(15), [], [], false, true, '', {
    reason: 'time_budget_exceeded',
    attempts: 3,
  });
  expect(text).not.toContain(MODEL);
  expect(text).toContain('in der verfügbaren Zeit nicht fertig geworden (3 Anläufe)');
  expect(text).toContain('zuerst nur einen Teil der 15 bestellten Teile anfordern');
});

test('an answer the checks did not release names the checks and how to narrow the request', () => {
  const text = fallbackAnswer(situation(), [], [], false, false, '', {
    reason: 'artifact_filtered',
    attempts: 2,
  });
  expect(text).not.toContain(MODEL);
  expect(text).toContain('Meine Prüfungen haben die ausgearbeitete Antwort nicht freigegeben');
  expect(text).toContain('Was jetzt hilft: die Aussage oder Unterlage nennen');
});

test('a model that never delivered keeps the plain unavailability and suggests a retry', () => {
  for (const failure of [
    { reason: 'provider_error', attempts: 1 },
    { reason: 'time_budget_exceeded', attempts: 1 },
  ]) {
    const text = fallbackAnswer(situation(), [], [], false, true, '', failure);
    expect(text).toContain(MODEL);
    expect(text).toContain('dieselbe Bitte in ein paar Minuten noch einmal senden');
  }
});

test('open questions take the place of the guidance line', () => {
  const text = fallbackAnswer(
    situation(),
    [],
    [{ key: 'stand', question: 'Welcher Stand gilt für den synthetischen Vorgang?' }],
    false,
    false,
    '',
    { reason: 'time_budget_exceeded', attempts: 2 }
  );
  expect(text).toContain('Welcher Stand gilt');
  expect(text).not.toContain('Was jetzt hilft');
});

test('without a reason the fallback stays as before', () => {
  expect(fallbackAnswer(situation())).toBe(
    'Eine verlässliche neue Bewertung ist gerade nicht zustande gekommen.'
  );
});

// Gate G3 T4 after #453: the failed reply draft listed raw excerpts, one of them a register line
// with a party the reply must not name. An outward turn lists none.
describe('the fallback of an outward turn lists no raw excerpts', () => {
  const hit = {
    source: 'workbench.documents',
    title: 'Register.xlsx',
    value: 'Zeile 4: Lieferant B, Vertrag bis 30.09.2026',
    evidenceId: 'E1',
  };
  test.each([
    ['a failed draft', {}, true],
    ['a reply read as correspondence', { outputKind: 'correspondence' }, false],
    [
      'a case with an external recipient',
      { caseDisclosure: { recipient: 'Lieferant A', restricted: [] } },
      false,
    ],
  ])('%s', (_name, extra, draft) => {
    const text = fallbackAnswer({ ...situation(), ...extra }, [hit], [], draft, false, '', {
      reason: 'schema_validation',
      attempts: 2,
    });
    expect(text).not.toContain('Gefundene Fundstellen');
    expect(text).not.toContain('Lieferant B');
  });

  test('an internal analysis keeps its excerpts', () => {
    const text = fallbackAnswer(situation(), [hit], [], false, false, '', {
      reason: 'schema_validation',
      attempts: 2,
    });
    expect(text).toContain('Gefundene Fundstellen');
  });
});
