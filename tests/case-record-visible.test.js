'use strict';

const assignment = require('../src/case-unmerge-assignment');
const { createCaseState } = require('../src/case-state');
const { caseRecord, renderCaseMemory } = require('../src/workbench-case-search');

// RFP FR-COR-004, UAT COR-004 (18.12.): a note taken over into both cases on separation did not
// appear when the separated case was shown by its number; only the turn memory was rendered.
describe('a case shown by its number lists its notes and tasks', () => {
  const joint = () => ({
    ...createCaseState(),
    turn: 5,
    evidence: [
      { id: 'E1', kind: 'user_reported', source: 'Person', content: 'Reklamation Betrag', turn: 1 },
      {
        id: 'E2',
        kind: 'user_reported',
        source: 'Telefonat',
        content: 'Betrag und Gutschrift hängen zusammen',
        turn: 4,
      },
    ],
    nextActions: [{ actionId: 'A1', action: 'Gutschrift prüfen', updatedAtTurn: 4 }],
  });
  const refs = { currentRef: 'F-362', separatedRef: 'F-361' };
  const memory = { topic: 'Gutschrift SYN-GS-7', situation: 'Prüfung offen' };

  test('the separated case shows the note it received, with its origin', () => {
    const items = assignment.addedSince(joint(), 3);
    const { separated, current } = assignment.applyAssignment({
      current: joint(),
      separated: null,
      items,
      targetOf: () => 'both',
      refs,
    });
    const own = renderCaseMemory({ memory, record: caseRecord(separated) }, 'F-361');
    expect(own).toContain('Notizen und Belege:');
    expect(own).toContain(
      '- Betrag und Gutschrift hängen zusammen — Quelle: Telefonat (übernommen aus F-362)'
    );
    expect(own).toContain('Aufgaben:\n- Gutschrift prüfen (übernommen aus F-362)');
    expect(own).not.toMatch(/\bE\d+\b|\bA\d+\b/u);
    const target = renderCaseMemory({ memory, record: caseRecord(current) }, 'F-362');
    expect(target).toContain('- Reklamation Betrag — Quelle: Person');
    expect(target).toContain('- Betrag und Gutschrift hängen zusammen — Quelle: Telefonat');
  });

  test('a note moved to the separated case is shown there, not in the joint case', () => {
    const items = assignment.addedSince(joint(), 3);
    const { current } = assignment.applyAssignment({
      current: joint(),
      separated: null,
      items,
      targetOf: () => 'separated',
      refs,
    });
    const text = renderCaseMemory({ memory, record: caseRecord(current) }, 'F-362');
    expect(text).toContain('Reklamation Betrag');
    expect(text).not.toContain('hängen zusammen');
    expect(text).not.toContain('Aufgaben:');
  });

  test('without notes or tasks nothing is added; forbidden wording stays masked', () => {
    expect(caseRecord(null)).toBeNull();
    expect(caseRecord(createCaseState())).toBeNull();
    expect(renderCaseMemory({ memory }, 'F-1')).not.toContain('Notizen');
    const text = renderCaseMemory({ memory, record: caseRecord(joint()) }, 'F-362', null, {
      forbiddenTerms: ['Gutschrift'],
    });
    expect(text).not.toContain('Gutschrift prüfen');
    expect(text).toContain('nach Gesprächsvorgabe noch einzuordnen');
  });

  test('the requested sections layout keeps the record below the sections', () => {
    const text = renderCaseMemory({ memory, record: caseRecord(joint()) }, 'F-362', {
      title: '',
      sections: ['Thema', 'Stand'],
      columns: [],
    });
    expect(text.indexOf('### Stand')).toBeLessThan(text.indexOf('Notizen und Belege:'));
  });
});
