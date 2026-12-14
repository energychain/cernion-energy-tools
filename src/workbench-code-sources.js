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

// Codes named in a message are looked up in Willi-Mako and both knowledge bases, all three at
// once, at most CODE_LOOKUPS codes and CODE_CONCURRENCY at a time, within one deadline after which
// no lookup starts; codes beyond them stay unresolved. Looked up one after another with 800 ms for
// Willi-Mako (which needs about 1.5 s), twenty codes kept up to sixty requests running into the
// turn's own retrieval, whose sources then timed out (prod 2026-12-13: 30 of 43 Willi timeouts at
// 799 ms).
const CODE_LOOKUPS = 8;
const CODE_CONCURRENCY = 3;
const CODE_BUDGET_MS = Number(process.env.CET_CODE_LOOKUP_MS) || 8000;
const MIN_CALL_MS = 500;

const budgetOf = (id) => sourceCatalog.sources.find((item) => item.id === id)?.timeoutMs || 4000;

async function lookupSource(ctx, id, code, reference, access, deadline) {
  const started = performance.now();
  const remaining = deadline - started;
  if (access[id] === false) return { id, status: 'skipped', found: [], ms: 0 };
  if (remaining < MIN_CALL_MS) return { id, status: 'not_started', found: [], ms: 0 };
  const timeoutMs = Math.min(budgetOf(id), remaining);
  try {
    let hits;
    if (id === 'willi-mako') {
      const resolved = await require('./edifact-message-adapter').resolve(
        { ...ctx, meta: { ...ctx.meta, workbenchEvidenceAccess: access } },
        [code],
        { timeout: timeoutMs }
      );
      hits = resolved[0]?.sources || [];
    } else {
      const adapters = require('./personal-agent-knowledge-rag');
      const query =
        id === 'knowledge-rag' ? adapters.queryKnowledgeEvidence : adapters.queryFederatedEvidence;
      const result = await query(ctx, {
        query: `${reference.family} ${reference.value}`,
        limit: 5,
        summaryMaxChars: 1200,
        timeoutMs,
      });
      hits = result.hits || [];
    }
    const found = hits.map((source) => citedSource(source, code)).filter(Boolean);
    return {
      id,
      status: found.length ? 'available' : 'empty',
      found,
      ms: Math.round(performance.now() - started),
    };
  } catch {
    return { id, status: 'unavailable', found: [], ms: Math.round(performance.now() - started) };
  }
}

async function resolveReference(ctx, reference, access, deadline) {
  const code = { ...reference, tag: reference.family };
  const looked = await Promise.all(
    ['willi-mako', 'knowledge-rag', 'knowledge-rag-federated'].map((id) =>
      lookupSource(ctx, id, code, reference, access, deadline)
    )
  );
  const sources = looked.flatMap((row) =>
    row.found.map((source) => ({ ...source, source: row.id }))
  );
  return {
    ...reference,
    kind: reference.family,
    status: sources.length ? 'resolved' : 'unresolved',
    sources,
    trace: looked
      .filter((row) => row.id !== 'willi-mako')
      .map((row) => ({
        source: row.id,
        status: row.status,
        hitCount: row.found.length,
        called: !['skipped', 'not_started'].includes(row.status),
        ms: row.ms,
      })),
  };
}

async function resolveReferencedCodes(ctx, references, access, { deadline } = {}) {
  const until = Number.isFinite(deadline) ? deadline : performance.now() + CODE_BUDGET_MS;
  const listed = references.slice(0, 20);
  const results = new Array(listed.length);
  let next = 0;
  // Each worker takes the next code when its current one is done.
  const worker = async () => {
    if (next >= Math.min(listed.length, CODE_LOOKUPS)) return;
    const index = next++;
    results[index] = await resolveReference(ctx, listed[index], access, until);
    return worker();
  };
  await Promise.all(Array.from({ length: CODE_CONCURRENCY }, worker));
  for (let index = CODE_LOOKUPS; index < listed.length; index++)
    results[index] = {
      ...listed[index],
      kind: listed[index].family,
      status: 'unresolved',
      sources: [],
      trace: [],
    };
  return results;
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
