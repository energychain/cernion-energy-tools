'use strict';

const { normalizePhrase } = require('./function-resolver');
const { loadDocuments } = require('./workbench-document');
const { rawContentAllowed } = require('./case-linking');
const memory = require('./tenant-memory-store');

function matches(value, terms) {
  const content = normalizePhrase(value);
  return terms.some((term) => content.includes(normalizePhrase(term)));
}
// The visible cases with the number the person sees (F-12).
async function withDisplayRefs(service, p, states) {
  if (!service.store?.existingDisplayRef) return states.map((state) => ({ state }));
  return Promise.all(
    states.map(async (state) => ({
      state,
      displayRef: await service.store.existingDisplayRef({
        tenantId: p.tenantId,
        caseId: state.cetCaseId,
      }),
    }))
  );
}
// One case with its summary; `candidate` only when the case has content of its own.
async function readCase(service, router, p, { state, displayRef }) {
  const [summary, turnMemory] = await Promise.all([
    router.readCaseSummary(p, state),
    service.loadTurnMemory ? service.loadTurnMemory(p, state.cetCaseId) : null,
  ]);
  const situation = state.knownContext?.situation;
  const hasContent =
    situation?.concern ||
    situation?.situation ||
    turnMemory?.lastSafeConclusion ||
    (!service.loadTurnMemory && summary.summary);
  if (!hasContent) return { state, summary };
  const caseWork = Object.values(state.caseWork || {}).some((value) => value?.trim())
    ? { caseWork: state.caseWork, situation: situation?.situation }
    : null;
  return {
    state,
    summary,
    candidate: {
      caseId: state.cetCaseId,
      displayRef: displayRef || null,
      summary: summary.summary,
      topic: situation?.concern,
      situation: situation?.situation,
      memory: turnMemory || caseWork,
    },
  };
}
// Where a named case number is lost (UAT SEC-002): counts and numbers only, no content. The
// number points to a case id; the log says whether that case is stored and visible.
async function logNamedCases(service, router, p, { named, states, candidates, inQuestion }) {
  if (!service.logger?.info) return;
  const lookups = service.store?.caseIdsForDisplayRef ? [...named] : [];
  const idsByRef = await Promise.all(
    lookups.map((ref) =>
      service.store
        .caseIdsForDisplayRef({ tenantId: p.tenantId, ref })
        .then((ids) => ids.map((caseId) => ({ ref, caseId })))
        .catch(() => [])
    )
  );
  const pointers = await Promise.all(
    idsByRef.flat().map(async ({ ref, caseId }) => {
      const doc = await router.db
        ?.get(`${encodeURIComponent(p.tenantId)}:${encodeURIComponent(caseId)}`)
        .catch((error) => ({ missing: error.status || true }));
      return {
        ref,
        inStore: Boolean(doc && !doc.missing),
        disposition: doc?.disposition || null,
        tenantMatches: doc?.tenantId === p.tenantId,
        hasCaseId: Boolean(doc?.cetCaseId),
        visibleState: states.some((state) => state.cetCaseId === caseId),
      };
    })
  );
  service.logger.info('Workbench case search by number', {
    pointers,
    named: [...named],
    visible: states.length,
    visibleWithNumber: inQuestion.length,
    matched: candidates.map((item) => item.displayRef),
  });
}

async function searchKnowledge(service, ctx, p, situation, scope = {}) {
  const semanticRequested = situation.caseSearch?.requested === true;
  const terms = [
    situation.selfKnowledge?.query || situation.caseSearch?.query,
    ...(situation.retrievalTerms || []),
  ].filter(Boolean);
  const evidence = [],
    trace = [];
  // A test run may make a source fail on purpose (RFP IR-005, src/fault-injection.js).
  const injectable = (source, task) => () => {
    require('./fault-injection').failIfInjected(p.tenantId, source, {
      requestId: ctx.requestID,
    });
    return task();
  };
  const read = async (source, task) => {
    if (source === 'datasets' && situation.dataQuestion && !situation.dataQuestion.requested) {
      trace.push({ source, called: false, status: 'skipped', hitCount: 0, ms: 0 });
      return;
    }
    const started = performance.now();
    try {
      const hits = await require('./workbench-capability-loop').withinToolBudget(
        injectable(source, task),
        source === 'cases' && semanticRequested
          ? require('./workbench-understanding').llmOptions(p.tenantId).timeoutMs + 1000
          : 2000
      );
      evidence.push(...hits);
      trace.push({
        source,
        called: true,
        status: hits.length ? 'available' : 'missing',
        hitCount: hits.length,
        ms: Math.round(performance.now() - started),
      });
    } catch (error) {
      trace.push({
        source,
        called: true,
        // An exhausted tool budget is a timeout, not an unreachable source (RFP IR-005, NFR-003).
        status: Number(error?.code) === 504 ? 'timeout' : 'unavailable',
        hitCount: 0,
        ms: Math.round(performance.now() - started),
      });
    }
  };
  const hit = (source, title, value, metadata = {}) => ({
    source,
    retrievalSource: source,
    value: value.slice(0, 1200),
    metadata: { name: title, ...metadata },
  });
  const router = ctx.broker.getLocalService('domain-router');
  let states = [];
  await read('cases', async () => {
    if (!router) throw new Error('Cases unavailable');
    states = (await router.visibleStates(p)).filter((state) => rawContentAllowed(p, state));
    // The case this conversation already works in is no search result: its state and history are
    // the conversation itself, and as a hit its memory brought back an answer the person had just
    // withdrawn (T5 18.12.: naming the own case number to forbid it loaded the case as evidence).
    const searchable = states.filter(
      (state) => !(scope.conversationCaseId && state.cetCaseId === scope.conversationCaseId)
    );
    const caseSearch = require('./workbench-case-search');
    // The case number the person sees (F-12): a named number binds the case directly, and only
    // that case is read. Reading every visible case one after the other to keep one of them
    // exceeded the read budget (UAT COR-004 on 5c94b0c6: 89 cases, timeout in 3 of 6 turns).
    const query = semanticRequested
      ? situation.caseSearch.query || situation.selfKnowledge?.query
      : terms[0];
    const named = caseSearch.namedDisplayRefs(query);
    const numbered = await withDisplayRefs(service, p, searchable);
    const inQuestion = numbered.filter(({ displayRef }) =>
      named.has(String(displayRef || '').toUpperCase())
    );
    const direct = named.size > 0 && (semanticRequested || inQuestion.length > 0);
    const loaded = await Promise.all(
      (direct ? inQuestion : numbered).map((item) => readCase(service, router, p, item))
    );
    const candidates = loaded.map(({ candidate }) => candidate).filter(Boolean);
    // Diagnosis only: it neither delays the read nor makes it fail.
    if (named.size)
      logNamedCases(service, router, p, { named, states, candidates, inQuestion }).catch(() => {});
    const hits = [];
    if (!semanticRequested && !direct) {
      for (const { state, summary } of loaded) {
        if (!matches(JSON.stringify(summary), terms)) continue;
        const ref = await service.store.caseDisplayRef({
          tenantId: p.tenantId,
          caseId: state.cetCaseId,
        });
        hits.push(hit('cases', `Fall ${ref}`, `Fall ${ref}: ${summary.summary}`));
      }
    } else {
      const selected = await caseSearch.selectSemanticCases(query, candidates, p.tenantId);
      for (const item of selected) {
        if (router.loadCase) {
          try {
            const current = await router.loadCase(p, item.caseId);
            if (!rawContentAllowed(p, current)) continue;
          } catch (error) {
            if ([403, 404].includes(error.code || error.status)) continue;
            throw error;
          }
        }
        const ref = await service.store.caseDisplayRef({
          tenantId: p.tenantId,
          caseId: item.caseId,
        });
        const record = caseSearch.caseRecord(
          await service.store.getCaseState?.({ tenantId: p.tenantId, caseId: item.caseId }),
          { request: scope.request }
        );
        hits.push({
          source: 'cases',
          retrievalSource: 'cases',
          value: caseSearch.renderCaseMemory({ ...item, record }, ref),
          metadata: {
            name: `Fall ${ref}`,
            caseId: item.caseId,
            displayRef: ref,
            caseRecord: record,
            caseMemory: item.memory,
            caseTopic: item.topic,
            caseSituation: item.situation,
            caseSummary: item.summary,
          },
        });
      }
    }
    return hits;
  });
  await Promise.all([
    read('tenant-memory', async () => {
      if (!ctx.broker.getLocalService('object-store')) throw new Error('Memory unavailable');
      const facts = await memory.query(ctx, p, { 'payload.type': 'tenant_memory_fact' });
      return facts
        .filter((fact) => memory.active(fact) && matches(memory.factText(fact), terms))
        .map((fact) =>
          hit('tenant-memory', 'Tenant-Gedächtnis', memory.factText(fact), {
            namespace: memory.namespace(p),
            key: fact.id,
            workbenchDocument: fact.documentSource?.id,
          })
        );
    }),
    read('documents', async () => {
      if (
        !router ||
        trace.some(
          (entry) => entry.source === 'cases' && ['unavailable', 'timeout'].includes(entry.status)
        )
      )
        throw new Error('Documents unavailable');
      const hits = [];
      // The stored documents are matched first; the access check against the knowledge service
      // runs only for cases with a match, not for every document of every visible case.
      const found = await Promise.all(
        states
          .filter((state) => rawContentAllowed(p, state))
          .map(async (state) => {
            const identity = { ...p, caseId: state.cetCaseId };
            const stored = await loadDocuments(service.store, identity);
            if (!stored.some((doc) => matches(doc.name + '\n' + doc.text, terms))) return [];
            return loadDocuments(service.store, identity, {
              broker: service.broker,
              roles: p.roles,
            });
          })
      );
      for (const docs of found)
        for (const doc of docs)
          if (matches(doc.name + '\n' + doc.text, terms)) {
            const term = terms.find((value) => matches(doc.text, [value]));
            const offset = term ? normalizePhrase(doc.text).indexOf(normalizePhrase(term)) : 0;
            hits.push(
              hit(
                'documents',
                doc.name,
                `${doc.name}: ${doc.text.slice(Math.max(0, offset - 100), Math.max(0, offset - 100) + 900)}`,
                { workbenchDocument: doc.knowledgeDocumentId }
              )
            );
          }
      return hits;
    }),
    // Cold start (#997): what CET knows about the organisation, what is disputed, what is open.
    read('knowledge-register', async () => {
      if (!ctx.broker.getLocalService('knowledge-needs')) throw new Error('Register unavailable');
      const needs = await ctx.call('knowledge-needs.list', { limit: 500 });
      const latest = (need) =>
        [...(need.answers || [])]
          .filter((answer) => answer.value)
          .sort((a, b) => String(b.at).localeCompare(String(a.at)))[0];
      const known = needs
        .filter((need) => ['answered', 'confirmed', 'disputed'].includes(need.state))
        .map((need) => {
          const answer = latest(need);
          return hit(
            'knowledge-register',
            need.label,
            `${need.state === 'disputed' ? 'Strittig' : need.state === 'confirmed' ? 'Bestätigt' : 'Bekannt'}: ${need.label}${answer ? ` = ${answer.value} (Angabe von ${answer.actorId || 'unbekannt'}, ${String(answer.at || '').slice(0, 10)})` : ''}`,
            { needId: need.needId, state: need.state }
          );
        });
      const open = needs.filter((need) => ['unknown', 'asked'].includes(need.state));
      return [
        ...known,
        ...(open.length
          ? [
              hit(
                'knowledge-register',
                'Offene Wissensbedarfe',
                `Noch offen (${open.length}), wichtigste: ${open
                  .slice(0, 8)
                  .map((need) => need.label)
                  .join('; ')}`,
                { openCount: open.length }
              ),
            ]
          : []),
      ];
    }),
    // Self-improvement (#1010): which failures CET recognised itself and what became of them.
    read('self-improvement', async () => {
      const register = ctx.broker.getLocalService('failure-signals');
      if (typeof register?.caseOverview !== 'function') throw new Error('Register unavailable');
      const since = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
      const overview = await register.caseOverview(p.tenantId, since);
      if (!overview.total) return [];
      const status = {
        open: 'offen',
        resolved_runtime: 'zur Laufzeit behoben',
        issue_filed: 'als Issue gemeldet',
        pr_open: 'PR offen',
        merged: 'behoben (gemergt)',
        rejected: 'verworfen',
        stale: 'ruhend',
      };
      const counts = (values, names = {}) =>
        Object.entries(values)
          .filter(([, value]) => value)
          .map(([key, value]) => `${names[key] || key}: ${value}`)
          .join(', ');
      const found = [
        hit(
          'self-improvement',
          'Selbst erkannte Fehlerfälle',
          `Selbst erkannte Fehlerfälle seit ${since.slice(0, 10)}: ${overview.total} (Stufen ${counts(overview.byLevel)}; ${counts(overview.byStatus, status)}).`,
          { caseCount: overview.total }
        ),
        ...overview.latest.map((item) =>
          hit(
            'self-improvement',
            item.summary,
            `Fehlerfall (Stufe ${item.level}, ${status[item.status] || item.status}, ${item.count} Signale): ${item.summary}${item.levelReason ? ` – ${item.levelReason}` : ''}`,
            { caseId: item.caseId, level: item.level, status: item.status }
          )
        ),
      ];
      // Like the other stores: only when the question concerns these entries.
      return matches(found.map((entry) => entry.value).join('\n'), terms) ? found : [];
    }),
    read('datasets', async () => {
      if (!ctx.broker.getLocalService('datapoint')) throw new Error('Datasets unavailable');
      const records = await ctx.call('datapoint.datasetCatalog', { operation: 'list' });
      const scoped = situation.dataQuestion
        ? require('./workbench-data-scope').scopedDatasets(
            records,
            situation.selfKnowledge?.query || situation.caseSearch?.query,
            scope
          )
        : records;
      return scoped
        .filter((record) =>
          matches(JSON.stringify([record.title, record.description, record.anchors]), terms)
        )
        .map((record) =>
          hit(
            'datasets',
            record.title,
            `Datensatz ${record.title}: ${record.description || ''}; ${record.provenance?.at || ''}`,
            { datasetId: record.id, tenantId: record.tenantId }
          )
        );
    }),
  ]);
  return { evidence, trace };
}
function searchResult(entry) {
  if (entry.status === 'unavailable') return 'gerade nicht erreichbar';
  if (entry.status === 'timeout') return 'Zeitbudget überschritten';
  return entry.hitCount ? `${entry.hitCount} Treffer` : 'keine Treffer';
}
function searchSummary(trace) {
  const { sourceLabel } = require('./turn-source-faults');
  return (
    'Nachgesehen: ' +
    trace
      .filter((entry) => entry.called !== false)
      .map((entry) => `${sourceLabel(entry.source)} (${searchResult(entry)})`)
      .join(', ') +
    '.'
  );
}
module.exports = { searchKnowledge, searchSummary };
