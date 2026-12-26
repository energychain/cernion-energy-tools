'use strict';

// Klärfall-Kern (VL-24, VL-25): steering core, closure gate, reopening and history.
const {
  CASE_UPDATE_SCHEMA,
  applyCaseUpdate,
  caseStateView,
  createCaseState,
  mergeReflection,
  normalizeCaseState,
} = require('../src/case-state');
const { lifecycleNotice, missingClosureEvidence, reviewNotice } = require('../src/case-core');

const evidence = (ref, content) => ({
  ref,
  kind: 'user_reported',
  source: 'Nachricht der Person',
  content,
  timeRef: '',
  scope: '',
});
const criteria = ['Zahlungseingang verbucht', 'Stundennachweis vom Mandanten abgenommen'];

function started() {
  return applyCaseUpdate(createCaseState(), {
    evidence: [evidence('n1', 'Stundennachweis November an den Mandanten geschickt.')],
    closureCriteria: criteria,
    nextActions: [{ action: 'Abnahme des Stundennachweises nachhalten', role: 'Mandatsführung' }],
    caseCore: {
      lastSecuredStep: 'Stundennachweis erstellt',
      lastSecuredStepRefs: ['n1'],
      targetState: 'Rechnung bezahlt und verbucht',
      blockerClass: 'rueckmeldung_extern',
      primaryNextAction: { action: '', ownerRole: '', reviewDay: '' },
    },
  });
}

describe('case core', () => {
  it('starts open with an empty core; older states get the defaults', () => {
    const state = createCaseState();
    expect(state.core).toEqual({
      lastSecuredStep: null,
      targetState: '',
      blockerClass: 'keiner',
      primaryNextAction: null,
    });
    expect(state.lifecycle).toMatchObject({ state: 'open', history: [] });
    const older = { ...createCaseState() };
    delete older.core;
    delete older.lifecycle;
    delete older.closureEvidence;
    expect(normalizeCaseState(older)).toMatchObject({
      core: { blockerClass: 'keiner' },
      lifecycle: { state: 'open' },
      closureEvidence: [],
    });
  });

  it('is part of the case update schema', () => {
    for (const field of ['caseCore', 'closureEvidence', 'lifecycleRequest']) {
      expect(CASE_UPDATE_SCHEMA.properties).toHaveProperty(field);
      expect(CASE_UPDATE_SCHEMA.required).toContain(field);
    }
  });

  it('takes a secured step only with evidence and keeps the history', () => {
    const state = started();
    expect(state.core.lastSecuredStep).toEqual({
      step: 'Stundennachweis erstellt',
      evidenceIds: ['E1'],
      turn: 1,
    });
    expect(state.core.blockerClass).toBe('rueckmeldung_extern');
    expect(state.lifecycle.history.map((entry) => entry.kind)).toEqual([
      'last_secured_step',
      'blocker',
    ]);
    const unsecured = applyCaseUpdate(state, {
      caseCore: { lastSecuredStep: 'Rechnung versendet', lastSecuredStepRefs: [] },
    });
    expect(unsecured.core.lastSecuredStep.step).toBe('Stundennachweis erstellt');
    expect(unsecured.violations.at(-1)).toMatchObject({ rule: 'unsecured_step' });
  });

  it('derives exactly one next action, an explicit one wins', () => {
    const state = started();
    expect(state.core.primaryNextAction).toEqual({
      action: 'Abnahme des Stundennachweises nachhalten',
      ownerRole: 'Mandatsführung',
      reviewDay: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      reviewDayProposed: true,
      reviewDayProposedTurn: 1,
      derived: true,
    });
    const explicit = applyCaseUpdate(state, {
      caseCore: {
        primaryNextAction: {
          action: 'Zahlungseingang prüfen',
          ownerRole: 'Buchhaltung',
          reviewDay: '2027-01-15',
        },
      },
    });
    expect(explicit.core.primaryNextAction).toEqual({
      action: 'Zahlungseingang prüfen',
      ownerRole: 'Buchhaltung',
      reviewDay: '2027-01-15',
      derived: false,
    });
    const badDay = applyCaseUpdate(state, {
      caseCore: { primaryNextAction: { action: 'X', ownerRole: '', reviewDay: '15.01.2027' } },
    });
    // An invalid date is no review day; the case gets a proposed one instead.
    expect(badDay.core.primaryNextAction.reviewDayProposed).toBe(true);
  });
});

// UAT KF-INV-01 on 9670dca2: no turn named a date, so no open case ever came up as due.
describe('proposed review day', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-01-04T09:00:00Z'));
  });
  afterEach(() => jest.useRealTimers());

  it('proposes a review day by blocker class and keeps it while the action stays', () => {
    const waiting = applyCaseUpdate(started(), {
      caseCore: {
        blockerClass: 'rueckmeldung_extern',
        primaryNextAction: {
          action: 'Zahlungseingang prüfen',
          ownerRole: 'Buchhaltung',
          reviewDay: '',
        },
      },
    });
    expect(waiting.core.primaryNextAction).toMatchObject({
      reviewDay: '2027-01-11',
      reviewDayProposed: true,
    });
    jest.setSystemTime(new Date('2027-01-06T09:00:00Z'));
    const later = applyCaseUpdate(waiting, {
      caseCore: { primaryNextAction: { action: '', ownerRole: '', reviewDay: '' } },
    });
    expect(later.core.primaryNextAction.reviewDay).toBe('2027-01-11');
    const fault = applyCaseUpdate(later, {
      caseCore: {
        blockerClass: 'systemfehler',
        primaryNextAction: { action: 'Schnittstelle prüfen', ownerRole: 'IT', reviewDay: '' },
      },
    });
    expect(reviewNotice(waiting)).toBe(
      'Wiedervorlage vorgeschlagen: 11.01.2027 für „Zahlungseingang prüfen“ (Buchhaltung). Nenne einen anderen Termin, wenn er nicht passt.'
    );
    // Reported once, in the turn the proposal is made.
    expect(reviewNotice(later)).toBe('');
    expect(fault.core.primaryNextAction).toMatchObject({
      reviewDay: '2027-01-07',
      reviewDayProposed: true,
    });
  });

  it('a named date wins, and a closed case gets no proposal', () => {
    const named = applyCaseUpdate(started(), {
      caseCore: {
        primaryNextAction: {
          action: 'Zahlungseingang prüfen',
          ownerRole: 'Buchhaltung',
          reviewDay: '2027-02-01',
        },
      },
    });
    expect(reviewNotice(named)).toBe('');
    expect(named.core.primaryNextAction).toEqual({
      action: 'Zahlungseingang prüfen',
      ownerRole: 'Buchhaltung',
      reviewDay: '2027-02-01',
      derived: false,
    });
    const closed = normalizeCaseState({
      ...named,
      lifecycle: { ...named.lifecycle, state: 'closed' },
      core: {
        ...named.core,
        primaryNextAction: { action: 'Ablage', ownerRole: '', reviewDay: '', derived: false },
      },
    });
    const after = applyCaseUpdate(closed, {});
    expect(after.core.primaryNextAction.reviewDay).toBe('');
    expect(after.core.primaryNextAction.reviewDayProposed).toBeUndefined();
  });
});

describe('closure gate', () => {
  const close = { kind: 'close', basis: 'Das ist erledigt.', reason: '' };

  it('refuses to close without closure criteria', () => {
    const state = applyCaseUpdate(createCaseState(), { lifecycleRequest: close });
    expect(state.lifecycle.state).toBe('open');
    expect(state.lifecycle.closureBlocked).toMatchObject({ reason: 'no_criteria' });
    expect(lifecycleNotice(state)).toMatch(/kein Abschlusskriterium/);
    expect(missingClosureEvidence(state)).toBeNull();
  });

  it('refuses to close while a criterion has no evidence, sending is no evidence', () => {
    const state = applyCaseUpdate(started(), {
      evidence: [evidence('n2', 'Rechnung R-2027-001 am 3.1. versendet.')],
      closureCriteria: criteria,
      closureEvidence: [{ criterion: criteria[1], evidenceRefs: ['n2'] }],
      lifecycleRequest: close,
    });
    expect(state.lifecycle.state).toBe('open');
    expect(state.lifecycle.closureBlocked).toEqual({
      turn: 2,
      reason: 'missing_evidence',
      criteria: ['Zahlungseingang verbucht'],
    });
    expect(lifecycleNotice(state)).toBe(
      'Abschluss noch nicht möglich: Es fehlt der Nachweis für „Zahlungseingang verbucht“. Ein Versand oder eine Ticketanlage genügt dafür nicht.'
    );
    // The next turn without a request no longer reports it.
    const next = applyCaseUpdate(state, { closureCriteria: criteria });
    expect(next.lifecycle.closureBlocked).toBeNull();
    expect(lifecycleNotice(next)).toBe('');
  });

  it('closes when every criterion has evidence, then reopens only with a reason', () => {
    const withAcceptance = applyCaseUpdate(started(), {
      evidence: [evidence('n2', 'Mandant hat den Stundennachweis abgenommen.')],
      closureCriteria: criteria,
      closureEvidence: [{ criterion: criteria[1], evidenceRefs: ['n2'] }],
    });
    const closed = applyCaseUpdate(withAcceptance, {
      evidence: [evidence('n3', 'Zahlungseingang 4.760,00 EUR am 20.1. verbucht.')],
      closureCriteria: criteria,
      closureEvidence: [{ criterion: criteria[0], evidenceRefs: ['n3'] }],
      lifecycleRequest: close,
    });
    expect(closed.closureEvidence).toEqual([
      { criterion: criteria[0], evidenceIds: ['E3'] },
      { criterion: criteria[1], evidenceIds: ['E2'] },
    ]);
    expect(closed.lifecycle).toMatchObject({ state: 'closed', closedTurn: 3 });
    expect(lifecycleNotice(closed)).toMatch(/abgeschlossen/);

    const noReason = applyCaseUpdate(closed, {
      closureCriteria: criteria,
      lifecycleRequest: { kind: 'reopen', basis: '', reason: '' },
    });
    expect(noReason.lifecycle.state).toBe('closed');
    const reopened = applyCaseUpdate(closed, {
      closureCriteria: criteria,
      lifecycleRequest: { kind: 'reopen', basis: '', reason: 'Zahlung wurde zurückgebucht' },
    });
    expect(reopened.lifecycle.state).toBe('reopened');
    expect(lifecycleNotice(reopened)).toBe(
      'Der Fall ist wieder geöffnet: Zahlung wurde zurückgebucht.'
    );
    const withStop = applyCaseUpdate(closed, {
      closureCriteria: criteria,
      lifecycleRequest: { kind: 'reopen', basis: '', reason: 'Zahlung wurde zurückgebucht.' },
    });
    expect(lifecycleNotice(withStop)).toBe(
      'Der Fall ist wieder geöffnet: Zahlung wurde zurückgebucht.'
    );
    expect(
      reopened.lifecycle.history.filter((e) => e.kind === 'lifecycle').map((e) => e.to)
    ).toEqual(['closed', 'reopened']);
  });

  it('the background reflection never closes a case', () => {
    const state = applyCaseUpdate(started(), {
      evidence: [evidence('n2', 'Abgenommen.'), evidence('n3', 'Bezahlt.')],
      closureCriteria: criteria,
      closureEvidence: [
        { criterion: criteria[0], evidenceRefs: ['n3'] },
        { criterion: criteria[1], evidenceRefs: ['n2'] },
      ],
    });
    const merged = mergeReflection(state, {
      turn: state.turn,
      delta: { lifecycleRequest: { kind: 'close', basis: 'x', reason: '' } },
    });
    expect((merged.state || merged).lifecycle.state).toBe('open');
  });

  it('shows the core in the case view', () => {
    expect(caseStateView(started()).core).toMatchObject({
      targetState: 'Rechnung bezahlt und verbucht',
      lifecycle: { state: 'open' },
      primaryNextAction: { action: 'Abnahme des Stundennachweises nachhalten' },
    });
  });
});

describe('primary next action across turns', () => {
  it('stays until a new one replaces it; a derived one follows the next actions', () => {
    const explicit = applyCaseUpdate(createCaseState(), {
      caseCore: {
        lastSecuredStep: '',
        lastSecuredStepRefs: [],
        targetState: '',
        blockerClass: 'keiner',
        primaryNextAction: {
          action: 'Zahlung prüfen',
          ownerRole: 'Buchhaltung',
          reviewDay: '2027-01-27',
        },
      },
    });
    const kept = applyCaseUpdate(explicit, {
      caseCore: { primaryNextAction: { action: '', ownerRole: '', reviewDay: '' } },
    });
    expect(kept.core.primaryNextAction).toMatchObject({ action: 'Zahlung prüfen', derived: false });
    const derived = applyCaseUpdate(createCaseState(), {
      nextActions: [{ action: 'Beleg anfordern', role: 'Buchhaltung' }],
    });
    const later = applyCaseUpdate(derived, {
      nextActions: [{ action: 'Beleg prüfen', role: 'Buchhaltung' }],
      caseCore: { primaryNextAction: { action: '', ownerRole: '', reviewDay: '' } },
    });
    expect(later.core.primaryNextAction).toMatchObject({ action: 'Beleg prüfen', derived: true });
  });
});

// UAT KF-INV-01 run d, T3: right after the invoice went out the case read "keiner", so the review
// day came after 3 instead of 7 days. The class is what the case waits for, not who acts next.
describe('the blocker class while a third party is awaited', () => {
  const { UPDATE_INSTRUCTION, PROPOSED_REVIEW_DAYS } = require('../src/case-core');

  test('the instruction defines the class by what the case waits for', () => {
    const rule = String(UPDATE_INSTRUCTION);
    expect(rule).toMatch(/worauf der Fall gerade wartet, nicht wer als Nächstes handelt/);
    expect(rule).toMatch(/rueckmeldung_extern, auch wenn die nächste Aktion das Nachhalten ist/);
  });

  test('waiting on a third party proposes the longer review day', () => {
    expect(PROPOSED_REVIEW_DAYS.rueckmeldung_extern).toBeGreaterThan(PROPOSED_REVIEW_DAYS.keiner);
  });
});

// UAT 2026-12-24-e: "Rechnung … raus. Damit ist der Fall erledigt." was once read as no closure
// request at all, and twice as blocker keiner after the refused closure. A claimed closure without
// evidence is still a closure request, and the case still waits on something.
describe('a claimed closure together with an intermediate step', () => {
  const { UPDATE_INSTRUCTION } = require('../src/case-core');

  test('the instruction asks for close even when the message also reports a dispatch', () => {
    const rule = String(UPDATE_INSTRUCTION);
    expect(rule).toMatch(
      /auch wenn dieselbe Nachricht zugleich einen Zwischenschritt wie einen Versand meldet/
    );
    expect(rule).toMatch(/prüft das System anhand von closureEvidence/);
  });

  test('the instruction never allows blocker keiner after an unbacked closure claim', () => {
    expect(String(UPDATE_INSTRUCTION)).toMatch(
      /ohne dass jedes Abschlusskriterium belegt ist, wartet der Fall weiter, dann nie keiner/
    );
  });
});

// UAT 2026-12-24-e / 2026-12-25-f: after a refused closure the blocker class was keiner in 2 of 6
// runs. A refused closure means the case still waits on its missing evidence.
describe('the blocker class after a refused closure', () => {
  const { applyCaseUpdate, createCaseState } = require('../src/case-state');
  const { coreView } = require('../src/case-core');

  const opened = () =>
    applyCaseUpdate(createCaseState(), {
      workIntent: { object: 'Mandat 4711', task: 'abrechnen' },
      claims: [{ statement: 'Stunden erbracht', evidenceRefs: ['n1'] }],
      newEvidence: [{ ref: 'n1', source: 'Nachricht', kind: 'user_reported', content: 'SN-11' }],
      caseCore: { targetState: 'Geld ist da', blockerClass: 'rueckmeldung_extern' },
      closureCriteria: ['Das Geld ist eingegangen.'],
    });

  test('keiner after a refused closure keeps the class the case had', () => {
    const state = applyCaseUpdate(opened(), {
      caseCore: { blockerClass: 'keiner' },
      lifecycleRequest: { kind: 'close', basis: 'Damit ist der Fall erledigt.' },
    });
    const view = coreView(state);
    expect(view.lifecycle.state).toBe('open');
    expect(view.lifecycle.closureBlocked).toBeTruthy();
    expect(view.blockerClass).toBe('rueckmeldung_extern');
  });

  test('without an earlier class the missing evidence counts as a missing statement', () => {
    const base = opened();
    base.core.blockerClass = 'keiner';
    const state = applyCaseUpdate(base, {
      caseCore: { blockerClass: 'keiner' },
      lifecycleRequest: { kind: 'close', basis: 'erledigt' },
    });
    expect(coreView(state).blockerClass).toBe('angabe_fehlt');
  });

  test('keiner stays when no closure was refused', () => {
    const state = applyCaseUpdate(opened(), { caseCore: { blockerClass: 'keiner' } });
    expect(coreView(state).blockerClass).toBe('keiner');
  });
});
