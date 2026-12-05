'use strict';

// Released tenant knowledge bases (Knowledge Gateway) as a source of the workbench turn (AP4).
// The gateway checks the person's access before retrieval and again before a result leaves it;
// without base ids it searches the bases released for chat. Hits keep their citation.

const MAX_CONTENT = 1500;

async function collectGatewayKnowledge(ctx, { question, maxEvidence = 5, timeoutMs } = {}) {
  if (!ctx.broker?.getLocalService?.('knowledge-gateway'))
    return { source: 'knowledge-gateway', status: 'skipped', hits: [], trace: {} };
  const result = await ctx.call(
    'knowledge-gateway.search',
    { question: String(question || '').slice(0, 600), topK: Math.min(8, maxEvidence + 3) },
    { meta: ctx.meta, ...(timeoutMs ? { timeout: timeoutMs } : {}) }
  );
  const { suitability } = require('./knowledge-suitability');
  const tenantId = ctx.meta?.tenantId || ctx.meta?.apiToken?.tenantId;
  const checked = (result?.results || []).map((item) => ({
    item,
    fit: suitability(item.source || {}, { tenantId }),
  }));
  // Unsuitable knowledge (draft, expired, unreleased) is no evidence; it is named with its reason,
  // but only when it stands out from the other results: in a search where every hit scores about
  // the same, an unsuitable document is no answer to the question and warning about it is noise
  // (UAT 674dc266: payment instructions were named in metering and credit-note cases).
  const scores = checked.map(({ item }) => Number(item.score)).filter(Number.isFinite);
  const mean = scores.length ? scores.reduce((sum, value) => sum + value, 0) / scores.length : 0;
  const margin = Number(process.env.KNOWLEDGE_WARNING_MARGIN || 0.05);
  const relevant = ({ item }) =>
    scores.length < 3 || !Number.isFinite(Number(item.score)) || item.score - mean >= margin;
  const knowledgeWarnings = [
    ...new Map(
      checked
        .filter((row) => !row.fit.usable && relevant(row))
        .map(({ item, fit }) => [
          item.documentId,
          {
            title: String(item.title || 'Wissensdokument').slice(0, 160),
            version: item.source?.version || '',
            reason: fit.reason,
            owner: fit.owner,
          },
        ])
    ).values(),
  ];
  const hits = checked
    .filter((row) => row.fit.usable)
    .map(({ item }) => ({
      source: String(item.title || item.source?.name || 'Wissensbasis').slice(0, 160),
      value: String(item.content || '').slice(0, MAX_CONTENT),
      metadata: {
        sourceId: item.documentId,
        sectionId: item.location?.section || `chunk-${item.location?.chunkIndex ?? 0}`,
        documentTitle: item.title || null,
        sectionTitle: item.location?.section || null,
        citationId: item.citationId,
        knowledgeBaseId: item.knowledgeBaseId,
        score: item.score,
        sha256: item.source?.sha256,
        version: item.source?.version || null,
        validFrom: item.source?.validFrom || null,
        validTo: item.source?.validTo || null,
        releaseStatus: item.source?.status || null,
        ownerFunction: item.source?.ownerFunction || null,
      },
    }));
  return {
    source: 'knowledge-gateway',
    status: hits.length ? 'available' : 'missing',
    hits,
    knowledgeWarnings,
    trace: {
      queryId: result?.queryId,
      hitCount: hits.length,
      unsuitable: knowledgeWarnings.length,
    },
  };
}

module.exports = { collectGatewayKnowledge };
