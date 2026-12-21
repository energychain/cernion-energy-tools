'use strict';

// UAT COR-004 after #276 (20.12.), synthetic: a case shown by its number carries its record,
// including a note taken over from the case it was merged with. The answer read the case hit
// whole; the review did not, struck the taken-over note as unbacked, and the note never appeared.

const { wholeTurnEvidence, reviewTurnReply } = require('../src/workbench-case-state');
const { applyCaseUpdate, createCaseState } = require('../src/case-state');

const caseHit = {
  source: 'cases',
  value: [
    'Fall F-1: Rechnungsklärung SYN-VG-1',
    'Notizen und Belege:',
    '- Der Lieferant SYN-L-1 hat telefonisch bestätigt. (übernommen aus F-2)',
  ].join('\n'),
  metadata: { name: 'Fall F-1', displayRef: 'F-1' },
};
const skill = (title, section) => ({
  source: 'skills',
  title,
  value: `Schritt aus ${section}`,
  metadata: { keepWhole: true, sectionTitle: section },
});
const passage = { source: 'knowledge-rag', value: 'Ein Fundstück.', metadata: {} };

describe('the review sees what the answer read whole', () => {
  test('a case hit is review evidence, before material marked whole; plain passages are not', () => {
    const items = wholeTurnEvidence([skill('Methode', 'Ablauf'), passage, caseHit]);
    expect(items.map((item) => item.source)).toEqual(['Fall F-1', 'Methode']);
    expect(items[0].content).toContain('(übernommen aus F-2)');
    expect(items[1].content).toBe('## Ablauf\nSchritt aus Ablauf');
  });

  test('the review prompt carries the taken-over note of the case record', async () => {
    const llm = require('../src/llm-client');
    const spy = jest
      .spyOn(llm, 'generateStructured')
      .mockResolvedValue({ issues: [], revisedReply: '', unbacked: [] });
    try {
      const state = applyCaseUpdate(createCaseState(), {
        workIntent: { object: 'Fall F-1', task: 'anzeigen' },
      });
      await reviewTurnReply({ responseText: 'Notiz: telefonisch bestätigt (aus F-2).' }, state, {
        tenantId: 't1',
        evidence: [caseHit],
        message: 'Zeig mir alle Notizen von Fall F-1.',
      });
      const review = JSON.parse(spy.mock.calls[0][1]);
      expect(JSON.stringify(review.evidence)).toContain('übernommen aus F-2');
    } finally {
      spy.mockRestore();
    }
  });
});
