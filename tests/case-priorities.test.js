'use strict';

const { priorities, deadlineDate } = require('../src/case-priorities');
const { normalizeModel } = require('../src/org-model');

const NOW = Date.parse('2026-12-07T10:00:00.000Z');

const doc = (
  caseId,
  { urgency = 'normal', deadline = '', route = 'Messwesen', alt = [] } = {}
) => ({
  caseId,
  createdAt: '2026-12-01T08:00:00.000Z',
  caseState: {
    workIntent: {
      object: 'Messwertreihe',
      task: 'prüfen',
      processFamily: 'Messwesen',
      urgency,
      deadline,
      primaryRoute: route,
      alternativeRoutes: alt,
    },
  },
});

const model = normalizeModel({
  assignments: [
    { processFamily: 'Messwesen', function: 'Messwesen', kind: 'main', capacity: 2 },
    { processFamily: 'Messwesen', function: 'Marktkommunikation', kind: 'deputy', capacity: 5 },
  ],
});

describe('prioritised routing (FR-ROU-006)', () => {
  test('orders by urgency, then deadline, and names the reasons', () => {
    const out = priorities(
      [
        doc('c1', { urgency: 'normal', deadline: '2026-12-20' }),
        doc('c2', { urgency: 'hoch', deadline: '2026-12-30' }),
        doc('c3', { urgency: 'normal', deadline: '09.12.2026' }),
      ],
      { now: NOW }
    );
    expect(out.cases.map((row) => row.caseId)).toEqual(['c2', 'c3', 'c1']);
    expect(out.cases[1].reasons).toContain('Frist morgen');
    expect(out.note).toContain('keine Bewertung einzelner Personen');
  });

  test('flags a function over its capacity and suggests a route with free capacity', () => {
    const docs = ['a', 'b', 'c'].map((id) => doc(id, { alt: ['Marktkommunikation'] }));
    const out = priorities(docs, { model, now: NOW });
    expect(out.functions).toEqual([
      { function: 'Messwesen', open: 3, capacity: 2, overloaded: true },
    ]);
    expect(out.cases[0].suggestedFunction).toBe('Marktkommunikation');
    expect(out.cases[0].reasons.join(' ')).toContain('über Kapazität (3 von 2)');
  });

  test('without capacity or a fixed date nothing is invented', () => {
    const out = priorities([doc('x', { deadline: 'in fünf Tagen' })], { now: NOW });
    expect(out.cases[0]).toMatchObject({ daysLeft: null, suggestedFunction: null });
    expect(out.cases[0].reasons).toContain('Frist in fünf Tagen (ohne festes Datum)');
    expect(out.functions[0].capacity).toBeNull();
    expect(JSON.stringify(out)).not.toMatch(/actorId|userId/);
  });

  test('each case shows its route, confidence, uncertainty, owner gap and HITL status', () => {
    const open = doc('g', { route: '' });
    open.caseState.workIntent.confidence = 0.4;
    open.caseState.workIntent.openUncertainties = ['Marktrolle offen'];
    open.caseState.triageRequest = { itemId: 'h-1', role: 'ROLE_TENANT_ADMIN', atTurn: 1 };
    const [row] = priorities([open], { now: NOW }).cases;
    expect(row).toMatchObject({
      function: '',
      confidence: 0.4,
      uncertainties: ['Marktrolle offen'],
      ownerGap: true,
      hitl: [{ kind: 'routing-triage', itemId: 'h-1', role: 'ROLE_TENANT_ADMIN' }],
    });
  });

  test('reads only calendar dates as deadlines', () => {
    expect(deadlineDate('bis 2026-12-09')).toBe(Date.UTC(2026, 11, 9));
    expect(deadlineDate('am 9.12.2026')).toBe(Date.UTC(2026, 11, 9));
    expect(deadlineDate('nächste Woche')).toBeNull();
  });

  test('the model rejects an invalid capacity', () => {
    expect(() =>
      normalizeModel({
        assignments: [{ processFamily: 'P', function: 'F', capacity: -1 }],
      })
    ).toThrow(/capacity/);
  });
});
