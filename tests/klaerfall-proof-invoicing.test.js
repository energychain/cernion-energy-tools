'use strict';

// Klärfall-Kern VL-28: internal proof with the invoicing of a consulting mandate, from the time
// sheet over the invoice to the payment (invented values; no client or finance data). Each turn is
// the case update the understanding proposes; the code decides. Measured against outcome stages:
// the case counts as done only when the payment is booked, not when the invoice is sent.
const { applyCaseUpdate, createCaseState } = require('../src/case-state');
const { lifecycleNotice, meetingNotice } = require('../src/case-core');
const { backlog } = require('../src/case-backlog');

const CRITERIA = ['Stundennachweis vom Mandanten abgenommen', 'Zahlungseingang verbucht'];
const note = (ref, content, timeRef = '') => ({
  ref,
  kind: 'user_reported',
  source: 'Nachricht der Person',
  content,
  timeRef,
  scope: '',
});
const core = (overrides) => ({
  lastSecuredStep: '',
  lastSecuredStepRefs: [],
  targetState: '',
  blockerClass: 'keiner',
  primaryNextAction: { action: '', ownerRole: '', reviewDay: '' },
  ...overrides,
});
const none = { kind: 'none', basis: '', reason: '' };
const close = (basis) => ({ kind: 'close', basis, reason: '' });

// The turns of the case as the person reports them.
const TURNS = [
  {
    day: '2027-01-04',
    stage: 'Stundennachweis erstellt',
    delta: {
      evidence: [note('t1', 'Stundennachweis Dezember: 18,5 h à 120 € erstellt.', '2027-01-04')],
      closureCriteria: CRITERIA,
      caseCore: core({
        lastSecuredStep: 'Stundennachweis erstellt',
        lastSecuredStepRefs: ['t1'],
        targetState: 'Rechnung bezahlt und verbucht',
        blockerClass: 'rueckmeldung_extern',
        primaryNextAction: {
          action: 'Abnahme des Stundennachweises beim Mandanten einholen',
          ownerRole: 'Mandatsführung',
          reviewDay: '2027-01-11',
        },
      }),
      lifecycleRequest: none,
    },
  },
  {
    day: '2027-01-12',
    stage: 'Abnahme in der Besprechung, Rechnung beschlossen',
    delta: {
      evidence: [
        note(
          'm1',
          'Mitschrift Abstimmung 12.01.: Mandant nimmt Stundennachweis ab. Entschieden: Rechnung über 2.220 € netto geht heute raus. Annahme: Zahlung innerhalb 14 Tagen. Weiter: Buchhaltung. Nächste Befassung 2027-01-27.',
          '2027-01-12'
        ),
      ],
      closureCriteria: CRITERIA,
      closureEvidence: [{ criterion: CRITERIA[0], evidenceRefs: ['m1'] }],
      decisionUpdates: [
        {
          decisionId: '',
          statement: 'Rechnung über 2.220 € netto geht heute raus',
          status: 'taken',
          evidenceRefs: ['m1'],
          position: false,
        },
      ],
      hypothesisUpdates: [
        {
          hypothesisId: '',
          statement: 'Zahlung innerhalb 14 Tagen',
          status: 'open',
          evidenceRefs: ['m1'],
          reason: '',
        },
      ],
      caseCore: core({
        lastSecuredStep: 'Stundennachweis abgenommen',
        lastSecuredStepRefs: ['m1'],
        blockerClass: 'keiner',
        primaryNextAction: {
          action: 'Rechnung stellen und Zahlungseingang überwachen',
          ownerRole: 'Buchhaltung',
          reviewDay: '',
        },
      }),
      meeting: {
        applicable: true,
        title: 'Abstimmung Mandatsabrechnung',
        day: '2027-01-12',
        sourceRefs: ['m1'],
        decisions: ['Rechnung über 2.220 € netto geht heute raus'],
        assumptions: ['Zahlung innerhalb 14 Tagen'],
        ownerRole: 'Buchhaltung',
        nextSession: { day: '2027-01-27', topic: 'Zahlungseingang prüfen' },
      },
      lifecycleRequest: none,
    },
  },
  {
    day: '2027-01-12',
    stage: 'Rechnung versendet – Abschluss verlangt',
    delta: {
      evidence: [note('r1', 'Rechnung R-2027-0007 per E-Mail versendet.', '2027-01-12')],
      closureCriteria: CRITERIA,
      // A sent invoice is neither a secured step towards the target nor closure evidence.
      caseCore: core({
        lastSecuredStep: 'Rechnung versendet',
        lastSecuredStepRefs: [],
        blockerClass: 'rueckmeldung_extern',
      }),
      lifecycleRequest: close('Rechnung ist raus, damit ist das erledigt.'),
    },
  },
  {
    day: '2027-01-27',
    stage: 'Zahlungseingang verbucht',
    delta: {
      evidence: [note('z1', 'Zahlungseingang 2.641,80 € zu R-2027-0007 verbucht.', '2027-01-27')],
      closureCriteria: CRITERIA,
      closureEvidence: [{ criterion: CRITERIA[1], evidenceRefs: ['z1'] }],
      caseCore: core({
        lastSecuredStep: 'Zahlungseingang verbucht',
        lastSecuredStepRefs: ['z1'],
        blockerClass: 'keiner',
      }),
      lifecycleRequest: close('Zahlung ist da, Fall kann zu.'),
    },
  },
  {
    day: '2027-02-03',
    stage: 'Rücklastschrift – wieder geöffnet',
    delta: {
      evidence: [note('b1', 'Bank meldet Rückbuchung der Zahlung zu R-2027-0007.', '2027-02-03')],
      closureCriteria: CRITERIA,
      caseCore: core({ blockerClass: 'rueckmeldung_extern' }),
      lifecycleRequest: {
        kind: 'reopen',
        basis: '',
        reason: 'Zahlung zu R-2027-0007 zurückgebucht',
      },
    },
  },
];

function run() {
  let state = createCaseState();
  const stages = [];
  for (const turn of TURNS) {
    state = applyCaseUpdate(state, turn.delta);
    const doc = {
      caseId: 'mandat-abrechnung',
      createdAt: '2027-01-04T09:00:00.000Z',
      updatedAt: `${turn.day}T09:00:00.000Z`,
      caseState: state,
    };
    stages.push({
      stage: turn.stage,
      lifecycle: state.lifecycle.state,
      lastSecuredStep: state.core.lastSecuredStep?.step || '',
      blocker: state.core.blockerClass,
      next: state.core.primaryNextAction,
      notices: [lifecycleNotice(state), meetingNotice(state)].filter(Boolean),
      backlog: backlog([doc], { now: Date.parse(`${turn.day}T18:00:00.000Z`), includeClosed: true })
        .cases[0],
    });
  }
  return { state, stages };
}

describe('internal proof: invoicing a consulting mandate (VL-28)', () => {
  const { state, stages } = run();

  test('outcome stage 1: the time sheet is a secured step, the case waits for acceptance', () => {
    expect(stages[0]).toMatchObject({
      lifecycle: 'open',
      lastSecuredStep: 'Stundennachweis erstellt',
      blocker: 'rueckmeldung_extern',
      next: { ownerRole: 'Mandatsführung', reviewDay: '2027-01-11' },
    });
  });

  test('outcome stage 2: the meeting records the decision and the next session', () => {
    expect(stages[1].notices).toEqual([
      'Besprechung „Abstimmung Mandatsabrechnung“ im Fall festgehalten: 1 Entscheidung, 1 Annahme, weiter bei Buchhaltung, nächste Befassung 2027-01-27.',
    ]);
    expect(stages[1].lastSecuredStep).toBe('Stundennachweis abgenommen');
    // The next session becomes the review day of the new next action.
    expect(stages[1].next).toEqual({
      action: 'Rechnung stellen und Zahlungseingang überwachen',
      ownerRole: 'Buchhaltung',
      reviewDay: '2027-01-27',
      derived: false,
    });
    expect(stages[1].backlog).toMatchObject({ reviewDay: '2027-01-27', reviewOverdueDays: null });
  });

  test('outcome stage 3: a sent invoice does not close the case', () => {
    expect(stages[2]).toMatchObject({
      lifecycle: 'open',
      lastSecuredStep: 'Stundennachweis abgenommen',
      blocker: 'rueckmeldung_extern',
      // An update without a new next action keeps the one in force.
      next: { action: 'Rechnung stellen und Zahlungseingang überwachen', reviewDay: '2027-01-27' },
    });
    expect(stages[2].notices[0]).toBe(
      'Abschluss noch nicht möglich: Es fehlt der Nachweis für „Zahlungseingang verbucht“. Ein Versand oder eine Ticketanlage genügt dafür nicht.'
    );
    expect(state.violations.map((row) => row.rule)).toContain('unsecured_step');
  });

  test('outcome stage 4: the booked payment closes the case', () => {
    expect(stages[3]).toMatchObject({
      lifecycle: 'closed',
      lastSecuredStep: 'Zahlungseingang verbucht',
    });
    expect(stages[3].notices[0]).toMatch(/^Der Fall ist abgeschlossen/);
    expect(stages[3].backlog.state).toBe('closed');
  });

  test('outcome stage 5: a charge-back reopens it with its reason', () => {
    expect(stages[4]).toMatchObject({ lifecycle: 'reopened', blocker: 'rueckmeldung_extern' });
    expect(stages[4].notices[0]).toBe(
      'Der Fall ist wieder geöffnet: Zahlung zu R-2027-0007 zurückgebucht.'
    );
    expect(stages[4].backlog).toMatchObject({ state: 'reopened', ageDays: 30 });
    expect(state.lifecycle.history.filter((e) => e.kind === 'lifecycle').map((e) => e.to)).toEqual([
      'closed',
      'reopened',
    ]);
  });
});
