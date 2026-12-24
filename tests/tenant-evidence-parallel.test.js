'use strict';

// Scope phase tempo: the stored-material sources are read side by side and their reads of the
// selected sources too (prod 2026-12-22: 70–80 s in scopeCoreMs for a named case).

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('candidate sources', () => {
  const { evidenceCandidates } = require('../src/tenant-evidence-sources');

  test('run in parallel, keep their order and lap per source', async () => {
    const pending = new Map();
    const ctx = {
      broker: {
        getLocalService: (name) =>
          ({
            'project-manifest': { schema: { actions: {} } },
            'knowledge-rag': { schema: { actions: { documentEvidenceCandidates: {} } } },
            dataset: { schema: { actions: { evidenceCandidates: {} } } },
          })[name] || null,
      },
      call: jest.fn((name) => {
        const next = deferred();
        pending.set(name, next);
        return next.promise;
      }),
    };
    const laps = [];
    const job = evidenceCandidates(ctx, 'Frage', {
      laps: () => (name) => laps.push(name),
    });
    await flush();
    // All three reads started before any of them returned.
    expect([...pending.keys()]).toEqual([
      'project-manifest.candidates',
      'knowledge-rag.documentEvidenceCandidates',
      'dataset.evidenceCandidates',
    ]);
    pending.get('dataset.evidenceCandidates').resolve([{ id: 'ds', sourceType: 'dataset' }]);
    pending
      .get('knowledge-rag.documentEvidenceCandidates')
      .resolve([{ id: 'doc', sourceType: 'document' }]);
    pending.get('project-manifest.candidates').resolve([{ id: 'p' }]);
    const candidates = await job;
    expect(candidates.map((candidate) => candidate.id)).toEqual(['p', 'doc', 'ds']);
    expect(laps.sort((a, b) => a.localeCompare(b))).toEqual([
      'scopeCoreDatasetSourceMs',
      'scopeCoreDocumentSourceMs',
      'scopeCoreProjectSourceMs',
    ]);
  });
});

describe('selected sources', () => {
  beforeEach(() => jest.resetModules());

  test('are read in parallel, in the order of the selection, with sub-laps', async () => {
    const reads = [];
    jest.doMock('../src/tenant-evidence-sources', () => ({
      evidenceCandidates: jest.fn(async () => [
        { id: 'p1', projectId: 'p1', sourceType: 'project', title: 'Akte 1' },
        { id: 'p2', projectId: 'p2', sourceType: 'project', title: 'Akte 2' },
      ]),
      readEvidenceSource: jest.fn((_ctx, candidate) => {
        const next = deferred();
        reads.push({ id: candidate.id, ...next });
        return next.promise;
      }),
    }));
    jest.doMock('../src/dataset-routing', () => ({
      selectProjectCandidates: (candidates) => candidates,
    }));
    const llm = require('../src/llm-client');
    const structured = jest.spyOn(llm, 'generateStructured');
    const { projectManifestAnswer } = require('../src/project-manifest-evidence');
    const laps = [];
    const job = projectManifestAnswer(
      { broker: { getLocalService: () => null }, params: {} },
      'Was steht in den Akten?',
      { laps: () => (name) => laps.push(name) }
    );
    await flush();
    expect(reads.map((read) => read.id)).toEqual(['p1', 'p2']);
    reads[1].resolve({ title: 'Akte 2', evidence: [{ value: 'zwei' }], gaps: [], trace: [] });
    reads[0].resolve({ title: 'Akte 1', evidence: [{ value: 'eins' }], gaps: [], trace: [] });
    const result = await job;
    // Project files only: the first selected file answers, as before.
    expect(result.title).toBe('Akte 1');
    expect(result.responseText).toContain('eins');
    expect(laps).toEqual(['scopeCoreCandidatesMs', 'scopeCoreReadMs']);
    // Project files of the tenant need no scope judgement: no model call on this path.
    expect(structured).not.toHaveBeenCalled();
  });

  test('a resolved follow-up judges the request kind with a single model call', async () => {
    const other = (id) => ({
      id,
      projectId: id,
      sourceId: id,
      sourceType: 'document',
      title: id,
      provenance: { conversationId: 'other-chat' },
    });
    jest.doMock('../src/tenant-evidence-sources', () => ({
      evidenceCandidates: jest.fn(async () => [other('d1')]),
      readEvidenceSource: jest.fn(async (_ctx, candidate) => ({
        title: candidate.title,
        evidence: [{ value: 'Inhalt', metadata: {} }],
        gaps: [],
        trace: [],
      })),
    }));
    jest.doMock('../src/dataset-routing', () => ({
      selectProjectCandidates: (candidates, _question, options) => {
        options.onRanked?.([]);
        return options.relatedSourceIds?.length ? candidates : [];
      },
    }));
    jest.doMock('../src/tenant-evidence-question', () => ({
      contextualEvidenceQuestion: jest.fn(async () => ({
        question: 'Frage d1',
        sourceIds: ['d1'],
        subjectMatchedIds: [],
      })),
      evidenceRequestKind: jest.fn(async () => ({
        contentRequested: true,
        conversationOnly: false,
        storedKnowledge: true,
      })),
    }));
    const question = require('../src/tenant-evidence-question');
    const { projectManifestAnswer } = require('../src/project-manifest-evidence');
    const laps = [];
    const result = await projectManifestAnswer(
      { broker: { getLocalService: () => null }, params: { conversationId: 'this-chat' } },
      'Und was steht darin?',
      { currentConversationId: 'this-chat', laps: () => (name) => laps.push(name) }
    );
    expect(result.evidence).toHaveLength(1);
    expect(question.evidenceRequestKind).toHaveBeenCalledTimes(1);
    expect(laps).toEqual([
      'scopeCoreCandidatesMs',
      'scopeCoreContextualMs',
      'scopeCoreKindMs',
      'scopeCoreReadMs',
    ]);
  });
});
