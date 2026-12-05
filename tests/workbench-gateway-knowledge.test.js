'use strict';

const { collectGatewayKnowledge } = require('../src/workbench-gateway-knowledge');

describe('knowledge gateway as a workbench source (AP4)', () => {
  test('searches with the person meta and keeps the citation', async () => {
    const call = jest.fn().mockResolvedValue({
      queryId: 'q1',
      results: [
        {
          citationId: 'cit_1',
          knowledgeBaseId: 'kb_1',
          documentId: 'doc_1',
          content: 'Transportquittung und fachliche Rückmeldung sind getrennte Belegarten.',
          title: 'Prozessbeschreibung',
          score: 0.71,
          location: { chunkIndex: 2, section: 'Belegarten' },
          source: { name: 'process.md', sha256: 'sha256:abc' },
        },
      ],
    });
    const meta = { apiToken: { tenantId: 't', id: 'a' } };
    const ctx = { broker: { getLocalService: () => ({}) }, call, meta };
    const result = await collectGatewayKnowledge(ctx, { question: 'Belegarten?', timeoutMs: 900 });
    expect(call).toHaveBeenCalledWith(
      'knowledge-gateway.search',
      expect.objectContaining({ question: 'Belegarten?' }),
      expect.objectContaining({ meta, timeout: 900 })
    );
    expect(result.status).toBe('available');
    expect(result.hits[0]).toMatchObject({
      source: 'Prozessbeschreibung',
      value: expect.stringContaining('getrennte Belegarten'),
      metadata: { citationId: 'cit_1', sourceId: 'doc_1', sectionId: 'Belegarten' },
    });
  });

  // RFP FR-EVI-006/007: only released, valid knowledge is evidence; the rest is named.
  test('drafts and expired documents are no evidence and are named with reason and owner', async () => {
    const doc = (id, source, score = 0.8) => ({
      citationId: `cit_${id}`,
      knowledgeBaseId: 'kb_1',
      documentId: id,
      content: `Arbeitsanweisung ${id}`,
      title: `Arbeitsanweisung ${id}`,
      score,
      location: { chunkIndex: 0 },
      source: { name: `${id}.md`, sha256: 'sha256:x', ...source },
    });
    const call = jest.fn().mockResolvedValue({
      results: [
        doc('KB-REF-1', {
          version: '2.3',
          status: 'released',
          validFrom: '2026-10-01',
          ownerFunction: 'Wissensredaktion',
        }),
        doc('KB-OLD', { version: '1.4', status: 'expired', ownerFunction: 'Wissensredaktion' }),
        doc('KB-DRAFT', { version: '2.0', status: 'draft', ownerFunction: 'Wissensredaktion' }),
        doc('KB-PAST', { version: '1.0', status: 'released', validTo: '2020-01-01' }),
        doc('GEN-1', { version: '1' }, 0.63),
        doc('GEN-2', { version: '1' }, 0.62),
        doc('GEN-3', { version: '1' }, 0.61),
        doc('GEN-4', { version: '1' }, 0.6),
      ],
    });
    const ctx = { broker: { getLocalService: () => ({}) }, call, meta: { tenantId: 't' } };
    const result = await collectGatewayKnowledge(ctx, { question: 'Anweisung?' });
    expect(result.hits.map((hit) => hit.metadata.sourceId)).toEqual([
      'KB-REF-1',
      'GEN-1',
      'GEN-2',
      'GEN-3',
      'GEN-4',
    ]);
    expect(result.hits[0].metadata).toMatchObject({
      version: '2.3',
      validFrom: '2026-10-01',
      releaseStatus: 'released',
      ownerFunction: 'Wissensredaktion',
    });
    expect(result.knowledgeWarnings).toEqual([
      {
        title: 'Arbeitsanweisung KB-OLD',
        version: '1.4',
        reason: 'Gültigkeit abgelaufen',
        owner: 'Wissensredaktion',
      },
      {
        title: 'Arbeitsanweisung KB-DRAFT',
        version: '2.0',
        reason: 'Entwurf, nicht freigegeben',
        owner: 'Wissensredaktion',
      },
      {
        title: 'Arbeitsanweisung KB-PAST',
        version: '1.0',
        reason: 'Gültigkeit abgelaufen',
        owner: '',
      },
    ]);
    const note = require('../src/knowledge-suitability').knowledgeNote(result.knowledgeWarnings);
    expect(note).toContain(
      '„Arbeitsanweisung KB-DRAFT“ (Version 2.0): Entwurf, nicht freigegeben; nicht als Beleg verwendet.'
    );
    expect(note).toContain('bei Wissensredaktion anfragen');
    expect(note).toContain('Zuständige Wissensrolle fehlt');
  });

  test('a tenant that requires release treats documents without status or owner as unresolved', () => {
    const { suitability } = require('../src/knowledge-suitability');
    const env = { CET_KNOWLEDGE_REQUIRE_RELEASE: 'strict-tenant' };
    expect(suitability({}, { tenantId: 'strict-tenant', env })).toMatchObject({
      usable: false,
      reason: 'Freigabestatus nicht hinterlegt',
    });
    expect(suitability({ status: 'released' }, { tenantId: 'strict-tenant', env }).reason).toBe(
      'keine zuständige Wissensrolle'
    );
    expect(suitability({}, { tenantId: 'other', env }).usable).toBe(true);
  });

  test('without the gateway service the source is skipped', async () => {
    const ctx = { broker: { getLocalService: () => null }, call: jest.fn(), meta: {} };
    await expect(collectGatewayKnowledge(ctx, { question: 'x' })).resolves.toMatchObject({
      status: 'skipped',
      hits: [],
    });
    expect(ctx.call).not.toHaveBeenCalled();
  });

  test('an unsuitable document that does not stand out from the results is not named', async () => {
    const hit = (id, score, status) => ({
      documentId: id,
      title: id,
      content: id,
      score,
      location: { chunkIndex: 0 },
      source: { name: id, version: '1', ...(status ? { status } : {}) },
    });
    const call = jest.fn().mockResolvedValue({
      results: [
        hit('Methode', 0.667),
        hit('Entwurf Abschlag', 0.666, 'draft'),
        hit('Alt Abschlag', 0.662, 'expired'),
        hit('Kompendium 1', 0.655),
        hit('Kompendium 2', 0.652),
      ],
    });
    const ctx = { broker: { getLocalService: () => ({}) }, call, meta: { tenantId: 't' } };
    const result = await collectGatewayKnowledge(ctx, { question: 'Messwertprüfung?' });
    expect(result.knowledgeWarnings).toEqual([]);
    expect(result.hits.map((row) => row.metadata.sourceId)).toEqual([
      'Methode',
      'Kompendium 1',
      'Kompendium 2',
    ]);
  });
});
