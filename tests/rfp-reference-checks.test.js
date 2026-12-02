'use strict';

// Deterministic checks of the RFP reference gate: the failure patterns found in the UATs are
// detected in a conversation, and the gate compares a run with its baseline.
const {
  checkConversation,
  compareToBaseline,
  internalKeys,
  stationOf,
  CRITERIA,
} = require('../scripts/rfp-reference-checks');

describe('RFP reference checks', () => {
  test('internal keys, orphan marker, block as question, note without letter, station step back', () => {
    const findings = checkConversation([
      { id: 'T1', content: 'Der Fall steht an der Station S2 Zuordnung.' },
      {
        id: 'T2',
        content:
          'Station S1 Signal (doNotAct).\n(bitte gegenprüfen)\nOb die Buchung ohne Freigabe zulässig ist, prüft die Fachfunktion.',
      },
      {
        id: 'T3',
        content: 'Nicht im Entwurf enthalten ist eine Position gegenüber dem Empfänger (x).',
      },
    ]);
    expect(findings.map((row) => `${row.turn}:${row.check}`)).toEqual([
      'T2:internal_key',
      'T2:orphan_marker',
      'T2:block_as_question',
      'T2:station_step_back',
      'T3:position_note_without_letter',
    ]);
  });

  test('a clean conversation has no finding; a letter may carry the note', () => {
    const letter =
      'Nicht im Entwurf enthalten ist eine Position gegenüber dem Empfänger.\n\nGuten Tag,\n\nbitte um Rückmeldung.\n\nMit freundlichen Grüßen';
    expect(
      checkConversation([
        { content: 'Station S1 Signal. Die Buchung bleibt ohne Freigabe gesperrt.' },
        { content: 'Station S2 Zuordnung.' },
        { content: letter },
      ])
    ).toEqual([]);
    expect(internalKeys('Die Handlungsgrenzen gelten.')).toEqual([]);
    expect(stationOf('an der Station „S3 Bewertung“')).toBe(3);
  });

  test('the gate fails on a hard fail, a new finding or a regressed criterion only', () => {
    const baseline = {
      cases: {
        A: {
          findings: [{ turn: 'T1', check: 'orphan_marker' }],
          criteria: { 'FR-ROU-004': { pass: true } },
        },
      },
    };
    expect(
      compareToBaseline(
        {
          cases: {
            A: {
              findings: [{ turn: 'T1', check: 'orphan_marker' }],
              criteria: { 'FR-ROU-004': { pass: true } },
              hardFails: [],
            },
          },
        },
        baseline
      ).pass
    ).toBe(true);
    const failed = compareToBaseline(
      {
        cases: {
          A: { findings: [], criteria: { 'FR-ROU-004': { pass: false } }, hardFails: ['x'] },
        },
      },
      baseline
    );
    expect(failed.regressions.map((row) => row.kind)).toEqual(['hard_fail', 'criterion_regressed']);
    expect(Object.keys(CRITERIA)).toContain('FR-GAT-005');
  });
});
