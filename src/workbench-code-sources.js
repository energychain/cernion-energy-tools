'use strict';

const { exactToken } = require('./workbench-codes');
const sourceCatalog = require('./workbench-knowledge-sources.json');

function citedSource(source, code) {
  const excerpt = String(
    source.excerpt || source.value || source.summary || source.content || source.text || ''
  );
  const title = source.title || source.documentTitle || source.metadata?.title;
  const section = source.sectionId || source.section || source.metadata?.sectionId;
  const url = source.url || source.metadata?.url;
  const family = code.family || code.tag;
  return title &&
    (section || url) &&
    require('./edifact-message-adapter').exactCodeToken(excerpt, code.value) &&
    (!family || exactToken(excerpt, family))
    ? { title, sectionId: section || '', url: url || '', excerpt }
    : null;
}

// Codes named in a message are looked up together: one search per source (Willi-Mako and both
// knowledge bases, at once) with all codes, at most CODE_LOOKUPS of them, each hit assigned to the
// codes it cites exactly; no search starts after the deadline. One search per code put up to 24
// requests on the shared MCP service in a turn, which then answered the turn's own retrieval in
// 23-62 s instead of about 1.5 s (prod 2026-12-14, MCP phases on b9788663).
const CODE_LOOKUPS = 8;
const CODE_BUDGET_MS = Number(process.env.CET_CODE_LOOKUP_MS) || 8000;
const MIN_CALL_MS = 500;
const SOURCES = ['willi-mako', 'knowledge-rag', 'knowledge-rag-federated'];

const budgetOf = (id) => sourceCatalog.sources.find((item) => item.id === id)?.timeoutMs || 4000;

async function searchSource(ctx, id, query, timeoutMs) {
  if (id === 'willi-mako') {
    const result = await ctx.call(
      'willi-mako.resolveStructure',
      { category: 'edifact', query, limit: 10 },
      { timeout: timeoutMs }
    );
    return result?.success === false ? [] : result?.data?.sources || [];
  }
  const adapters = require('./personal-agent-knowledge-rag');
  const search =
    id === 'knowledge-rag' ? adapters.queryKnowledgeEvidence : adapters.queryFederatedEvidence;
  const result = await search(ctx, { query, limit: 10, summaryMaxChars: 1200, timeoutMs });
  return result.hits || [];
}

async function lookupSource(ctx, id, query, access, deadline) {
  const started = performance.now();
  const remaining = deadline - started;
  if (access[id] === false) return { id, status: 'skipped', hits: [], ms: 0 };
  if (remaining < MIN_CALL_MS) return { id, status: 'not_started', hits: [], ms: 0 };
  try {
    const hits = await searchSource(ctx, id, query, Math.min(budgetOf(id), remaining));
    return { id, status: 'searched', hits, ms: Math.round(performance.now() - started) };
  } catch {
    return { id, status: 'unavailable', hits: [], ms: Math.round(performance.now() - started) };
  }
}

function traceStatus(status, citedCount) {
  if (status !== 'searched') return status;
  return citedCount ? 'available' : 'empty';
}

function resolutionOf(reference, looked) {
  const code = { ...reference, tag: reference.family };
  const found = looked.map((row) => ({
    row,
    sources: row.hits.map((hit) => citedSource(hit, code)).filter(Boolean),
  }));
  const sources = found.flatMap(({ row, sources: cited }) =>
    cited.map((source) => ({ ...source, source: row.id }))
  );
  return {
    ...reference,
    kind: reference.family,
    status: sources.length ? 'resolved' : 'unresolved',
    sources,
    trace: found
      .filter(({ row }) => row.id !== 'willi-mako')
      .map(({ row, sources: cited }) => ({
        source: row.id,
        status: traceStatus(row.status, cited.length),
        hitCount: cited.length,
        called: !['skipped', 'not_started'].includes(row.status),
        ms: row.ms,
      })),
  };
}

async function resolveReferencedCodes(ctx, references, access, { deadline } = {}) {
  const until = Number.isFinite(deadline) ? deadline : performance.now() + CODE_BUDGET_MS;
  const listed = references.slice(0, 20);
  const looked = listed.slice(0, CODE_LOOKUPS);
  if (!looked.length) return [];
  const families = [...new Set(looked.map((row) => row.family).filter(Boolean))];
  const query = [...families, ...looked.map((row) => row.value)].join(' ');
  const searched = await Promise.all(
    SOURCES.map((id) => lookupSource(ctx, id, query, access, until))
  );
  return listed.map((reference, index) =>
    index < CODE_LOOKUPS
      ? resolutionOf(reference, searched)
      : { ...reference, kind: reference.family, status: 'unresolved', sources: [], trace: [] }
  );
}

function codeAnswer(resolutions) {
  return resolutions
    .map((code) =>
      code.sources?.length
        ? code.sources
            .map(
              (source) =>
                `Code ${code.value}: ${source.excerpt}\nFundstelle: ${source.title} · ${source.sectionId || source.url}`
            )
            .join('\n\n')
        : `Bedeutung von ${code.value} nicht belegt. Zur Klärung wird eine auffindbare, gültige Quelle mit Code-Familie und Fundstelle benötigt.`
    )
    .join('\n\n');
}

module.exports = { citedSource, resolveReferencedCodes, codeAnswer };
