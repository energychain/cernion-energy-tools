'use strict';

// Klärfall-Kern VL-26: backlog and aging per role over stored cases (synthetic values).
const { backlog, backlogEvidence } = require('../src/case-backlog');
const { mayReadMetrics } = require('../src/pilot-metrics');

const NOW = Date.parse('2027-01-20T10:00:00.000Z');

const doc = (
  caseId,
  {
    created = '2027-01-15T08:00:00.000Z',
    updated = created,
    role = 'Buchhaltung',
    blocker = 'keiner',
    reviewDay = '',
    state = 'open',
    controlDay = '',
  } = {}
) => ({
  caseId,
  createdAt: created,
  updatedAt: updated,
  caseState: {
    workIntent: { object: 'Rechnung', task: 'nachhalten', processFamily: 'Abrechnung' },
    nextActions: controlDay ? [{ action: 'Nachfassen', role, controlDay }] : [],
    core: {
      lastSecuredStep: { step: 'Rechnung versendet', evidenceIds: ['E1'], turn: 1 },
      targetState: 'Zahlung verbucht',
      blockerClass: blocker,
      primaryNextAction: { action: 'Zahlungseingang prüfen', ownerRole: role, reviewDay },
    },
    lifecycle: { state, closedTurn: null, closureBlocked: null, history: [] },
  },
});

const docs = [
  doc('c1', { blocker: 'rueckmeldung_extern', reviewDay: '2027-01-10' }),
  doc('c2', {
    created: '2026-11-01T08:00:00.000Z',
    updated: '2026-12-01T08:00:00.000Z',
    role: 'Mandatsführung',
    blocker: 'entscheidung_offen',
  }),
  doc('c3', { state: 'closed' }),
  doc('c4', { state: 'reopened', reviewDay: '2027-02-01', blocker: 'datenfehler' }),
  doc('c5', { controlDay: '2027-01-18' }),
];

describe('case backlog (VL-26)', () => {
  test('ages cases, flags overdue reviews and leaves closed cases out of the list', () => {
    const out = backlog(docs, { now: NOW });
    expect(out.cases.map((row) => row.caseId)).toEqual(['c1', 'c5', 'c2', 'c4']);
    const [c1, c5, c2] = out.cases;
    expect(c1).toMatchObject({
      ageDays: 5,
      blockerFamily: 'wartet auf Rückmeldung',
      reviewDay: '2027-01-10',
      reviewOverdueDays: 10,
      lastSecuredStep: 'Rechnung versendet',
      targetState: 'Zahlung verbucht',
    });
    // Without a review day on the primary next action, the earliest control day counts.
    expect(c5).toMatchObject({ reviewDay: '2027-01-18', reviewOverdueDays: 2 });
    expect(c2).toMatchObject({ ageDays: 80, idleDays: 50, reviewDay: '', role: 'Mandatsführung' });
    expect(out.summary).toEqual({
      total: 5,
      byState: { open: 3, closed: 1, reopened: 1 },
      waiting: 3,
      reviewOverdue: 2,
      withoutReviewDay: 1,
      byBlockerFamily: {
        'wartet auf Rückmeldung': 1,
        'wartet auf Entscheidung': 1,
        Störung: 1,
        'kein Hemmnis': 1,
      },
      byAge: { 'bis 7 Tage': 3, 'über 30 Tage': 1 },
    });
    expect(out.roles).toEqual([
      { role: 'Buchhaltung', open: 3, waiting: 2, reviewOverdue: 2 },
      { role: 'Mandatsführung', open: 1, waiting: 1, reviewOverdue: 0 },
    ]);
  });

  test('narrows to a role and lists closed cases on request', () => {
    const out = backlog(docs, { now: NOW, role: 'buchhaltung', includeClosed: true });
    expect(out.cases.map((row) => row.caseId).toSorted()).toEqual(['c1', 'c3', 'c4', 'c5']);
    expect(out.summary.total).toBe(4);
  });

  test('a case stored before the core has defaults', () => {
    const out = backlog([{ caseId: 'old', createdAt: '2027-01-19T08:00:00.000Z', caseState: {} }], {
      now: NOW,
    });
    expect(out.cases[0]).toMatchObject({
      state: 'open',
      blockerClass: 'keiner',
      reviewDay: '',
      reviewOverdueDays: null,
      ageDays: 1,
    });
  });

  test('chat evidence names figures for management roles only', () => {
    const text = backlogEvidence(docs, ['ROLE_PROCESS_OWNER'], {
      now: NOW,
      mayRead: mayReadMetrics,
    });
    expect(text).toContain('Fälle: 5 (offen 3, wieder geöffnet 1, abgeschlossen 1).');
    expect(text).toContain('Wiedervorlage 2027-01-10 seit 10 Tagen überfällig');
    expect(text).toContain('Je Rolle: Buchhaltung 3 offen (2 wartend, 2 überfällig)');
    const denied = backlogEvidence(docs, ['ROLE_GRID_OPERATOR'], {
      now: NOW,
      mayRead: mayReadMetrics,
    });
    expect(denied).toContain('nicht ausgewiesen');
    expect(denied).not.toContain('c1');
    expect(
      backlogEvidence(docs, ['ROLE_ADMIN'], { now: NOW, role: 'Vertrieb', mayRead: mayReadMetrics })
    ).toContain('Keine Fälle für diese Rolle.');
  });
});
