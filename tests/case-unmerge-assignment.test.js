'use strict';

const assignment = require('../src/case-unmerge-assignment');
const { createCaseState, caseStateView } = require('../src/case-state');

// RFP FR-COR-004, UAT COR-004 edge case: material added after a merge is assigned on separation.
describe('assigning material added after a merge', () => {
  const joint = () => ({
    ...createCaseState(),
    turn: 5,
    evidence: [
      { id: 'E1', kind: 'user_reported', source: 'Person', content: 'Reklamation Betrag', turn: 1 },
      {
        id: 'E2',
        kind: 'user_reported',
        source: 'Person',
        content: 'Gutschrift bestätigt',
        turn: 4,
      },
    ],
    claims: [
      {
        id: 'C1',
        statement: 'Betrag und Gutschrift hängen zusammen',
        basis: 'user_reported',
        evidenceIds: ['E2'],
        status: 'current',
        history: [],
        turn: 4,
      },
    ],
    nextActions: [
      { actionId: 'A1', action: 'Betrag prüfen', updatedAtTurn: 1 },
      { actionId: 'A2', action: 'Gutschrift buchen vorbereiten', updatedAtTurn: 4 },
    ],
  });
  const refs = { currentRef: 'F-360', separatedRef: 'F-359' };

  test('lists only what came after the merge; without the merge turn nothing can be told apart', () => {
    const items = assignment.addedSince(joint(), 3);
    expect(items.map((item) => [item.n, item.kind, item.id])).toEqual([
      [1, 'evidence', 'E2'],
      [2, 'task', 'A2'],
    ]);
    expect(assignment.addedSince(joint(), undefined)).toBeNull();
    expect(assignment.question(items, refs)).toContain('1. Notiz/Beleg: Gutschrift bestätigt');
  });

  test('is complete only when every listed item has a place', () => {
    const items = assignment.addedSince(joint(), 3);
    expect(assignment.assignmentOf(items, [{ item: 1, to: 'separated' }]).complete).toBe(false);
    expect(
      assignment.assignmentOf(items, [
        { item: 1, to: 'separated' },
        { item: 2, to: 'unknown' },
      ]).complete
    ).toBe(false);
    expect(
      assignment.assignmentOf(items, [
        { item: 1, to: 'separated' },
        { item: 2, to: 'both' },
      ]).complete
    ).toBe(true);
  });

  test('moves, copies or keeps each item; nothing is deleted and the copy names its origin', () => {
    const items = assignment.addedSince(joint(), 3);
    const { targetOf } = assignment.assignmentOf(items, [
      { item: 1, to: 'separated' },
      { item: 2, to: 'both' },
    ]);
    const separated = {
      ...createCaseState(),
      turn: 2,
      evidence: [{ id: 'E1', content: 'Gutschrift gefordert', turn: 1 }],
    };
    const result = assignment.applyAssignment({
      current: joint(),
      separated,
      items,
      targetOf,
      refs,
    });
    expect(result.current.evidence.find((row) => row.id === 'E2')).toMatchObject({
      separatedTo: 'F-359',
      content: 'Gutschrift bestätigt',
    });
    expect(result.separated.evidence[1]).toMatchObject({
      id: 'E2',
      content: 'Gutschrift bestätigt',
      copiedFrom: { case: 'F-360', id: 'E2' },
    });
    expect(result.current.nextActions.map((row) => row.actionId)).toEqual(['A1', 'A2']);
    expect(result.separated.nextActions[0]).toMatchObject({
      actionId: 'A1',
      action: 'Gutschrift buchen vorbereiten',
      copiedFrom: { case: 'F-360', id: 'A2' },
    });
    expect(result.record).toEqual([
      { n: 1, kind: 'evidence', id: 'E2', to: 'separated' },
      { n: 2, kind: 'task', id: 'A2', to: 'both' },
    ]);
    // The moved note no longer carries a claim of the joint case.
    expect(caseStateView(result.current).claims).toEqual([]);
    expect(assignment.addedSince(result.current, 3).map((item) => item.id)).toEqual(['A2']);
  });

  test('a task moved to the separated case leaves the joint case', () => {
    const items = assignment.addedSince(joint(), 3);
    const { targetOf } = assignment.assignmentOf(items, [
      { item: 1, to: 'current' },
      { item: 2, to: 'separated' },
    ]);
    const result = assignment.applyAssignment({
      current: joint(),
      separated: null,
      items,
      targetOf,
      refs,
    });
    expect(result.current.nextActions.map((row) => row.actionId)).toEqual(['A1']);
    expect(result.current.evidence.every((row) => !row.separatedTo)).toBe(true);
    expect(result.separated.nextActions.map((row) => row.action)).toEqual([
      'Gutschrift buchen vorbereiten',
    ]);
  });
});
