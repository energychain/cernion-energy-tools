'use strict';

// Klärfall-Kern VL-27: a meeting passed on as input (synthetic values).
const {
  applyCaseUpdate,
  caseStateView,
  createCaseState,
  mergeReflection,
} = require('../src/case-state');
const { meetingNotice } = require('../src/case-core');

const minutes = {
  ref: 'm1',
  kind: 'user_reported',
  source: 'Mitschrift der Person',
  content:
    'Abstimmung Mandatsabrechnung 12.01.2027: Stundensatz bleibt wie vereinbart; Rechnung geht nach Abnahme des Stundennachweises raus. Annahme: der Mandant nimmt bis Monatsende ab. Weiter: Mandatsführung. Nächster Termin 2027-01-26.',
  timeRef: '2027-01-12',
  scope: '',
};
const meeting = {
  applicable: true,
  title: 'Abstimmung Mandatsabrechnung',
  day: '2027-01-12',
  sourceRefs: ['m1'],
  decisions: ['Rechnung geht nach Abnahme des Stundennachweises raus'],
  assumptions: ['Der Mandant nimmt den Stundennachweis bis Monatsende ab'],
  ownerRole: 'Mandatsführung',
  nextSession: { day: '2027-01-26', topic: 'Abnahme und Rechnungsversand prüfen' },
};
const update = {
  evidence: [minutes],
  decisionUpdates: [
    {
      decisionId: '',
      statement: 'Rechnung geht nach Abnahme des Stundennachweises raus',
      status: 'taken',
      evidenceRefs: ['m1'],
      position: false,
    },
  ],
  hypothesisUpdates: [
    {
      hypothesisId: '',
      statement: 'Der Mandant nimmt den Stundennachweis bis Monatsende ab',
      status: 'open',
      evidenceRefs: ['m1'],
      reason: '',
    },
  ],
  meeting,
};

describe('meeting as input (VL-27)', () => {
  it('keeps the meeting with its decisions, assumptions, owner and next session', () => {
    const state = applyCaseUpdate(createCaseState(), update);
    expect(state.meetings).toHaveLength(1);
    const [entry] = state.meetings;
    expect(entry).toMatchObject({
      turn: 1,
      title: 'Abstimmung Mandatsabrechnung',
      day: '2027-01-12',
      evidenceIds: ['E1'],
      decisions: ['Rechnung geht nach Abnahme des Stundennachweises raus'],
      assumptions: ['Der Mandant nimmt den Stundennachweis bis Monatsende ab'],
      ownerRole: 'Mandatsführung',
      nextSession: { day: '2027-01-26', topic: 'Abnahme und Rechnungsversand prüfen' },
    });
    expect(entry.decisionIds).toEqual([state.decisions[0].id]);
    // Without another next action the next session steers the case.
    expect(state.core.primaryNextAction).toEqual({
      action: 'Abnahme und Rechnungsversand prüfen',
      ownerRole: 'Mandatsführung',
      reviewDay: '2027-01-26',
      derived: true,
    });
    expect(meetingNotice(state)).toBe(
      'Besprechung „Abstimmung Mandatsabrechnung“ im Fall festgehalten: 1 Entscheidung, 1 Annahme, weiter bei Mandatsführung, nächste Befassung 2027-01-26.'
    );
    expect(caseStateView(state).core.meetings).toHaveLength(1);
  });

  it('fills only what the primary next action leaves empty', () => {
    const state = applyCaseUpdate(createCaseState(), {
      ...update,
      caseCore: {
        lastSecuredStep: '',
        lastSecuredStepRefs: [],
        targetState: '',
        blockerClass: 'rueckmeldung_extern',
        primaryNextAction: {
          action: 'Abnahme beim Mandanten erfragen',
          ownerRole: 'Buchhaltung',
          reviewDay: '',
        },
      },
    });
    expect(state.core.primaryNextAction).toMatchObject({
      action: 'Abnahme beim Mandanten erfragen',
      ownerRole: 'Buchhaltung',
      reviewDay: '2027-01-26',
    });
  });

  it('keeps no meeting without the minutes as evidence', () => {
    const state = applyCaseUpdate(createCaseState(), { meeting: { ...meeting, sourceRefs: [] } });
    expect(state.meetings).toEqual([]);
    expect(state.violations.at(-1)).toMatchObject({ rule: 'unsourced_meeting' });
    expect(meetingNotice(state)).toBe('');
  });

  it('the reflection of the same turn records it once; a later turn adds the next one', () => {
    const state = applyCaseUpdate(createCaseState(), update);
    const merged = mergeReflection(state, { turn: state.turn, delta: { meeting } });
    expect((merged.state || merged).meetings).toHaveLength(1);
    const next = applyCaseUpdate(state, {
      evidence: [{ ...minutes, ref: 'm2', content: 'Termin 26.01.: Abnahme liegt vor.' }],
      meeting: { ...meeting, title: 'Folgetermin', day: '2027-01-26', sourceRefs: ['m2'] },
    });
    expect(next.meetings.map((row) => row.title)).toEqual([
      'Abstimmung Mandatsabrechnung',
      'Folgetermin',
    ]);
  });
});
