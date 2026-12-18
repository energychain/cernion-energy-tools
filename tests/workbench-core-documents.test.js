'use strict';

jest.mock('../src/workbench-document', () => {
  const documents = () => [
    {
      id: 'doc-1',
      name: 'archiv.png',
      text: `# Treffer\n${'Zeile mit Referenz REQ-1. '.repeat(90)}`,
    },
    { id: 'doc-2', name: 'leer.pdf', text: '   ' },
  ];
  return {
    ...jest.requireActual('../src/workbench-document'),
    attachDocuments: jest.fn(async () => []),
    loadDocuments: jest.fn(async () => documents()),
    loadCaseDocuments: jest.fn(async () => ({ documents: documents(), unavailable: [] })),
  };
});
jest.mock('../src/workbench-document-question', () => ({
  ...jest.requireActual('../src/workbench-document-question'),
  documentQuestion: jest.fn(async () => ({ responseText: 'Dokumentantwort' })),
}));
const { documentReply, caseDocumentEvidence } = require('../src/workbench-document-flow');
const { documentQuestion } = require('../src/workbench-document-question');

const run = (question, situation = {}) =>
  documentReply(
    { store: {}, broker: { getLocalService: () => null }, logger: {} },
    { meta: {} },
    {
      p: { tenantId: 'tenant-core', roles: [] },
      envelope: { userRequest: question, conversationId: 'c' },
      caseId: 'case-1',
      situation,
      retrieval: { evidence: [] },
    }
  );

afterEach(() => {
  delete process.env.WORKBENCH_CONVERSATION_CORE;
  jest.clearAllMocks();
});

test('conversation core: case documents become evidence of the regular answer', async () => {
  process.env.WORKBENCH_CONVERSATION_CORE = 'tenant-core';
  const result = await run('Was ändert die negative Suche an der Einordnung?');
  expect(documentQuestion).not.toHaveBeenCalled();
  expect(result.caseDocuments.length).toBeGreaterThan(1);
  // First the inventory of every attachment, then the sections.
  expect(result.caseDocuments[0].metadata).toMatchObject({ documentInventory: true });
  expect(result.caseDocuments[1]).toMatchObject({
    source: 'archiv.png',
    retrievalSource: 'documents',
    metadata: { ownConversation: true, sourceId: 'doc-1', sectionId: '0' },
  });
  expect(result.caseDocuments.every((hit) => hit.value.length <= 1500)).toBe(true);
  expect(result.caseDocuments.some((hit) => hit.source === 'leer.pdf')).toBe(false);
});

test('conversation core: a question that mentions a check is no ordered document review', async () => {
  process.env.WORKBENCH_CONVERSATION_CORE = 'tenant-core';
  const result = await run(
    'Gleiche ihn mit dem bisherigen Stand ab. Welche Aussagen sind belastbar und welche Prüfung fehlt noch?',
    { turnKind: 'review', requestedOutput: { requested: false } }
  );
  expect(result.caseDocuments.length).toBeGreaterThan(0);
  expect(documentQuestion).not.toHaveBeenCalled();
});

test('conversation core: an ordered review work product leaves the case-document answer', async () => {
  process.env.WORKBENCH_CONVERSATION_CORE = 'tenant-core';
  // The review path itself needs the conversation store, which this unit setup does not provide;
  // what matters here is that the case-document shortcut is not taken.
  const result = await run('Erstelle eine Stellungnahme zu den Unterlagen.', {
    turnKind: 'review',
    requestedOutput: { requested: true, kind: 'internal', parts: [] },
  }).catch(() => ({}));
  expect(result?.caseDocuments).toBeUndefined();
});

test('conversation core: an ordered multi-part review over the files stays with the regular answer', async () => {
  process.env.WORKBENCH_CONVERSATION_CORE = 'tenant-core';
  // T5 18.12. (synthetic): a review with an ordered output A–H and a draft word goes to the
  // regular answer with the case documents, not to the asynchronous review form.
  const result = await run('Prüfe die Unterlagen und erstelle einen Entwurf. Ausgabe: A bis C.', {
    turnKind: 'review',
    requestedOutput: {
      requested: true,
      kind: 'internal',
      parts: [{ heading: 'Ausgabe', sections: ['A', 'B', 'C'] }],
    },
  });
  expect(result.caseDocuments[0].metadata).toMatchObject({ documentInventory: true });
  expect(documentQuestion).not.toHaveBeenCalled();
});

test('without the core the document question path answers as before', async () => {
  const result = await run('Was ändert die negative Suche an der Einordnung?');
  expect(documentQuestion).toHaveBeenCalled();
  expect(result.responseText).toBe('Dokumentantwort');
});

test('the number of document sections is bounded', () => {
  const many = Array.from({ length: 40 }, (_, index) => ({
    id: `d${index}`,
    name: `d${index}`,
    text: 'Inhalt',
  }));
  // The inventory of all attachments plus at most 24 sections.
  expect(caseDocumentEvidence(many)).toHaveLength(25);
});
