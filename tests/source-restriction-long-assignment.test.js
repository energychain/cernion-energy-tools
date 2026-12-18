'use strict';

// T5 re-consultation (synthetic reconstruction): a source restriction to the attached files is
// recognized and holds (D5); a multi-part assignment over attached files is answered by the
// regular answer with its outline, not by the fixed asynchronous review form (D6).
const {
  sourceRestriction,
  attachedOnly,
  restrictedEvidence,
  SCHEMAS,
} = require('../src/workbench-communication');
const { multiPartAssignment } = require('../src/workbench-document-flow');

describe('D5 source restriction to the attached files', () => {
  test('is part of the understanding schema with a revocable scope', () => {
    expect(SCHEMAS.sourceRestriction.properties.scope.enum).toEqual([
      'unchanged',
      'attached_only',
      'any',
    ]);
  });

  test('needs a literal basis, holds for later turns and can be lifted', () => {
    const message = 'Verwende ausschließlich die beigefügten Dateien.';
    const set = sourceRestriction(
      { scope: 'attached_only', basis: 'ausschließlich die beigefügten Dateien' },
      null,
      message
    );
    expect(set.scope).toBe('attached_only');
    expect(sourceRestriction({ scope: 'attached_only', basis: 'erfunden' }, null, message)).toEqual(
      { scope: 'unchanged', basis: '' }
    );
    const kept = sourceRestriction({ scope: 'unchanged', basis: '' }, set, 'Weiter mit Teil B.');
    expect(kept.scope).toBe('attached_only');
    const lifted = sourceRestriction(
      { scope: 'any', basis: 'auch andere Quellen' },
      set,
      'Nutze jetzt auch andere Quellen.'
    );
    expect(lifted.scope).toBe('any');
    expect(attachedOnly({ sourceRestriction: lifted })).toBe(false);
    expect(attachedOnly({ sourceRestriction: kept })).toBe(true);
  });

  test('only the case files of this conversation stay answer evidence', () => {
    const evidence = [
      {
        retrievalSource: 'documents',
        metadata: { ownConversation: true, documentInventory: true },
      },
      { retrievalSource: 'documents', metadata: { ownConversation: true, sectionId: '0' } },
      { retrievalSource: 'documents', metadata: { name: 'Datei eines anderen Falls' } },
      { retrievalSource: 'skills', metadata: { name: 'Skill beispiel v1' } },
      { retrievalSource: 'micro-agent', metadata: { answerOnly: 'micro-agent' } },
      { retrievalSource: 'cases', source: 'cases', metadata: { caseId: 'case-x' } },
      { retrievalSource: 'knowledge-register', metadata: {} },
      { retrievalSource: 'tenant-memory', metadata: { ownConversation: true } },
    ];
    expect(restrictedEvidence(evidence)).toEqual(evidence.slice(0, 2));
  });
});

describe('D6 multi-part assignment over attached files', () => {
  test('an analysis request, several sub-questions or several ordered parts count', () => {
    expect(multiPartAssignment({ analysisRequest: { asked: true, questions: [] } })).toBe(true);
    expect(
      multiPartAssignment({ analysisRequest: { asked: false, questions: ['Frage 1', 'Frage 2'] } })
    ).toBe(true);
    expect(
      multiPartAssignment({
        requestedOutput: {
          requested: true,
          parts: [{ heading: 'Ausgabe', sections: ['A', 'B', 'C'] }],
        },
      })
    ).toBe(true);
    expect(
      multiPartAssignment({
        requestedOutput: { requested: true, parts: [{ heading: 'A' }, { heading: 'B' }] },
      })
    ).toBe(true);
  });

  test('a single ordered review work product is no multi-part assignment', () => {
    expect(
      multiPartAssignment({
        requestedOutput: { requested: true, kind: 'internal', parts: [] },
      })
    ).toBe(false);
    expect(
      multiPartAssignment({
        requestedOutput: { requested: true, parts: [{ heading: 'Stellungnahme', sections: [] }] },
      })
    ).toBe(false);
    expect(
      multiPartAssignment({
        requestedOutput: { requested: false, parts: [{ sections: ['A', 'B'] }] },
      })
    ).toBe(false);
  });
});
