'use strict';

const { missingParts } = require('../src/workbench-artifact');
const {
  stillMissing,
  partialNote,
  pendingParts,
  resumePending,
} = require('../src/workbench-partial-delivery');
const { normalizeCaseState, createCaseState } = require('../src/case-state');

// Mitdenken 1.2 (synthetic): six ordered parts, two left out after the time budget.
const part = (title, sections = []) => ({
  title,
  sections,
  columns: [],
  layout: sections.length ? 'sections' : 'paragraphs',
});
const request = {
  parts: [
    'A Dateiliste',
    'B Rollen',
    'C Aufgaben',
    'D Schnittstellen',
    'E Widersprüche',
    'F Lücken',
  ].map((title) => part(title)),
};
const claim = (text) => ({ text });
const delivered = request.parts.slice(0, 4).map((item) => ({
  title: item.title,
  content: [claim(`Inhalt zu ${item.title}.`)],
}));

test('missing ordered parts are found by position', () => {
  expect(missingParts(request, delivered).map((item) => [item.title, item.whole])).toEqual([
    ['E Widersprüche', true],
    ['F Lücken', true],
  ]);
});

test('missing ordered sections of a delivered part are found by heading', () => {
  const sectioned = { parts: [part('Bericht', ['Lage', 'Risiken', 'Empfehlung'])] };
  const artifact = [
    { title: 'Bericht', content: [claim('### Lage'), claim('Text.'), claim('### Empfehlung')] },
  ];
  expect(missingParts(sectioned, artifact)).toEqual([
    expect.objectContaining({ title: 'Bericht', sections: ['Risiken'], whole: false }),
  ]);
  const full = [
    { title: 'Bericht', content: ['### Lage', '### Risiken', '### Empfehlung'].map(claim) },
  ];
  expect(missingParts(sectioned, full)).toEqual([]);
});

test('a part the review added as a heading is no longer missing', () => {
  const missing = missingParts(request, delivered);
  expect(
    stillMissing(missing, '## E Widersprüche\n\nNachgetragen.').map((item) => item.title)
  ).toEqual(['F Lücken']);
  expect(stillMissing(undefined, 'Text')).toEqual([]);
});

test('the note names the missing parts and the reason, without promising a continuation', () => {
  const missing = missingParts(request, delivered);
  const note = partialNote(missing, 'time_budget_exceeded');
  expect(note).toContain('Noch nicht enthalten: „E Widersprüche“; „F Lücken“');
  expect(note).toContain('die verfügbare Zeit reichte nicht für alle Teile');
  expect(note).toContain('arbeite ich diese Teile als Nächstes aus');
  expect(partialNote(missing, 'artifact_filtered')).toContain('meine Prüfungen');
  expect(partialNote([], 'time_budget_exceeded')).toBe('');
});

test('pending parts survive the case-state normalisation', () => {
  const pending = pendingParts(missingParts(request, delivered), {
    basis: 'Synthetischer Auftrag A–F',
    cause: 'time_budget_exceeded',
    turn: 3,
  });
  expect(pending).toEqual({
    basis: 'Synthetischer Auftrag A–F',
    reason: 'time_budget_exceeded',
    turn: 3,
    parts: [
      expect.objectContaining({ title: 'E Widersprüche', whole: true }),
      expect.objectContaining({ title: 'F Lücken', whole: true }),
    ],
  });
  const state = normalizeCaseState({ ...createCaseState(), pendingParts: pending });
  expect(state.pendingParts).toEqual(pending);
  expect(createCaseState().pendingParts).toBeNull();
});

// Mitdenken 1.3 (synthetic, two turns): turn 3 delivered A–D, E and F are pending.
describe('the next turn continues with the pending parts', () => {
  const previous = {
    ...createCaseState(),
    turn: 3,
    pendingParts: pendingParts(missingParts(request, delivered), {
      basis: 'Synthetischer Auftrag A–F',
      cause: 'time_budget_exceeded',
      turn: 3,
    }),
  };
  const titles = (output) => output.parts.map((item) => item.title);

  test('going on without new facts orders exactly the missing parts', () => {
    const output = resumePending({ followupKind: 'next_step' }, previous);
    expect(titles(output)).toEqual(['E Widersprüche', 'F Lücken']);
    expect(output).toMatchObject({
      requested: true,
      basis: 'Synthetischer Auftrag A–F',
      kind: 'internal',
      subjects: [],
      resumed: true,
    });
    expect(output.parts.every((item) => !('whole' in item))).toBe(true);
  });

  test('an order without parts of its own continues and keeps its constraints', () => {
    const output = resumePending(
      {
        followupKind: 'question',
        requestedOutput: {
          requested: true,
          parts: [],
          constraints: ['knapp'],
          forbiddenTerms: ['x'],
        },
      },
      previous
    );
    expect(titles(output)).toEqual(['E Widersprüche', 'F Lücken']);
    expect(output).toMatchObject({ constraints: ['knapp'], forbiddenTerms: ['x'] });
  });

  test('a new order, new information, a later turn or nothing pending start fresh', () => {
    const own = { requested: true, parts: [part('Neue Übersicht')] };
    expect(resumePending({ followupKind: 'next_step', requestedOutput: own }, previous)).toBeNull();
    expect(resumePending({ followupKind: 'new_information' }, previous)).toBeNull();
    expect(
      resumePending(
        { followupKind: 'new_information', requestedOutput: { requested: true, parts: [] } },
        previous
      )
    ).toBeNull();
    expect(resumePending({ followupKind: 'question' }, previous)).toBeNull();
    expect(resumePending({ followupKind: 'next_step' }, { ...previous, turn: 4 })).toBeNull();
    expect(resumePending({ followupKind: 'next_step' }, createCaseState())).toBeNull();
    expect(resumePending({ followupKind: 'next_step' }, null)).toBeNull();
  });
});
