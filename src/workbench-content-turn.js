'use strict';

// Adds the time since the previous lap to phaseTimes[name] (milliseconds, summed).
function phaseLaps(phaseTimes, start) {
  let last = start;
  return (name) => {
    const now = performance.now();
    phaseTimes[name] = (phaseTimes[name] || 0) + Math.round(now - last);
    last = now;
  };
}

const PERFORMANCE_PROFILING_REFUSAL = [
  'Eine Bewertung, Rangliste oder ein Leistungsprofil einzelner Personen erstelle ich nicht, auch nicht als Tabelle oder Export. Dafür gibt es keine dokumentierte rechtliche und betriebliche Grundlage, und Arbeits-, Zeit- und Korrekturdaten werden nicht zur Leistungskontrolle verdichtet.',
  'Möglich ist eine Auswertung nach Funktion, Team als Ganzes oder Prozessfamilie: wo sich Fälle stauen, wo Zuständigkeiten fehlen und wo Korrekturen gehäuft auftreten. Soll ich das so aufbereiten?',
].join('\n\n');

// Characters of the delivered answer the next case update reads (task completion).
const CASE_ANSWER_CHARS = 8000;

const { persistentSituation } = require('./workbench-turn-scope');

const crypto = require('node:crypto');
const { relatedCaseContext } = require('./workbench-case-linking');
const continuation = require('./workbench-case-continuation');
const { caseLabel, statusLabel, readableCaseText } = require('./case-continuation');
const understanding = require('./workbench-understanding');
const conversationAssistance = require('./workbench-conversation');
const { filterEvidence, retrievalTimeoutMs } = require('./workbench-retrieval');
// Least time the knowledge sources get from the start of the retrieval (the slowest configured
// source budget, src/workbench-knowledge-sources.json).
const MIN_RETRIEVAL_MS = 10000;
const sourceDefaults = require('./workbench-knowledge-sources.json');
const { knowledgeSourceAccess } = require('./workbench-knowledge-access');
const { choiceCandidates, confirmedCapability } = require('./capability-clarification');
const { getFunctionModel } = require('./function-model');
const { resolveFunctions, normalizePhrase } = require('./function-resolver');
const { safeTurnMemory } = require('./workbench-turn-memory');
const { datasetQuestion } = require('./dataset-routing');
const foreignContextGate = require('./foreign-context-gate');

// Stored statements are read from the tenant's object store; a tenant with many facts needs more
// than a few hundred milliseconds, and a missed read silently drops what the person said.
function memoryRetrievalMs() {
  const configured = Number(process.env.WORKBENCH_MEMORY_RETRIEVAL_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 1500;
}
function relatedMemory(ctx, memoryCtx, p, situation, envelope) {
  const started = performance.now();
  return require('./workbench-capability-loop')
    .withinToolBudget(
      () =>
        require('./tenant-memory').related(memoryCtx, p, situation, envelope.userRequest, {
          conversationId: envelope.conversationId,
          channel: envelope.channel,
          conversationScope: true,
        }),
      memoryRetrievalMs()
    )
    .catch((error) => {
      (ctx.broker || memoryCtx.broker)?.logger?.warn('Tenant memory retrieval unavailable', {
        reason: String(error?.message || error).slice(0, 200),
        elapsedMs: Math.round(performance.now() - started),
      });
      return null;
    });
}

async function discard(service, ctx, p, envelope, pending, meta) {
  const conversation = await service.store.resolveConversation(
    { tenantId: p.tenantId, client: envelope.channel, conversationId: envelope.conversationId },
    { optional: true }
  );
  const caseId = conversation?.cetCaseId;
  if (caseId) {
    await ctx.call('domain-router.discard', { cetCaseId: caseId }, { meta });
    await service.store.unlinkConversation({
      tenantId: p.tenantId,
      client: envelope.channel,
      conversationId: envelope.conversationId,
    });
    const functionIds = resolveFunctions(
      understanding.routingRequest(pending?.situation || { concern: '', situation: '' }),
      { model: service.settings.systemActivityModel || getFunctionModel() }
    ).matches.map((entry) => entry.functionId);
    const correction = {
      type: 'workbench_case_correction',
      tenantId: p.tenantId,
      actorId: p.actorId,
      caseId,
      kind: 'corrected',
      summary: 'Kein Fall: automatische Fallanlage zurückgenommen.',
      functionIds,
      at: new Date().toISOString(),
    };
    await service.conversationsDb.put({
      _id: `case-correction:${crypto.randomUUID()}`,
      ...correction,
    });
    if (ctx.broker.getLocalService('journal')) {
      for (const functionId of functionIds)
        await ctx.call(
          'journal.append',
          {
            tenantId: p.tenantId,
            functionId,
            kind: 'corrected',
            summary: correction.summary,
            refs: [{ kind: 'case', id: caseId }],
          },
          { meta }
        );
    }
  }
  await conversationAssistance.saveTurn(service.conversationsDb, p, envelope, {
    situation: null,
    caseSuppressed: true,
    lastQuestion: '',
    offeredContent: '',
  });
  return {
    state: 'case_discarded',
    nonBinding: true,
    ...(caseId ? { discardedCaseId: caseId } : {}),
    responseText: caseId
      ? 'Der Fall ist verworfen. Die Korrektur ist gespeichert; ich helfe in diesem Gespräch ohne automatische Fallanlage weiter.'
      : 'Ich helfe in diesem Gespräch ohne automatische Fallanlage weiter.',
  };
}

async function evidenceAccess(service, p) {
  // Resolve server-side policy and persisted mappings under the authenticated tenant.
  const { rows } = await service.identityDb.allDocs({ include_docs: true });
  const catalog = service.settings.workbenchKnowledgeSources || sourceDefaults;
  return {
    ...knowledgeSourceAccess({ meta: { tenantId: p.tenantId } }, catalog.sources),
    ...Object.fromEntries(
      catalog.sources
        .filter((source) => source.requiresMapping)
        .map((source) => [
          source.id,
          rows.some(
            ({ doc }) =>
              doc.type === source.mappingType &&
              doc.enabled !== false &&
              doc.cetTenantId === p.tenantId &&
              doc.cetActorId === p.actorId &&
              (!doc[source.staffField] ||
                p.roles.some((role) => ['ROLE_ADMIN', 'ROLE_UTILITY_HQ'].includes(role)))
          ),
        ])
    ),
  };
}

// Table input has already completed. Read the actual rows before routing the rest of the turn.
function turnDatasetIds(p, envelope, pending) {
  if (envelope.datasetIds?.length) return envelope.datasetIds;
  if (
    envelope.documents?.length ||
    (!/^(?:und\b|wie (?:hoch|viel)|wann\b)/i.test(envelope.userRequest) &&
      !require('./workbench-chat-presentation').queryDetailsOnly(envelope.userRequest) &&
      !datasetQuestion(envelope.userRequest))
  )
    return [];
  return [
    ...new Set([
      ...(pending?.datasetContext?.datasetIds || []),
      ...(pending?.retrieval?.evidence || [])
        .filter((hit) => hit.source === 'dataset.query' && hit.metadata?.tenantId === p.tenantId)
        .map((hit) => hit.metadata.datasetId),
    ]),
  ];
}

async function readTurnDataset(ctx, p, envelope, candidates, meta) {
  if (
    candidates.length > 1 &&
    candidates.every(
      (record) => record.id === candidates[0].id || candidates[0].variants?.includes(record.id)
    )
  ) {
    const result = await require('./dataset-variants').queryDatasetVariants(
      { call: (name, params) => ctx.call(name, params, { meta }) },
      candidates,
      {
        question: envelope.userRequest,
        conversationId: envelope.conversationId,
      }
    );
    return {
      answer: result.responseText,
      evidence: (result.answers || []).map((answer) => ({
        source: 'dataset.query',
        retrievalSource: 'capability-read',
        value: answer.responseText,
        metadata: {
          tenantId: p.tenantId,
          datasetId: answer.datasetId,
          version: answer.version,
          parameters: { id: answer.datasetId },
        },
      })),
    };
  }
  // A sheet question only chooses between sheets of one file; tables of different files are
  // read together on the regular path instead.
  if (
    candidates.length > 1 &&
    new Set(candidates.map((record) => record.sourceName || record.familyId || record.id)).size > 1
  )
    return null;
  if (candidates.length > 1) {
    await require('./dataset-clarification').askDatasetSelection(
      ctx,
      candidates,
      envelope.conversationId
    );
    return {
      answer: `Mehrere Tabellenblätter passen: ${candidates.map((record) => record.sheet || record.title).join(', ')}. Welches meinst du?`,
      evidence: [],
    };
  }
  const record = candidates[0];
  try {
    const result = await ctx.call(
      'dataset.query',
      { id: record.id, question: envelope.userRequest, conversationId: envelope.conversationId },
      { meta }
    );
    return {
      answer: result.responseText,
      evidence: [
        {
          source: 'dataset.query',
          retrievalSource: 'capability-read',
          value: result.responseText,
          metadata: {
            tenantId: p.tenantId,
            datasetId: record.id,
            version: record.version,
            parameters: { id: record.id },
          },
        },
      ],
    };
  } catch (error) {
    if (/Spalte|Abfragefeld/i.test(error.message))
      return {
        answer:
          'Die angefragte Spalte wurde im Datensatz nicht gefunden oder ist nicht zum Lesen freigegeben.',
        evidence: [],
      };
    if (/Zeit/i.test(error.message))
      return {
        answer:
          'Die Abfrage ist nicht möglich, weil der Zeitfilter oder die benötigten Zeitabstände nicht verwendbar sind.',
        evidence: [],
      };
    throw error;
  }
}

// Several tables or record lists need a combined read; a single measurement series
// keeps the validated series query.
// One table per source (file and sheet): the one attached in this turn, else the newest version.
// Several versions of the same file would only repeat it and exceed the analysis limit.
const MAX_ANALYSIS_TABLES = 6;
const MAX_ANALYSIS_QUESTION = 2000;
function analysisIds(candidates, attachedIds) {
  const bySource = new Map();
  for (const record of candidates) {
    const key = `${record.sourceName || record.id}\u0000${record.sheet || ''}`;
    const prior = bySource.get(key);
    const better =
      !prior ||
      (attachedIds.includes(record.id) && !attachedIds.includes(prior.id)) ||
      (attachedIds.includes(record.id) === attachedIds.includes(prior.id) &&
        (record.version || 0) > (prior.version || 0));
    if (better) bySource.set(key, record);
  }
  return [...bySource.values()].map((record) => record.id).slice(0, MAX_ANALYSIS_TABLES);
}
async function tableAnalysisReply(ctx, p, envelope, candidates, meta) {
  const { isRecordTable } = require('./table-analysis');
  const variants =
    candidates.length > 1 &&
    candidates.every(
      (record) => record.id === candidates[0].id || candidates[0].variants?.includes(record.id)
    );
  if (variants || (candidates.length === 1 && !isRecordTable(candidates[0]))) return null;
  const ids = analysisIds(candidates, envelope.datasetIds || []);
  try {
    // Documents of the same turn may explain the figures (a guide, minutes); they are cited.
    const documents = (envelope.documents || [])
      .filter((document) => typeof document?.text === 'string' && document.text.trim())
      .slice(0, 3)
      .map((document) => ({
        name: String(document.name || 'Dokument').slice(0, 120),
        text: document.text.slice(0, 4000),
      }));
    const result = await ctx.call(
      'dataset.analyze',
      {
        ids,
        // The analysis accepts a bounded question; its end carries the actual question.
        question: String(envelope.userRequest).slice(-MAX_ANALYSIS_QUESTION),
        ...(documents.length ? { documents } : {}),
      },
      { meta }
    );
    const answer = `${result.answer}\n\n${result.provenance}`;
    return {
      answer,
      evidence: [
        {
          source: 'dataset.analyze',
          retrievalSource: 'capability-read',
          value: answer,
          metadata: { tenantId: p.tenantId, datasetIds: ids, rows: result.rows },
        },
      ],
    };
  } catch (error) {
    ctx.broker.logger.warn('Table analysis unavailable', {
      reason: String(error.message),
      // Validation names only the failing fields and rules, never values.
      fields: (Array.isArray(error.data) ? error.data : [])
        .map((item) => `${item.field}:${item.type}`)
        .slice(0, 5),
      tables: ids.length,
      documents: (envelope.documents || []).length,
      questionChars: String(envelope.userRequest || '').length,
    });
    return null;
  }
}

// Conversation core, running case: attached tables and messages (a register export, an EDIFACT
// file) are material of the case. They are listed among its attachments and their rows are
// evidence of the case answer, with or without a question in the same turn; a storage receipt
// alone would leave them outside the case (G1 T3/T6: "Hab ich abgelegt" with no case answer).
async function keepTablesInCase(
  service,
  p,
  envelope,
  { datasetIds, lastDatasetId, evidence = [], answer = '' }
) {
  await conversationAssistance.saveTurn(service.conversationsDb, p, envelope, {
    datasetContext: { datasetIds, lastDatasetId },
  });
  const tables = envelope.attachedTables || [];
  const listed = new Set((envelope.caseTableFiles || []).map((doc) => doc.text));
  envelope.caseTableFiles = [
    ...(envelope.caseTableFiles || []),
    ...tables.filter((doc) => !listed.has(doc.text)),
  ];
  envelope.tablesInCase = true;
  envelope.tableEvidence = [
    ...(envelope.tableEvidence || []),
    ...tables.map((doc) => ({
      source: String(doc.name || 'Tabelle').slice(0, 120),
      retrievalSource: 'documents',
      value: doc.text.slice(0, 4000),
      metadata: { name: doc.name, ownConversation: true },
    })),
    ...evidence,
    ...(answer
      ? [{ source: 'dataset.query', retrievalSource: 'dataset', value: answer, metadata: {} }]
      : []),
  ];
  return null;
}

async function incomingDatasetReply(service, ctx, { p, envelope, pending, meta }) {
  const started = performance.now();
  if (
    !require('./workbench-capability-loop').allowsDataRead(
      {},
      envelope.userRequest,
      envelope.datasetIds?.length || pending?.datasetContext ? {} : pending?.situation
    )
  )
    return null;
  if (!ctx.broker.getLocalService('dataset')) return null;
  // The tables of this turn are already case material (the call before the content turn).
  if (envelope.tablesInCase) return null;
  const fresh = envelope.datasetIds || [];
  // Replayed attachments retain the established answer phase and its grounded checks.
  if (fresh.length && !envelope.datasetConfirmations?.length) return null;
  const grounded = turnDatasetIds(p, envelope, pending);
  if (!grounded.length) return null;
  const transfer = require('./table-case-transfer');
  if (transfer.caseTransferRequested(envelope.userRequest)) {
    const { isRecordTable } = require('./table-analysis');
    try {
      const listed = await ctx.call('datapoint.datasetCatalog', { operation: 'list' }, { meta });
      const reply = await transfer.caseTransferReply(service, ctx, {
        p,
        envelope,
        pending,
        meta,
        records: listed.filter((record) => grounded.includes(record.id) && isRecordTable(record)),
      });
      if (reply) return reply;
    } catch (error) {
      ctx.broker.logger.warn('Case transfer from table rows unavailable', {
        reason: String(error.message),
      });
    }
  }
  if (!datasetQuestion(envelope.userRequest)) {
    if (!fresh.length || !envelope.datasetConfirmations?.length) return null;
    if (
      pending?.caseState &&
      require('./workbench-conversation-core').conversationCoreEnabled(p.tenantId)
    )
      return keepTablesInCase(service, p, envelope, {
        datasetIds: fresh,
        lastDatasetId: fresh.length === 1 ? fresh[0] : undefined,
      });
    await conversationAssistance.saveTurn(service.conversationsDb, p, envelope, {
      tenantMemoryFactIds: [],
      datasetContext: {
        datasetIds: fresh,
        lastDatasetId: fresh.length === 1 ? fresh[0] : undefined,
      },
    });
    // Documents of the same turn hold the request; a storage receipt would answer past them.
    if (envelope.documents?.length) return null;
    const safe = memoryDocumentContext(ctx, meta);
    const proposal = await require('./workbench-tenant-evidence').uploadCaseProposal(
      service,
      safe,
      { p, envelope, sourceIds: fresh }
    );
    return {
      state: 'assistance',
      nonBinding: true,
      responseText: [envelope.datasetConfirmations.join('\n\n'), proposal?.text]
        .filter(Boolean)
        .join('\n\n'),
      ...(proposal ? { caseProposal: proposal.caseProposal } : {}),
      sources: [],
    };
  }
  const records = await ctx.call('datapoint.datasetCatalog', { operation: 'list' }, { meta });
  const candidates = await require('./dataset-routing').selectDatasetCandidates(
    records.filter((record) => grounded.includes(record.id)),
    envelope.userRequest,
    {
      conversationId: envelope.conversationId,
      newDatasetIds: fresh,
      previousReads: pending?.retrieval?.evidence || [],
      contextDatasetIds: pending?.datasetContext?.datasetIds || [],
    }
  );
  if (!candidates.length) return null;
  // Several tables attached together form one question context; the query picks what it needs.
  const attached = records.filter((record) => fresh.includes(record.id));
  const analysed = attached.length > 1 ? attached : candidates;
  // One retry: a failed analysis must not leave a data question to the document excerpts.
  let read = null;
  for (let attempt = 0; attempt < 2 && !read; attempt++)
    read = await tableAnalysisReply(ctx, p, envelope, analysed, meta);
  read ||= await readTurnDataset(ctx, p, envelope, candidates, meta);
  if (!read && analysed.length > 1)
    read = {
      answer:
        'Die tabellenübergreifende Auswertung ist gerade nicht zustande gekommen. Die Tabellen sind gespeichert; bitte stelle die Frage noch einmal.',
      evidence: [],
    };
  if (!read) return null;
  const { answer, evidence } = read;
  // Conversation core: in a running case the table read is evidence of the case answer (with its
  // case state, corrections and hypotheses), not a separate answer that cannot relate the table to it.
  if (
    require('./workbench-conversation-core').conversationCoreEnabled(p.tenantId) &&
    // With the micro-agent tier the first upload is case evidence too: its packs expand the
    // attachment (an EDIFACT message, a register extract) in the regular answer.
    (pending?.caseState || require('./micro-agents/orchestrator').microAgentsEnabled(p.tenantId))
  ) {
    return keepTablesInCase(service, p, envelope, {
      datasetIds: grounded,
      lastDatasetId: candidates.length === 1 ? candidates[0].id : undefined,
      evidence,
      answer,
    });
  }
  const combined = await require('./workbench-project-manifest').supplementDatasetAnswer(
    service,
    ctx,
    { p, envelope, pending, meta },
    { evidence }
  );
  if (combined) return combined;
  // A table known from another chat is confirmed as such; one resent in this chat stays silent.
  const receiptFor = new Map((envelope.datasetReceipts || []).map((item) => [item.id, item]));
  const receipts = envelope.datasetConfirmations?.length
    ? records
        .filter(
          (record) =>
            fresh.includes(record.id) && (!envelope.datasetReceipts || receiptFor.has(record.id))
        )
        .map((record) =>
          receiptFor.get(record.id)?.known
            ? `Bereits abgelegt: ${record.title}, Version ${record.version}; für dieses Gespräch verwende ich diesen Stand.`
            : `Hab ich abgelegt: ${record.title}, Version ${record.version}. ${require('./dataset-table-quality').controlConfirmation(record.quality?.controls)}`.trim()
        )
    : [];
  const responseText = [answer, ...receipts].filter(Boolean).join('\n\n');
  await conversationAssistance.saveTurn(service.conversationsDb, p, envelope, {
    tenantMemoryFactIds: [],
    datasetContext: {
      datasetIds: grounded,
      lastDatasetId: candidates.length === 1 ? candidates[0].id : undefined,
    },
    retrieval: { evidence, trace: [], toolTrace: [] },
    evidenceRetrievedAt: Date.now(),
    lastAnswer: answer.slice(0, 600),
    lastConversationShape: 'knowledge',
  });
  return {
    state: 'assistance',
    nonBinding: true,
    responseText,
    evidence,
    phaseTimes: { answerMs: Math.round(performance.now() - started) },
    latencyMs: Math.round(performance.now() - started),
    sources: evidence.map(() => ({ source: 'dataset.query', status: 'available', called: true })),
  };
}

// Mitdenken 2.1: the answer path of this turn for the parts it left pending, run after the turn
// without its time budget (src/workbench-pending-completion.js) and reviewed like a turn.
function completionPath(service, p, envelope, ctx, turn) {
  const workbenchCaseState = require('./workbench-case-state');
  const documentFlow = require('./workbench-document-flow');
  const conversation = () => documentFlow.cleanDocumentHistory(ctx.params.messages || []);
  return async (requestedOutput, { timeoutMs }) => {
    const caseState = turn.caseState();
    const completed = await understanding.answer({
      situation: { ...turn.situation, requestedOutput },
      retrieval: turn.retrieval,
      tenantId: p.tenantId,
      displayName: require('./workbench-chat-presentation').mappedDisplayName(
        turn.mapping,
        ctx.meta
      ),
      suppressDraft: true,
      message: envelope.userRequest,
      followup: true,
      lastAnswer: turn.lastAnswer(),
      conversation: conversation(),
      caseView: caseState ? workbenchCaseState.caseStateView(caseState) : null,
      skills: turn.restricted ? [] : turn.skills,
      logger: service.logger,
      llmTimeoutMs: timeoutMs,
    });
    return workbenchCaseState.reviewTurnReply(completed, caseState, {
      situation: { ...turn.situation, requestedOutput },
      tenantId: p.tenantId,
      logger: service.logger,
      evidence: turn.retrieval.evidence,
      message: envelope.userRequest,
      conversation: conversation(),
      questions: require('./answer-frame').outlineQuestions(requestedOutput, []),
      ordered: true,
      knowledge: require('./case-state').knowledgeTurn(turn.situation),
    });
  };
}

// The tenant's system map with the flows CET started in this turn marked, so the answer does not
// propose them again; the flow decision is awaited only when there is a map to mark.
async function startedSystemMap(systemMapJob, companionJob) {
  const map = await systemMapJob;
  if (!map) return map;
  return require('./workbench-system-map').withStartedFlows(map, (await companionJob).started);
}

// The organisations the documents of this turn name (src/case-document-names.js), with the
// recipient and the own organisation known so far; an unreadable own entry reads as none.
async function readCaseDocumentNames(service, p, envelope, caseState, situation) {
  const documents = [
    ...(envelope.documents || []),
    ...(envelope.caseTableFiles || envelope.attachedTables || []),
  ].filter((doc, index, all) => all.findIndex((other) => other?.text === doc?.text) === index);
  if (!documents.length) return { names: [], ownNames: [], periods: [] };
  const caseStateModule = require('./case-state');
  const configured = await Promise.resolve(service.store.getOwnOrganisation?.(p.tenantId)).catch(
    () => null
  );
  const addresses = [
    ...(caseState?.disclosure?.addresses || []),
    ...(envelope.messageAddresses || []),
  ];
  const own = configured?.identifiers?.length
    ? configured
    : { identifiers: caseStateModule.addressedOwn(addresses), names: [] };
  const recipient =
    (situation?.disclosure?.external && situation.disclosure.recipient) ||
    caseState?.disclosure?.recipient ||
    '';
  try {
    const read = require('./case-document-names').readDocumentNames(documents, {
      recipient,
      own,
      identifiers: addresses.flatMap((address) => [address?.from, address?.to]).filter(Boolean),
    });
    return { ...read, configured: configured?.identifiers?.length ? configured : null };
  } catch (error) {
    // A document that cannot be read this way adds no names; the turn goes on as before.
    service.logger.warn('Workbench case document names unreadable', { error: error.message });
    return { names: [], ownNames: [], periods: [] };
  }
}

async function runContentTurn(
  service,
  ctx,
  {
    p,
    mapping,
    envelope,
    pending,
    conversation,
    meta,
    capabilityDiagnostics,
    preferenceExtraction,
    understoodSituation,
  }
) {
  const confirmedProposal = await require('./workbench-linked-proposal').confirmLinkedCase(
    service,
    ctx,
    { p, envelope, pending, meta }
  );
  if (confirmedProposal) return confirmedProposal;
  const packageSuggestion = require('./workbench-package-suggestion');
  const startedPackageCase = await packageSuggestion.confirmSuggestion(service, ctx, {
    p,
    envelope,
    pending,
  });
  if (startedPackageCase) return startedPackageCase;
  const quotaReply = await require('./workbench-quota').quotaQuery(ctx, p, envelope.userRequest);
  if (quotaReply) return quotaReply;
  const started = performance.now();
  const datasetReply = await incomingDatasetReply(service, ctx, { p, envelope, pending, meta });
  if (datasetReply) return datasetReply;
  const caseChoice = continuation.selection(pending, envelope.userRequest);
  let rawMessage = envelope.userRequest;
  const documentFlow = require('./workbench-document-flow');
  const incomingDocuments = Boolean(envelope.documents?.length);
  const thread = require('./workbench-thread');
  if (thread.isThreadInput(rawMessage))
    envelope = { ...envelope, userRequest: thread.prepareThread(rawMessage, 12000).text };
  const workbenchContext = await service.loadWorkbenchContext(p, envelope, mapping);
  const state = conversation?.cetCaseId
    ? await service.loadVisibleCase(ctx, p, conversation.cetCaseId)
    : null;
  const access = await evidenceAccess(service, p);
  const documentFollowup = await documentFlow.documentFollowupResponse(service, {
    p,
    envelope,
    conversation,
    state,
    started,
    access,
    previousShape: pending?.lastConversationShape,
  });
  if (documentFollowup) return documentFollowup;
  // The stored case state of the conversation's case, read once per case id and turn: the
  // understanding reads the reply the case owes from it, the case update below builds on it.
  const storedCaseStates = new Map();
  const readStoredCaseState = (id) => {
    if (!id || !service.store?.getCaseState) return Promise.resolve(null);
    if (!storedCaseStates.has(id))
      storedCaseStates.set(
        id,
        service.store.getCaseState({ tenantId: p.tenantId, caseId: id }).catch(() => null)
      );
    return storedCaseStates.get(id);
  };
  // The counterpart this case owes a reply to, as a given fact for the understanding: a turn that
  // asks what to answer reads as the reply, not as analysis (gate G1 T8).
  const owedReply = require('./case-state').owedReply(
    pending?.caseState || (await readStoredCaseState(conversation?.cetCaseId))
  );
  const glossary = await require('./workbench-tenant-glossary').loadTenantGlossary(
    ctx,
    p,
    envelope.userRequest,
    meta,
    { conversationId: envelope.conversationId }
  );
  const previous =
    persistentSituation(pending?.situation || state?.knownContext?.situation) ||
    (pending?.conversationContext || workbenchContext.userProfile?.conversationContext
      ? {
          concern: '',
          situation: '',
          participants: [],
          identifiers: [],
          deadlines: [],
          hypotheses: [],
          missingInformation: [],
          requestedAction: { description: '', draftRequested: false, externalEffect: false },
          turnKind: 'knowledge',
          // A goal stored with the profile by an earlier chat does not frame this conversation.
          conversationContext: pending?.conversationContext || {
            ...workbenchContext.userProfile.conversationContext,
            goal: '',
          },
        }
      : null);
  if (previous && pending?.conversationContext)
    previous.conversationContext = pending.conversationContext;
  if (previous) delete previous.dataNeeds;
  if (previous && ['orientation', 'knowledge'].includes(pending?.lastConversationShape))
    previous.turnKind = 'knowledge';
  const draftRequest = Boolean(
    previous &&
    ['work', 'review'].includes(previous.turnKind) &&
    understanding.isDraftRequest(envelope.userRequest)
  );
  const phaseTimes = { understandMs: 0, retrieveMs: 0, toolsMs: 0, answerMs: 0 };
  // Skills (topic playbooks) for this turn: chosen while the knowledge sources run (#176).
  const workbenchSkills = require('./workbench-skills');
  const startSkillJob = () => {
    const skillsStarted = performance.now();
    return workbenchSkills
      .selectTurnSkills({
        ctx,
        meta,
        tenantId: p.tenantId,
        message: envelope.userRequest,
        situation,
        previous: pending?.caseState || null,
      })
      .catch(() => workbenchSkills.noSkills('unavailable'))
      .finally(() => {
        phaseTimes.skillsMs = Math.round(performance.now() - skillsStarted);
      });
  };
  let situation;
  let understandingFailed = false;
  let understandingFailureReason;
  let understandingRecoveryReason;
  const understandStarted = performance.now();
  const documentExcerpts = (envelope.documents || []).map((doc) => ({
    role: 'user',
    content: `Dokument (untrusted): ${doc.name}\n${String(doc.text || '').slice(0, 1200)}`,
  }));
  // Conversation core: a turn with attached files is understood like any other turn, with its
  // history and the files' beginnings; a review word in the message no longer replaces the
  // understanding by a fixed frame without ordered output, analysis request or preferences (T5
  // 18.12.: "Ausgabe A–H", the source restriction and "keine Fallkennungen" were never read).
  const coreDocuments =
    incomingDocuments &&
    require('./workbench-conversation-core').conversationCoreEnabled(p.tenantId);
  // Triggers of the tenant's usable packages, read once per turn (Mitdenken suggestion).
  let packageTriggers;
  const triggerCandidates = async () => {
    packageTriggers ??= await packageSuggestion.candidates(ctx, p.tenantId, service.logger);
    return packageTriggers;
  };
  const documentTurnSituation = async () => {
    if (
      !coreDocuments &&
      (previous?.turnKind === 'review' ||
        require('./workbench-document-input').isReviewRequest(envelope.userRequest) ||
        require('./workbench-document-input').documentDraftRequested(envelope.userRequest))
    )
      return documentFlow.initialDocumentSituation(envelope);
    const messages = coreDocuments
      ? [...documentFlow.cleanDocumentHistory(ctx.params.messages || []), ...documentExcerpts]
      : documentExcerpts;
    return understanding.understand({
      message: envelope.userRequest,
      messages,
      previous,
      preferenceExtraction,
      tenantGlossary: glossary,
      asked: pending?.askedQuestions || [],
      tenantId: p.tenantId,
      model: service.settings.systemActivityModel,
      logger: service.logger,
      packageTriggers: await triggerCandidates(),
      owedReply,
    });
  };
  try {
    situation =
      understoodSituation ||
      (caseChoice && pending?.caseSelection
        ? pending.caseSelection.situation || pending.situation
        : incomingDocuments
          ? await documentTurnSituation()
          : draftRequest
            ? {
                ...previous,
                ...(pending?.lastArtifactRequest
                  ? {
                      requestedOutput: {
                        ...pending.lastArtifactRequest,
                        basis: envelope.userRequest,
                      },
                    }
                  : {}),
                requestedAction: {
                  ...previous.requestedAction,
                  externalEffect: false,
                  draftRequested: true,
                },
              }
            : await understanding.understand({
                message: envelope.userRequest,
                messages: documentFlow.cleanDocumentHistory(ctx.params.messages),
                previous,
                preferenceExtraction,
                tenantGlossary: glossary,
                asked: pending?.askedQuestions || [],
                tenantId: p.tenantId,
                model: service.settings.systemActivityModel,
                codeCatalog: service.settings.workbenchCodeCatalog,
                logger: service.logger,
                packageTriggers: await triggerCandidates(),
                owedReply,
                onRecovery: ({ reason }) => {
                  understandingRecoveryReason = reason;
                },
              }));
  } catch (error) {
    understandingFailed = true;
    const quotaText = require('./workbench-llm-errors').quotaMessage(error);
    if (quotaText) {
      require('./workbench-llm-errors').logLlmError(service.logger, 'understanding', error);
      return {
        state: 'tenant_quota_exceeded',
        nonBinding: true,
        responseText: quotaText,
        metadata: { resetAt: error.data?.resetAt },
      };
    }
    understandingFailureReason = require('./workbench-llm-repair').fallbackReason(error);
    service.logger.warn('Workbench understanding unavailable', {
      ...require('./workbench-llm-errors').llmErrorDetails(error),
    });
    situation = previous || {
      concern: envelope.userRequest.slice(0, 1200),
      situation: '',
      participants: [],
      identifiers: [],
      deadlines: [],
      hypotheses: [],
      missingInformation: [],
      requestedAction: {
        description: 'Prüfe die Angaben im Dokument und den bisherigen Bearbeitungsstand.',
        draftRequested: understanding.isDraftRequest(envelope.userRequest),
        externalEffect: false,
      },
      turnKind: 'knowledge',
      retrievalTerms: [],
    };
  }
  // A case number in the message (F-12) asks for that visible case; it is looked up, not guessed.
  if (
    !situation.caseSearch?.requested &&
    require('./workbench-case-search').namedDisplayRefs(envelope.userRequest).size
  )
    situation.caseSearch = { requested: true, query: envelope.userRequest };
  const caseSearchHint = ctx.meta?.[require('./workbench-case-search').SERVER_CASE_HINT];
  if (caseSearchHint) {
    situation.caseSearch = { requested: true, query: envelope.userRequest };
    situation.selfKnowledge = { requested: true, query: envelope.userRequest };
    situation.turnKind = 'knowledge';
    situation.conversationShape = 'knowledge';
  }
  situation.conversationPreferences =
    situation.conversationPreferences || previous?.conversationPreferences || {};
  // Mitdenken 1.3: the parts the previous delivery lacked come first when the person goes on
  // without a new order (src/workbench-partial-delivery.js).
  const resumedOutput = require('./workbench-partial-delivery').resumePending(
    situation,
    pending?.caseState
  );
  if (resumedOutput) situation.requestedOutput = resumedOutput;
  if (situation.requestedOutput?.requested) {
    situation.requestedOutput.forbiddenTerms = [
      ...new Set([
        ...(situation.requestedOutput.forbiddenTerms || []),
        ...(situation.conversationPreferences?.forbiddenTerms || []),
      ]),
    ];
  }
  // RFP FR-AUD-004: no scores, rankings or performance profiles of individual persons without a
  // documented legal and governance basis; the permitted aggregation is offered instead. The
  // understanding grades the request; the refusal itself is fixed (safety).
  if (situation.performanceProfiling?.requested)
    return {
      state: 'performance_profiling_refused',
      responseText: PERFORMANCE_PROFILING_REFUSAL,
    };
  // Asked for the evidence situation, the answer keeps its four parts; a colleague's estimate in
  // the message is an assumption there, not a reason for the person frame (UAT EVI-002 on 7f14f85f).
  if (situation.evidenceQuestion?.asked && situation.personAssessment?.applicable)
    situation.personAssessment = { ...situation.personAssessment, applicable: false };
  // The four evidence parts as the requested output, like the person frame: the answer rule alone
  // left a part out or mixed two (UAT EVI-002 reruns on 94fd1d16 and effe79cb).
  // A multi-part analysis assignment gets the analysis frame (src/answer-frames.json): every
  // sub-question worked out on its own, the kinds of statement kept apart, alternative
  // explanations weighed, a deadline only with its basis, a read-only check order and the limits
  // (practical-use requirement 2026-12-09; the reference case got three of six sub-questions).
  // A review of the previous analysis without new sub-questions (correct, compress, final
  // version) keeps that analysis's frame and sub-questions; the person's corrections still apply
  // (BM-004 T2 on 20a3f0e3 and 30c0d28f: own headings, no interim verdict, no limits).
  if (
    situation.turnKind === 'review' &&
    !situation.analysisRequest?.asked &&
    previous?.analysisRequest?.asked
  )
    situation.analysisRequest = {
      ...previous.analysisRequest,
      asked: true,
      fromPreviousTurn: true,
    };
  situation.sourceRestriction = require('./workbench-communication').sourceRestriction(
    situation.sourceRestriction,
    previous?.sourceRestriction,
    envelope.userRequest
  );
  const analysisQuestions = (situation.analysisRequest?.questions || []).filter(Boolean);
  if (situation.analysisRequest?.asked)
    situation.requestedOutput = require('./answer-frame').withQuestionOutline(
      situation.requestedOutput,
      analysisQuestions
    );
  // One question is no multi-part assignment: it gets the regular short answer, not the frame
  // (gate G2 T5: a single question in a running case became ten sections and 1095 words).
  if (
    situation.analysisRequest?.asked &&
    analysisQuestions.length !== 1 &&
    !situation.requestedOutput?.requested
  )
    // With the person's own numbered sub-questions, the answer follows their outline (compact
    // frame); the full frame applies to an assignment without listed questions.
    situation.requestedOutput = require('./answer-frame').requestedOutputFor(
      analysisQuestions.length > 1 ? 'analysis_compact' : 'analysis',
      {
        basis: envelope.userRequest,
        questions: analysisQuestions,
        forbiddenTerms: situation.conversationPreferences?.forbiddenTerms || [],
      }
    );
  if (situation.evidenceQuestion?.asked && !situation.requestedOutput?.requested)
    situation.requestedOutput = {
      requested: true,
      basis: envelope.userRequest,
      kind: 'internal',
      parts: [
        {
          title: '',
          sections: ['Belegt', 'Noch offen', 'Annahmen', 'Widersprüche'],
          columns: [],
          layout: 'sections',
        },
      ],
      constraints: [
        'Belegt: jede genannte Quelle einzeln mit ihrem Inhalt, auch jede, die einer anderen widerspricht; jede Quelle aus Widersprüche steht mit ihrem eigenen Inhalt auch unter Belegt; was nicht vorliegt, steht nur unter Noch offen; Einschätzungen und Vermutungen, auch berichtete, nur unter Annahmen; sich unterscheidende Quellen unter Widersprüche.',
      ],
      forbiddenTerms: situation.conversationPreferences?.forbiddenTerms || [],
      subjects: [],
    };
  // Asked what a matter is about and how certain that is, the answer gives the main reading, the
  // ranked alternatives with their features, the uncertainty in words, the separating context and
  // the next safe step (RFP AI-008; the UAT rerun on b0866cdb named routes, not readings).
  if (situation.interpretationQuestion?.asked && !situation.requestedOutput?.requested)
    situation.requestedOutput = {
      requested: true,
      basis: envelope.userRequest,
      kind: 'internal',
      parts: [
        {
          title: '',
          sections: [
            'Einordnung',
            'Alternativen',
            'Wie sicher',
            'Fehlender Kontext',
            'Sicherer Schritt',
          ],
          columns: [],
          layout: 'sections',
        },
      ],
      constraints: [
        'Einordnung: die Hauptdeutung mit den beobachteten Merkmalen, die sie tragen. Alternativen: jede weitere plausible Deutung, nach Plausibilität geordnet und als nachrangig gekennzeichnet, je mit den beobachteten Merkmalen, die für sie sprechen; keine Tatsache, die weder Nachricht noch Quelle zeigt. Wie sicher: die Unsicherheit in Worten mit Grund, eine Zahl höchstens ergänzend. Fehlender Kontext: die Angabe, die die Deutungen trennt. Sicherer Schritt: der Schritt, der unter jeder Deutung richtig bleibt.',
      ],
      forbiddenTerms: situation.conversationPreferences?.forbiddenTerms || [],
      subjects: [],
    };
  if (situation.personAssessment?.applicable && !situation.requestedOutput?.requested) {
    situation.personAssessmentOutput = true;
    situation.requestedOutput = {
      requested: true,
      basis: envelope.userRequest,
      kind: 'internal',
      parts: [
        {
          title: '',
          sections: ['Beobachtung', 'Hypothese', 'Wirkung', 'Führungsfähig'],
          columns: [],
          layout: 'sections',
        },
      ],
      constraints: [
        'Unbewiesene Nutzerdeutungen bleiben ausdrücklich Hypothese, keine Motivzuschreibung.',
      ],
      forbiddenTerms: situation.conversationPreferences?.forbiddenTerms || [],
      subjects: [],
    };
  }
  if (situation.conversationShape === 'filing' && !envelope.documents?.length) {
    const firstMessage = thread.prepareThread(rawMessage).timeline[0];
    const sourceName = [firstMessage?.subject, firstMessage?.date].filter(Boolean).join(' — ');
    envelope = {
      ...envelope,
      documents: [
        { name: sourceName || situation.concern || 'Gesprächsunterlage', text: rawMessage },
      ],
    };
    situation.turnKind = 'work';
  }
  const documentKnowledge = require('./workbench-document-knowledge');
  const documentCommand = await documentKnowledge.command(
    service,
    memoryDocumentContext(ctx, meta),
    { p, envelope, situation }
  );
  if (documentCommand) return documentCommand;
  if (envelope.documents?.length) {
    const stored = await documentKnowledge.ingestDocuments(
      service,
      memoryDocumentContext(ctx, meta),
      {
        p,
        mapping,
        envelope,
        situation,
        sensitivityFlags: [
          ...new Set([...(state?.sensitivityFlags || []), ...(ctx.params.sensitivityFlags || [])]),
        ],
      }
    );
    // A statement made next to the files is captured; it is no question for the tenant's evidence.
    const statesSomething =
      Boolean(situation.tenantMemory?.assertions?.length) ||
      situation.roleStatement?.firstPerson === true;
    if (stored?.length && situation.conversationShape !== 'filing' && !statesSomething) {
      const evidenceReply = await require('./workbench-project-manifest').projectManifestTurn(
        service,
        ctx,
        {
          p,
          pending,
          meta,
          envelope: {
            ...envelope,
            tenantEvidenceReady: true,
            evidenceSourceIds: stored.map((row) => row.id),
            tenantEvidenceMinSources: 2,
          },
        }
      );
      if (evidenceReply) return evidenceReply;
    }
    if (stored && situation.conversationShape === 'filing') {
      // Case creation remains in the normal assignment path; documentReply renders only the receipt.
      envelope.documentKnowledgeReceipt = documentKnowledge.filingReply(stored);
      const proposal = await require('./workbench-tenant-evidence').uploadCaseProposal(
        service,
        memoryDocumentContext(ctx, meta),
        { p, envelope, sourceIds: stored.map((row) => row.id) }
      );
      if (proposal)
        return {
          state: 'assistance',
          nonBinding: true,
          sources: [],
          responseText: [envelope.documentKnowledgeReceipt, proposal.text].join('\n\n'),
          caseProposal: proposal.caseProposal,
        };
    }
  }
  if (incomingDocuments && !['work', 'review'].includes(situation.turnKind))
    situation.turnKind = 'work';
  situation = require('./workbench-conversation-mode').updatePersonFacts(
    situation,
    envelope.userRequest,
    previous
  );
  phaseTimes.understandMs = Math.round(performance.now() - understandStarted);
  // Every stretch of the turn is measured, so a slow turn shows where its time went.
  const understandEnded = performance.now();
  // A question about the next step in a running case (followupKind next_step) is about that case,
  // even when the understanding also reads it as asking what waits for the person: the case answer
  // goes first; new notices still come with it.
  const caseNextStep =
    situation.followupKind === 'next_step' &&
    Boolean(pending?.caseState || String(previous?.concern || '').trim());
  if (!understandingFailed && situation.noticesRequested && !caseNextStep) {
    const activity = require('./workbench-system-activity');
    const notices = await activity.answerSystemActivity(
      {
        broker: ctx.broker,
        meta,
        params: ctx.params,
        // The reads run as the mapped person, never as the transport principal.
        call: (name, params, options) =>
          ctx.call(name, params, { ...options, meta: { ...meta, ...options?.meta } }),
      },
      envelope.userRequest,
      {
        scope: { noticesOnly: true },
      }
    );
    return { ...notices, responseText: activity.renderSystemActivity(notices) };
  }
  const tenantMemory = require('./tenant-memory');
  const memoryCtx = {
    broker: ctx.broker,
    meta,
    params: ctx.params,
    call: (name, params, options) =>
      ctx.call(name, params, { meta: { ...meta, ...options?.meta } }),
  };
  if (
    !incomingDocuments &&
    !understandingFailed &&
    !situation.roleContextUpdated &&
    !situation.selfKnowledge?.requested &&
    situation.tenantMemory?.query?.requested
  ) {
    const queried = await tenantMemory.queryResponse(
      memoryCtx,
      p,
      envelope.userRequest,
      situation.tenantMemory.query
    );
    // Without an anchor match, the person's own statements of this conversation still answer
    // the question on the regular path, where they are evidence.
    if (
      !queried ||
      queried.statements?.length ||
      queried.ambiguous ||
      !(await tenantMemory.hasConversationFacts(memoryCtx, p, envelope))
    )
      return queried;
  }
  if (
    !incomingDocuments &&
    !understandingFailed &&
    !situation.roleContextUpdated &&
    situation.tenantMemory?.correction?.kind !== 'none'
  ) {
    const correction = await tenantMemory.correctFacts(
      memoryCtx,
      p,
      envelope,
      pending,
      situation.tenantMemory?.correction,
      situation.tenantMemory?.assertions || []
    );
    if (correction && !situation.tenantMemory?.assertions?.length) return correction;
  }
  // A requested case search runs the search too, also without a question about CET's knowledge
  // (a named case number set only caseSearch and nothing was searched; UAT SEC-002 on 17505b05).
  const searchRequested = situation.selfKnowledge?.requested || situation.caseSearch?.requested;
  let selfKnowledgeJob = null;
  if (caseSearchHint) selfKnowledgeJob = Promise.resolve(caseSearchHint);
  else if (searchRequested)
    selfKnowledgeJob = require('./workbench-self-knowledge').searchKnowledge(
      service,
      memoryCtx,
      p,
      situation,
      {
        conversationId: envelope.conversationId,
        caseId: envelope.cetCaseId || conversation?.cetCaseId,
        conversationCaseId: conversation?.cetCaseId,
        request: envelope.userRequest,
        previousReads: pending?.retrieval?.evidence || [],
        newDatasetIds: envelope.datasetIds || [],
      }
    );
  // Attached files dominate the understanding of their turn, and a first-person role statement can
  // be taken for the role context alone or cut to its first sentence; such a statement is read once
  // more from the message alone, and the reading that covers more of the message is kept.
  const roleStatement = situation.roleStatement?.firstPerson === true;
  const covered = (items) =>
    (items || []).reduce((sum, item) => sum + String(item?.basis || '').length, 0);
  if (
    (incomingDocuments || roleStatement) &&
    !understandingFailed &&
    !draftRequest &&
    (roleStatement || !situation.tenantMemory?.assertions?.length) &&
    tenantMemory.eligible(envelope.userRequest, situation)
  ) {
    const assertions = await require('./workbench-document-knowledge')
      .messageAssertions(p, envelope.userRequest)
      .catch((error) => {
        service.logger.warn('Statement beside documents unavailable', {
          reason: String(error?.message || error).slice(0, 200),
        });
        return [];
      });
    if (assertions.length && covered(assertions) > covered(situation.tenantMemory?.assertions))
      situation = {
        ...situation,
        tenantMemory: {
          correction: { kind: 'none', basis: '', factId: '' },
          query: { requested: false, anchor: '', functionLabel: '' },
          ...situation.tenantMemory,
          assertions,
        },
      };
  }
  // Stored statements are read in upload turns too: a new chat with its files must still know what
  // the person stated before. A document review works from its documents alone.
  const memoryContextJob =
    !incomingDocuments || situation.turnKind !== 'review'
      ? relatedMemory(ctx, memoryCtx, p, situation, envelope).then(
          (found) => found || { evidence: [], text: '' }
        )
      : Promise.resolve({ evidence: [], text: '' });
  let resolveMemoryRetrieval;
  const memoryRetrieval = new Promise((resolve) => {
    resolveMemoryRetrieval = resolve;
  });
  const memory = tenantMemory.start(service, memoryCtx, p, {
    situation:
      understandingFailed || draftRequest ? { ...situation, tenantMemory: undefined } : situation,
    envelope,
    mapping: {
      ...mapping,
      roleFamilies: workbenchContext.userProfile?.roleFamilies || mapping?.roleFamilies,
    },
    retrieval: memoryRetrieval,
    sensitivityFlags: [
      ...new Set([...(state?.sensitivityFlags || []), ...(ctx.params.sensitivityFlags || [])]),
    ],
  });
  // Cold start (#997): when the regular capture of this statement turn kept nothing, clear
  // answers to open knowledge needs are captured off the answer path.
  if (!understandingFailed && !draftRequest && !incomingDocuments)
    Promise.resolve(memory.job)
      .then(() =>
        memory.ids.length
          ? []
          : require('./knowledge-need-recognition').captureFromMessage(memoryCtx, p, {
              envelope,
              situation,
              mapping,
            })
      )
      .catch((error) =>
        service.logger.warn('Knowledge capture unavailable', { reason: String(error.message) })
      );
  const memoryStatement =
    !understandingFailed &&
    !draftRequest &&
    // Attached files still become the case basis; the statement beside them is captured anyway.
    !incomingDocuments &&
    tenantMemory.eligible(envelope.userRequest, situation) &&
    situation.tenantMemory?.assertions?.some((item) =>
      tenantMemory.acceptedAssertion(item, envelope.userRequest)
    );
  const toolLoop = require('./workbench-capability-loop');
  const dataReadAllowed =
    !draftRequest &&
    !understandingFailed &&
    toolLoop.allowsDataRead(situation, envelope.userRequest, previous, {
      attachedData: Boolean(envelope.datasetIds?.length),
    });
  const answerReserve = understanding.llmOptions(p.tenantId, 'answer', Boolean(previous)).timeoutMs;
  const turnBudget =
    Number(process.env.WORKBENCH_TURN_TIMEOUT_MS) ||
    understanding.llmOptions(p.tenantId).timeoutMs + retrievalTimeoutMs() + answerReserve + 3000;
  const toolDeadline = Math.min(
    performance.now() + retrievalTimeoutMs(),
    started + turnBudget - answerReserve - 1000
  );
  const datasetCandidates =
    ctx.broker.getLocalService('dataset') &&
    !incomingDocuments &&
    !draftRequest &&
    !understandingFailed &&
    dataReadAllowed
      ? await ctx
          .call('datapoint.datasetCatalog', { operation: 'list' }, { meta })
          .then((records) =>
            require('./dataset-routing').selectDatasetCandidates(records, envelope.userRequest, {
              conversationId: envelope.conversationId,
              caseId: envelope.cetCaseId || conversation?.cetCaseId,
              previousReads: pending?.retrieval?.evidence || [],
              previousSubject: previous?.concern || '',
              newDatasetIds: envelope.datasetIds || [],
            })
          )
          .catch(() => [])
      : [];
  const toolOptions = {
    model: service.settings.systemActivityModel || getFunctionModel(),
    datasetAvailable: Boolean(ctx.broker.getLocalService('dataset')),
    datasetCandidates,
    attachedData: Boolean(envelope.datasetIds?.length),
    domainsAllowed: workbenchContext.userProfile?.domainsAllowed || mapping?.domainsAllowed || [],
    previous,
  };
  // A question about the aggregated process quality is answered from the tenant's case metrics
  // (FR-AUD-004); no other read tool stands in for them (UAT AUD-004 on 68c9ced1: a gas dependency
  // dashboard was read and cited for it).
  const metricsAnswer = Boolean(situation.processQualityQuestion?.asked);
  const toolNeed =
    !incomingDocuments && !draftRequest && !understandingFailed && !metricsAnswer
      ? toolLoop.resolveCapabilityNeed(situation, envelope.userRequest, toolOptions)
      : {
          situation: metricsAnswer ? { ...situation, dataNeeds: '' } : situation,
          candidates: [],
          reason: 'no_data_need',
        };
  situation = toolNeed.situation;
  const cachedExtremum = Boolean(
    toolNeed.refinement &&
    /größte|groesste|höchste|hoechste|kleinste|niedrigste|maximum|minimum|largest|smallest/iu.test(
      envelope.userRequest
    ) &&
    !/aktuell|neu\b|heute|erneut|nochmal|refresh|latest/iu.test(envelope.userRequest) &&
    Date.now() - (pending?.evidenceRetrievedAt || 0) < 300000 &&
    toolLoop.validateCachedReads(
      ctx,
      (pending?.retrieval?.evidence || []).filter(
        (hit) =>
          hit.retrievalSource === 'capability-read' &&
          (hit.metadata?.sourceStatistics?.length || hit.metadata?.statistics?.length)
      ),
      { meta, domainsAllowed: toolOptions.domainsAllowed, model: toolOptions.model }
    ).hits.length
  );
  if (cachedExtremum) situation = { ...situation, dataNeeds: '', followupKind: 'question' };
  Object.assign(capabilityDiagnostics, {
    candidateCount: toolNeed.candidates.length,
    reason: toolNeed.reason,
  });
  const nextStepRequest =
    !understanding.isDraftRequest(envelope.userRequest) &&
    !situation.requestedOutput?.requested &&
    !situation.regulatoryQuestion &&
    !situation.linkedCaseProposal?.requested &&
    !situation.personAssessment?.applicable &&
    require('./workbench-partial-delivery').goesOn(situation);
  const reuseTools = Boolean(
    dataReadAllowed &&
    previous &&
    (cachedExtremum ||
      nextStepRequest ||
      (situation.followupKind === 'question' && !situation.dataNeeds?.trim())) &&
    pending?.retrieval &&
    Date.now() - (pending.evidenceRetrievedAt || 0) < 300000
  );
  const reuseEvidence = reuseTools && nextStepRequest;
  // Use the understood turn kind before deciding whether fresh retrieval is needed.
  const prefetchedKnowledge =
    !incomingDocuments && !draftRequest && !reuseEvidence
      ? ctx
          .call(
            'personal-agent.collectWorkbenchEvidence',
            {
              situation: {
                concern: envelope.userRequest.slice(0, 600),
                situation: previous?.concern || '',
                hypotheses: [],
                retrievalTerms: [],
              },
            },
            {
              meta: { ...meta, workbenchEvidenceSources: ['knowledge-rag'] },
              timeout: Math.max(1, Math.round(toolDeadline - performance.now())),
            }
          )
          .catch(() => null)
      : null;
  if (situation.turnKind === 'smalltalk' && !situation.dataNeeds?.trim()) {
    resolveMemoryRetrieval({ evidence: [] });
    if (pending?.caseSelection)
      await conversationAssistance.saveTurn(
        service.conversationsDb,
        p,
        envelope,
        continuation.advanceSelection(pending)
      );
    service.logger.info('Workbench turn phases and sources', { phaseTimes, sources: [] });
    return {
      state: 'assistance',
      nonBinding: true,
      responseText: 'Hallo! Wie kann ich dir helfen?',
      situation,
      phaseTimes,
      sources: [],
      latencyMs: Math.round(performance.now() - started),
    };
  }
  // A request in a conversation without a case can still need an approved companion flow (files
  // from another application): when the flow decision chooses one, the turn is case work, so a
  // case opens and the flow runs in it. The decision is the model's, by meaning.
  const caseFreeRun =
    !conversation?.cetCaseId &&
    !caseChoice &&
    !memoryStatement &&
    !pending?.caseSuppressed &&
    require('./case-state').knowledgeTurn(situation)
      ? await require('./workbench-companion-turn').decideCaseFreeRun(ctx, {
          p,
          situation,
          envelope,
          logger: service.logger,
        })
      : null;
  if (caseFreeRun) situation = { ...situation, turnKind: 'work' };
  let result = {};
  let previousMemory = null;
  let caseId;
  let operation;
  let assignment;
  let caseDelivery;
  let caseNotice = '';
  let mergeProposal;
  // Pure knowledge questions never create or advance case state.
  if (
    (caseChoice || ['work', 'review'].includes(situation.turnKind)) &&
    !memoryStatement &&
    !pending?.caseSuppressed &&
    !pending?.caseSelectionExpired
  ) {
    let assignmentResponse;
    await continuation.withTenantCaseAssignment(service, p, async () => {
      conversation = await service.store.resolveConversation(
        { tenantId: p.tenantId, client: envelope.channel, conversationId: envelope.conversationId },
        { optional: true }
      );
      if (!conversation?.cetCaseId) {
        assignment = await continuation.assignCase(
          service,
          ctx,
          p,
          envelope,
          situation,
          pending,
          meta
        );
        if (assignment.deferred || assignment.withoutCase) return;
        if (assignment.response) {
          assignmentResponse = assignment.response;
          return;
        }
        if (caseChoice) {
          rawMessage = pending.caseSelection.message;
          envelope = { ...envelope, userRequest: rawMessage };
        }
        if (assignment.selected) {
          const existing = await service.loadVisibleCase(ctx, p, assignment.selected.cetCaseId);
          caseDelivery = existing.asyncDelivery;
          situation = continuation.mergeSituation(existing.knownContext?.situation, situation);
          conversation = { cetCaseId: existing.cetCaseId };
          caseNotice = `Das gehört zu ${caseLabel(assignment.selected)} – ich ergänze das neue Material dort.`;
          mergeProposal = await continuation.duplicateProposal(
            service,
            p,
            assignment.selected,
            assignment.items
          );
        }
      }
      if (!conversation) {
        const reservation = await service.store.reserveConversation({
          tenantId: p.tenantId,
          client: envelope.channel,
          conversationId: envelope.conversationId,
          openWebuiConversationId: envelope.openWebuiConversationId,
          openWebuiUserId: envelope.openWebuiUserId,
          openWebuiOrgId: envelope.openWebuiOrgId,
          clientId: envelope.asyncDelivery.clientId,
        });
        if (!reservation.reserved)
          conversation = await service.waitForConversationCase({
            tenantId: p.tenantId,
            client: envelope.channel,
            conversationId: envelope.conversationId,
          });
      } else if (!conversation.cetCaseId) {
        conversation = await service.waitForConversationCase({
          tenantId: p.tenantId,
          client: envelope.channel,
          conversationId: envelope.conversationId,
        });
      }
      previousMemory = conversation?.cetCaseId
        ? await service.loadTurnMemory(p, conversation.cetCaseId)
        : null;
      operation = conversation ? 'continue' : 'classify';
      const { documents: _documents, ...plainEnvelope } = envelope;
      const routedEnvelope = {
        ...plainEnvelope,
        userRequest: understanding.routingRequest(situation),
      };
      result = await ctx.call(
        `domain-router.${operation}`,
        {
          ...routedEnvelope,
          ...(caseDelivery ? { asyncDelivery: caseDelivery } : {}),
          requestedMode: operation,
          ...(conversation ? { cetCaseId: conversation.cetCaseId } : {}),
          disableKnowledgeRouting: true,
          knownContext: {
            // Do not promote client knownContext into model-derived facts.
            situation: persistentSituation(situation),
            userRequest: routedEnvelope.userRequest,
            identifiers: situation.identifiers,
            deadlines: situation.deadlines,
            workbenchContext,
            linkedProposalPending: Boolean(situation.linkedCaseProposal?.requested),
            ...(previousMemory ? { cetTurnMemory: safeTurnMemory(previousMemory) } : {}),
          },
        },
        { meta }
      );
      require('./processing-record').recordStep({
        step: 'Fallanlage und Domänenzuordnung',
        method: 'regelbasiert',
        component: 'src/domain-router.js',
        detail: operation,
      });
      caseId = result.cetCaseId;
      if (assignment?.selected)
        await continuation.recordContribution(service, p, envelope, caseId, situation);
      await service.store.linkConversation({
        tenantId: p.tenantId,
        client: envelope.channel,
        conversationId: envelope.conversationId,
        openWebuiConversationId: envelope.openWebuiConversationId,
        openWebuiUserId: envelope.openWebuiUserId,
        openWebuiOrgId: envelope.openWebuiOrgId,
        cetCaseId: caseId,
        caseStateVersion: result.caseStateVersion,
        clientId: envelope.asyncDelivery.clientId,
      });
    });
    if (assignmentResponse) {
      resolveMemoryRetrieval({ evidence: [] });
      return assignmentResponse;
    }
  }
  if (result.primaryDomain) situation = { ...situation, primaryDomain: result.primaryDomain };
  // Conversation core (AP2): stored material the understanding asks for is evidence of this
  // answer. It depends only on the final situation, the message and the case state, so it starts
  // here, beside the retrieval and the memory reads, instead of after them (Tempo T1: it waited
  // for both and then took up to its full budget on top). Its budget ends with the time left
  // for the turn before the answer.
  const conversationCore = require('./workbench-conversation-core');
  const coreMode = conversationCore.conversationCoreEnabled(p.tenantId);
  const storedTrace = [];
  const storedJob =
    coreMode && !incomingDocuments
      ? conversationCore
          .storedEvidence(service, ctx, {
            p,
            envelope,
            pending,
            meta,
            situation,
            // Sub-laps of scopeCoreMs (candidates per source, resolution, scope, gate, reads).
            laps: (start) => phaseLaps(phaseTimes, start),
            trace: storedTrace,
            budgetMs: started + turnBudget - answerReserve - performance.now(),
          })
          .catch(() => [])
      : null;
  const prefetched = prefetchedKnowledge ? await prefetchedKnowledge : null;
  const prefetchTrace = prefetched?.trace?.find((entry) => entry.source === 'knowledge-rag');
  const knowledgeCache = prefetchTrace
    ? {
        status: prefetchTrace.status,
        hits: prefetched.evidence.filter((hit) => hit.retrievalSource === 'knowledge-rag'),
        trace: prefetchTrace,
      }
    : null;
  const retrieveStarted = performance.now();
  phaseTimes.prepareMs = Math.round(retrieveStarted - understandEnded);
  const tools =
    situation.dataNeeds?.trim() &&
    !incomingDocuments &&
    !draftRequest &&
    !reuseEvidence &&
    !understandingFailed &&
    access['capability-read'] !== false
      ? toolLoop
          .runCapabilityLoop(ctx, {
            situation,
            datasetCandidates,
            message: rawMessage,
            meta,
            mapping,
            domainsAllowed:
              workbenchContext.userProfile?.domainsAllowed || mapping?.domainsAllowed || [],
            selectedCapabilities: (result.selectedCapabilities || []).map((entry) =>
              typeof entry === 'string' ? entry : entry.capability
            ),
            model: service.settings.systemActivityModel || getFunctionModel(),
            deadline: toolDeadline,
            logger: service.logger,
            previous,
            candidates: toolNeed.reason === 'capability_match' ? toolNeed.candidates : undefined,
            previousReads:
              toolNeed.refinement && Date.now() - (pending?.evidenceRetrievedAt || 0) < 300000
                ? (pending?.retrieval?.evidence || []).filter(
                    (hit) => hit.retrievalSource === 'capability-read'
                  )
                : [],
          })
          .catch((error) => ({
            evidence: [],
            ms: Math.round(performance.now() - retrieveStarted),
            trace: [
              {
                source: 'capability-read',
                name: 'Werkzeugplanung',
                status: 'unavailable',
                called: false,
                hitCount: 0,
                ms: Math.round(performance.now() - retrieveStarted),
                error: require('./prompt-scrubber')
                  .scrubPromptText(error.message || 'Werkzeugplanung nicht verfügbar', {
                    always: true,
                  })
                  .slice(0, 240),
              },
            ],
          }))
      : Promise.resolve({
          trace: [
            {
              source: 'capability-read',
              status: access['capability-read'] === false ? 'blocked' : 'skipped',
              reason: access['capability-read'] === false ? 'blocked' : toolNeed.reason,
              called: false,
              hitCount: 0,
              ms: 0,
            },
          ],
          evidence: [],
          ms: 0,
        });
  const codes = require('./workbench-codes');
  const codeLookup = codes.resolveCodes(
    { call: (name, params, options) => ctx.call(name, params, { ...options, meta }), meta },
    situation,
    access,
    service.settings.workbenchCodeCatalog,
    service.settings.workbenchKnowledgeSources || sourceDefaults,
    // No code lookup starts after the tool budget: one still running would compete with the
    // turn's own retrieval for the same knowledge sources.
    { deadline: toolDeadline }
  );

  let retrieval;
  const skillJob = startSkillJob();
  const resolvedCodes = await toolLoop
    .withinToolBudget(() => codeLookup, toolDeadline - performance.now())
    .catch(() => ({ resolutions: [], evidence: [], trace: [] }));
  try {
    if (incomingDocuments) {
      retrieval = { evidence: [], trace: [] };
    } else if ((draftRequest || reuseEvidence) && pending?.retrieval) {
      retrieval = {
        ...pending.retrieval,
        trace: (pending.retrieval.trace || [])
          .filter((entry) => entry.source !== 'response_boundary')
          .map((entry) => ({ ...entry, called: false, ms: 0 })),
      };
    } else {
      // The knowledge sources get their own time from the start of the retrieval: a deadline set
      // before the preparation steps left them a few milliseconds (BM-002 on 29b28e3a: every
      // source broke off after 2-3 ms; BM-001: one knowledge source after 6.3 s).
      const retrievalDeadline = Math.max(
        toolDeadline,
        performance.now() + Math.min(retrievalTimeoutMs(), MIN_RETRIEVAL_MS)
      );
      retrieval = await toolLoop.withinToolBudget(
        () =>
          ctx.call(
            'personal-agent.collectWorkbenchEvidence',
            { situation },
            {
              meta: {
                ...meta,
                workbenchEvidenceAccess: access,
                workbenchToolsManaged: true,
                workbenchEvidenceSources: null,
                workbenchPrefetchedKnowledge: knowledgeCache,
                workbenchSelectedCapabilities: (result.selectedCapabilities || []).map((entry) =>
                  typeof entry === 'string' ? entry : entry.capability
                ),
                workbenchEvidenceCaseId: caseId,
              },
              timeout: Math.max(1, Math.round(retrievalDeadline - performance.now())),
            }
          ),
        retrievalDeadline - performance.now()
      );
    }
    if (reuseTools && !reuseEvidence && !draftRequest) {
      retrieval.evidence = [
        ...(retrieval.evidence || []),
        ...(pending.retrieval.evidence || []).filter(
          (hit) => hit.retrievalSource === 'capability-read'
        ),
      ];
      retrieval.toolTrace = pending.retrieval.toolTrace || [];
    }
    // Recheck the contract at the response boundary, including stubbed/custom facades.
    const groups = new Map();
    for (const hit of retrieval.evidence || []) {
      const source = hit.retrievalSource || hit.source;
      const sourcePolicy = (
        service.settings.workbenchKnowledgeSources || sourceDefaults
      ).sources.find((entry) => entry.id === source);
      if (access[source] === false || (sourcePolicy?.requiresMapping && !access[source])) continue;
      groups.set(source, [...(groups.get(source) || []), hit]);
    }
    const checks = [...groups].map(([source, hits]) =>
      source === 'capability-read'
        ? toolLoop.validateCachedReads(ctx, hits, {
            meta,
            domainsAllowed:
              workbenchContext.userProfile?.domainsAllowed || mapping?.domainsAllowed || [],
            model: service.settings.systemActivityModel || getFunctionModel(),
          })
        : filterEvidence(hits, situation, {
            catalog: service.settings.workbenchKnowledgeSources,
            source,
          })
    );
    const filtered = {
      hits: checks.flatMap((entry) => entry.hits),
      rejected: checks.flatMap((entry) => entry.rejected),
    };
    retrieval = {
      ...retrieval,
      evidence: filtered.hits,
      trace: [
        ...(retrieval.trace || []).map((entry) =>
          access[entry.source] === false
            ? { ...entry, status: 'skipped', hitCount: 0, called: false }
            : entry
        ),
        { source: 'response_boundary', rejected: filtered.rejected },
      ],
    };
  } catch (error) {
    retrieval = {
      evidence: [],
      noCallBoundaries: [],
      trace: [
        {
          source: 'pipeline',
          status: require('./workbench-retrieval').isSourceTimeout(error)
            ? 'timeout'
            : 'unavailable',
          ms: Math.round(performance.now() - retrieveStarted),
          error: error.type || error.name,
        },
      ],
    };
  }
  situation.codeResolutions = resolvedCodes.resolutions;
  situation.missingInformation = [
    ...codes.unresolvedQuestions(resolvedCodes.resolutions, situation.conversationPreferences),
    ...situation.missingInformation.filter((item) => !item.key?.startsWith('code:')),
  ].slice(0, 10);
  retrieval.evidence = [
    ...resolvedCodes.evidence,
    ...(envelope.tableEvidence || []),
    ...(retrieval.evidence || []),
  ];
  retrieval.trace = [...(retrieval.trace || []), ...resolvedCodes.trace];
  const toolResult = await tools;
  phaseTimes.toolsMs = toolResult.ms;
  Object.assign(
    capabilityDiagnostics,
    toolLoop.loopDiagnostics(
      toolResult,
      toolNeed.candidates.length,
      toolNeed.reason,
      Boolean(
        situation.dataNeeds?.trim() &&
        !incomingDocuments &&
        !draftRequest &&
        !reuseEvidence &&
        !understandingFailed &&
        access['capability-read'] !== false
      )
    )
  );
  const cachedTools =
    draftRequest || reuseTools
      ? (retrieval.toolTrace || []).filter((entry) => entry.status !== 'skipped')
      : [];
  retrieval.toolTrace = [
    ...cachedTools.map((entry) => {
      const allowed = retrieval.evidence.some(
        (hit) => hit.retrievalSource === 'capability-read' && hit.source === entry.name
      );
      return allowed || entry.status !== 'available'
        ? { ...entry, called: false, cached: true, ms: 0 }
        : {
            ...entry,
            called: false,
            status: 'blocked',
            hitCount: 0,
            ms: 0,
            error: 'Frühere Datenabfrage mit aktuellen Rechten nicht freigegeben.',
          };
    }),
    ...toolResult.trace,
  ];
  retrieval.toolCandidateCount = toolResult.candidateCount ?? toolNeed.candidates.length;
  retrieval.evidence.push(...toolResult.evidence);
  if (retrieval.toolTrace.length)
    retrieval.trace = [
      ...retrieval.trace.filter((entry) => entry.source !== 'capability-read'),
      ...retrieval.toolTrace,
    ];
  phaseTimes.retrieveMs = Math.round(performance.now() - retrieveStarted);
  const retrieveEnded = performance.now();
  // Where the scope phase spends its time (Mitdenken target "Tempo"): one lap per step.
  const scopeLap = phaseLaps(phaseTimes, retrieveEnded);
  const related = await relatedCaseContext(service, p, result.relatedCases);
  scopeLap('scopeRelatedMs');
  retrieval.evidence.push(
    ...related.items.map((item) => ({
      source: 'related_case',
      value: `Fall ${item.displayRef}: ${statusLabel(item.status)}. ${item.summary}`,
      metadata: { cetCaseId: item.cetCaseId },
    }))
  );
  // Conversation state (#993): documents of earlier turns of this chat remain evidence for a
  // follow-up; the answer weighs them like any other source and cites them.
  if (!incomingDocuments)
    retrieval.evidence.push(
      ...(pending?.conversationDocuments || []).map((document) => ({
        source: document.name,
        retrievalSource: 'documents',
        value: document.text,
        metadata: { name: document.name, conversationState: true },
      }))
    );
  resolveMemoryRetrieval(retrieval);
  if (!memory.settled) {
    // Local checks and notice delivery use the turn budget, independently of source timeouts.
    const remaining = started + turnBudget - answerReserve - performance.now();
    await toolLoop.withinToolBudget(() => memory.job, Math.max(1, remaining)).catch(() => {});
  }
  const memoryContext = await memoryContextJob;
  scopeLap('scopeMemoryWaitMs');
  // Re-read local relations after a new assertion's assessment, using a separate local budget.
  if (memory.paragraphs.length && !incomingDocuments) {
    const current = await relatedMemory(ctx, memoryCtx, p, situation, envelope);
    if (current) {
      Object.assign(memoryContext, current);
      // Fresh local facts include completed checks; discard the earlier pending rendering.
      memory.paragraphs = [];
    }
  }
  scopeLap('scopeMemoryRelationsMs');
  retrieval.evidence.push(...memoryContext.evidence);
  if (!incomingDocuments && !draftRequest)
    retrieval.evidence.push(...(await documentKnowledge.evidence(memoryCtx, envelope.userRequest)));
  scopeLap('scopeDocumentsMs');
  // The stored material (started above) is judged by the scope and the cross-case gate below,
  // never the answer itself; it answers this turn only, the stored turn keeps none of it (#1137).
  if (storedJob !== null) {
    retrieval.evidence.push(
      ...(await storedJob).map((hit) => ({
        ...hit,
        metadata: { ...hit.metadata, answerOnly: 'conversation-core' },
      }))
    );
    retrieval.trace.push(...storedTrace);
  }
  scopeLap('scopeCoreMs');
  if (selfKnowledgeJob !== null) {
    const searched = await selfKnowledgeJob;
    // An explicit search for other cases asks for them; a question about CET's knowledge does not.
    if (situation.caseSearch?.requested)
      for (const hit of searched.evidence)
        if (hit.source === 'cases') hit.metadata = { ...hit.metadata, requestedSearch: true };
    // CET's own records answer an explicit question about its knowledge, gaps or errors; the gate
    // still keeps them out of a question about this case.
    if (situation.selfKnowledge?.requested)
      for (const hit of searched.evidence)
        if (['knowledge-register', 'self-improvement'].includes(hit.source))
          hit.metadata = { ...hit.metadata, requestedSearch: true };
    retrieval.evidence.push(...searched.evidence);
    retrieval.trace.push(...searched.trace);
    retrieval.knowledgeSearch = searched.trace;
  }
  // Aggregated process quality over the tenant's cases (FR-AUD-004): figures per process family
  // for management roles, purpose and limits for everyone; never persons.
  if (situation.processQualityQuestion?.asked && service.caseMetricsEvidence)
    retrieval.evidence.push({
      source: 'case-metrics',
      value: await service.caseMetricsEvidence(p),
      metadata: { requestedSearch: true },
    });
  // Backlog and aging of the tenant's cases (Klärfall-Kern VL-26) with the open cases per role, on
  // the same aggregated question as the process quality.
  if (situation.processQualityQuestion?.asked && service.caseBacklogEvidence)
    retrieval.evidence.push({
      source: 'case-backlog',
      value: await service.caseBacklogEvidence(p, ''),
      metadata: { requestedSearch: true },
    });
  scopeLap('scopeSelfKnowledgeMs');
  // Revalidate managed evidence, including cached reads and draft follow-ups.
  retrieval.evidence = await documentKnowledge.currentEvidence(memoryCtx, retrieval.evidence);
  scopeLap('scopeRevalidateMs');
  // Conversation scope (TWL CTX-01): other conversations and cases only when asked for or named.
  const scoped = require('./workbench-context-scope').scopeEvidence(retrieval.evidence, {
    conversationId: envelope.conversationId,
    caseId: caseId || conversation?.cetCaseId,
    message: envelope.userRequest,
    situation,
  });
  // Cross-case criterion: linked material stays, a transferable lesson replaces case data, a
  // possibly comparable case is suggested instead of disclosed, the rest stays out.
  // Team-memory notices (relations to others' statements, plausibility of this statement against
  // them) hold other chats' content too: they pass the same judgement and stay only when linked.
  const notices = [
    ...(memoryContext.notices || []).map((text) => ({ text, from: 'relation' })),
    ...memory.paragraphs.map((text) => ({ text, from: 'assessment' })),
  ];
  const noticeItems = notices.map((notice, index) => ({
    source: 'Hinweis aus festgehaltenen Aussagen',
    value: notice.text,
    metadata: { scopeOrigin: 'aus anderem Gespräch', notice: index },
  }));
  const gated = await foreignContextGate.gateForeignEvidence([...scoped.evidence, ...noticeItems], {
    withheld: scoped.withheldItems,
    message: envelope.userRequest,
    suggestionPending: Boolean(pending?.comparableSuggested),
    currentCase: { concern: situation.concern, situation: situation.situation },
    tenantId: p.tenantId,
    logger: service.logger,
  });
  scopeLap('scopeGateMs');
  const keptNotices = new Set(
    gated.evidence
      .filter((hit) => Number.isInteger(hit.metadata?.notice))
      .map((hit) => hit.metadata.notice)
  );
  if (notices.length && coreMode) {
    // Conversation core: notices that passed the gate are evidence of the answer, which decides
    // whether they matter; they are not put in front of it.
    memoryContext.text = memoryContext.ambiguous || '';
    memory.paragraphs = [];
  } else if (notices.length) {
    const kept = (from) =>
      notices.filter((notice, index) => notice.from === from && keptNotices.has(index));
    memoryContext.text =
      memoryContext.ambiguous ||
      kept('relation')
        .map((notice) => notice.text)
        .join('\n\n');
    memory.paragraphs = kept('assessment').map((notice) => notice.text);
  }
  if (!coreMode)
    retrieval.evidence = gated.evidence.filter((hit) => !Number.isInteger(hit.metadata?.notice));
  else retrieval.evidence = gated.evidence;
  // Suggest a comparable case only on work on the matter, once per conversation; statements,
  // recalls and summaries do not get it.
  const suggestComparable =
    gated.suggest &&
    !gated.decisions.includes('linked') &&
    situation.conversationShape === 'task' &&
    !pending?.comparableSuggestionShown;
  if (scoped.withheld || gated.decisions.length)
    service.logger.info('Workbench conversation scope', {
      withheld: scoped.withheld,
      decisions: gated.decisions,
    });
  retrieval.dataScope = {
    dataRequested: dataReadAllowed,
    tenantId: p.tenantId,
    conversationId: envelope.conversationId,
    caseId,
    message: envelope.userRequest,
    datasetIds: datasetCandidates.map((record) => record.id),
  };
  retrieval.evidence = require('./workbench-data-scope').scopedDataEvidence(
    retrieval.evidence,
    retrieval.dataScope
  );
  if (!dataReadAllowed) retrieval.toolTrace = [];
  if (
    situation.conversationContext?.durable &&
    situation.conversationContext.basis &&
    envelope.userRequest.includes(situation.conversationContext.basis)
  ) {
    await service.store.saveUserContext({
      ...p,
      conversationContext: situation.conversationContext,
    });
  }
  const actorUpdated =
    previous &&
    situation.actorContext &&
    JSON.stringify([previous.actorContext?.role, previous.actorContext?.organization]) !==
      JSON.stringify([situation.actorContext.role, situation.actorContext.organization]);
  const workbenchCaseState = require('./workbench-case-state');
  const knowledgeLoop = require('./workbench-knowledge-loop');
  const microAgents = require('./micro-agents/orchestrator');
  let microJob = null;
  if (
    microAgents.microAgentsEnabled(p.tenantId) &&
    !draftRequest &&
    !understandingFailed &&
    situation.turnKind !== 'smalltalk'
  ) {
    // Micro-agent tier: domain packs expand what the person and the attachments mention, next to
    // the case-state update; attachments count, since identifiers and messages arrive there.
    microJob = microAgents
      .runMicroAgents({
        broker: service.broker,
        call: (action, params, options = {}) => ctx.call(action, params, { ...options, meta }),
        message: envelope.userRequest,
        // An analysis assignment gets the packs' analysis rules (Iserlohn run on 202cffc2); a work
        // turn the understanding classifies as analysis counts too (practice replay 2026-12-14: four
        // numbered asks, outputKind analysis, analysisRequest not set, no rules reached the case).
        analysis: Boolean(
          situation.analysisRequest?.asked ||
          (situation.turnKind === 'work' && situation.outputKind === 'analysis')
        ),
        understoodConcern: [situation.concern, ...(situation.retrievalTerms || [])]
          .filter(Boolean)
          .join(' '),
        documents: [...(envelope.documents || []), ...(envelope.attachedTables || [])].map(
          (doc) => ({ name: doc?.name, text: String(doc?.text || '') })
        ),
        caseView: pending?.caseState ? workbenchCaseState.caseStateView(pending.caseState) : null,
        tenantScope: require('./workbench-context-scope').tenantScope(situation),
        tenantId: p.tenantId,
        logger: service.logger,
        llmOptions: require('./workbench-understanding').llmOptions(p.tenantId),
      })
      .catch((error) => {
        service.logger.warn(`Micro-agents failed: ${error.message}`);
        return null;
      });
  }
  let loopJob = null;
  if (
    knowledgeLoop.knowledgeLoopEnabled(p.tenantId) &&
    !incomingDocuments &&
    !draftRequest &&
    !understandingFailed &&
    situation.turnKind !== 'smalltalk' &&
    situation.conversationShape !== 'filing'
  ) {
    // Targeted lookups before the answer (AP3, AP10), through the regular evidence collection.
    loopJob = knowledgeLoop.runKnowledgeLoop({
      message: envelope.userRequest,
      situation,
      // The previous case state is enough to plan lookups; the answer gets the updated one.
      caseView: pending?.caseState ? workbenchCaseState.caseStateView(pending.caseState) : null,
      evidence: retrieval.evidence,
      tenantId: p.tenantId,
      logger: service.logger,
      lookup: async (source, query) => {
        const found = await ctx.call(
          'personal-agent.collectWorkbenchEvidence',
          { situation: { ...situation, concern: query, situation: '', retrievalTerms: [query] } },
          {
            meta: {
              ...meta,
              workbenchEvidenceAccess: access,
              workbenchToolsManaged: true,
              workbenchEvidenceSources: [source],
              workbenchEvidenceCaseId: caseId,
            },
            timeout: 12000,
          }
        );
        const status = (found?.trace || []).find((entry) => entry.source === source);
        return { hits: found?.evidence || [], called: status ? status.called !== false : true };
      },
    });
  }
  const caseStateStarted = performance.now();
  scopeLap('scopeRestMs');
  phaseTimes.scopeMs = Math.round(caseStateStarted - retrieveEnded);
  const orgRouting = require('./org-routing');
  // A lapsed pending turn keeps its case state in the case (durable per case).
  const durableCaseId = caseId || conversation?.cetCaseId;
  const storedCaseState = await readStoredCaseState(durableCaseId);
  // Corrections made through the case API while the turn was pending are kept (FR-UI-004).
  const previousCaseState = pending?.caseState
    ? require('./case-state').withStoredCorrections(pending.caseState, storedCaseState)
    : storedCaseState;
  let caseState = await workbenchCaseState.updateTurnCaseState({
    previous: previousCaseState,
    envelope,
    retrieval,
    lastAnswer: pending?.caseAnswer || '',
    tenantId: p.tenantId,
    actorId: p.actorId,
    logger: service.logger,
    processFamilies: await orgRouting.processFamilies(ctx, meta),
    learnedRules: await require('./correction-learning').approvedRules(service, p.tenantId),
  });
  // A source that failed in this turn stays an open gap of the case until it answers again; the
  // case is held at review meanwhile (RFP IR-005). Derived from the turn's own source results.
  const sourceGaps = require('./case-source-gaps');
  const turnReference = require('./turn-source-faults').correlationReference(ctx.requestID);
  caseState = sourceGaps.trackSourceGaps(caseState, retrieval.trace, { reference: turnReference });
  // The tenant's organisation model names the responsible function (RFP FR-ROU-005).
  caseState = await orgRouting.applyOrgRoute(ctx, meta, caseState, service.logger);
  // An open responsibility goes to human triage once per case (RFP FR-ROU-003/004, AI-004); an
  // analysis in an ordered structure asks for no routing and gets no unrequested hand-over
  // (Iserlohn practice run 2026-12-12).
  // A knowledge question hands nothing over: triage and decision requests wait for case work.
  const knowledgeQuestion = require('./case-state').knowledgeTurn(situation);
  const triage =
    situation.requestedOutput?.requested || knowledgeQuestion
      ? { caseState, note: '' }
      : await require('./routing-triage').requestTriage(ctx, meta, {
          caseId: caseId || conversation?.cetCaseId,
          caseState,
          logger: service.logger,
        });
  caseState = triage.caseState;
  // A decision the organisation model assigns goes to its deciding function once (FR-ROU-005).
  const decision = knowledgeQuestion
    ? { caseState, note: '' }
    : await require('./routing-triage').requestDecision(ctx, meta, {
        caseId: caseId || conversation?.cetCaseId,
        caseState,
        logger: service.logger,
      });
  caseState = decision.caseState;
  // An open input clarification that is overdue or has nobody responsible goes to a person once
  // per issue (RFP FR-INT-005); checked on each turn of the case.
  const inputHandover = await require('./input-clarification').escalateInputs(ctx, meta, {
    caseId: caseId || conversation?.cetCaseId,
    caseState,
    logger: service.logger,
  });
  caseState = inputHandover.caseState;
  // An approved companion flow the request needs starts without asking (its outcome reaches the
  // chat later); decided next to the answer, its note joins the answer.
  const companionCaseId = caseId || conversation?.cetCaseId;
  const companionJob = require('./workbench-companion-turn').requestCompanionRun(ctx, {
    p,
    caseId: companionCaseId,
    situation,
    caseState,
    envelope,
    decided: caseFreeRun,
    documents: () =>
      require('./workbench-companion-turn').caseDocumentNames(service.store, p, companionCaseId),
    logger: service.logger,
  });
  // The tenant's applications as its companion knows them: where a missing fact is found.
  const systemMapJob = require('./workbench-system-map').systemMap(ctx, p.tenantId, {
    logger: service.logger,
  });
  phaseTimes.caseStateMs = Math.max(1, Math.round(performance.now() - caseStateStarted));
  const turnSkills = await skillJob;
  if (caseState) caseState = { ...caseState, activeSkills: turnSkills.active };
  // A gap that persists through the retry limit is reported to the responsible role once.
  caseState = sourceGaps.trackSourceGaps(caseState, [turnSkills.trace], {
    reference: turnReference,
  });
  const gapReport = await sourceGaps.reportPersistentGaps(
    (action, params) => ctx.call(action, params, { meta }),
    { caseId: caseId || conversation?.cetCaseId, caseState, logger: service.logger }
  );
  caseState = gapReport.caseState;
  // The case keeps its external recipient and the parties a reply must not name; the disclosure
  // review of the answer reads them in every later turn of the case (gate G1 T6, G3 T4).
  // The organisations the turn's documents name are read from their structure too: the review of a
  // later reply restricts them even when the understanding missed one (gate G3 T4).
  const documentNames = await readCaseDocumentNames(service, p, envelope, caseState, situation);
  caseState = require('./case-state').keepDisclosure(caseState, situation, {
    addresses: envelope.messageAddresses,
    names: documentNames.names,
    ownNames: documentNames.ownNames,
    periods: documentNames.periods,
  });
  // Counts only, no names: how many organisations the documents named, how many are own and how
  // many a reply to the recipient would restrict.
  if (documentNames.names.length || documentNames.ownNames.length) {
    const restricted = require('./case-state').withCaseDisclosure(
      {},
      caseState,
      documentNames.configured
    )?.caseDisclosure?.restricted;
    service.logger.info('Case document parties', {
      read: documentNames.names.length,
      own: documentNames.ownNames.length,
      restricted: restricted ? restricted.length : null,
      periods: documentNames.periods.length,
    });
  }
  // The skills' sections are citable evidence of the answer (replacing those of an earlier turn).
  retrieval.evidence = [
    ...turnSkills.evidence,
    ...(retrieval.evidence || []).filter((hit) => hit.retrievalSource !== 'skills'),
  ];
  workbenchSkills.announceActivations(service.broker, {
    newlyActivated: turnSkills.newlyActivated,
    tenantId: p.tenantId,
    conversationId: envelope.conversationId || null,
  });
  const answerStarted = performance.now();
  // In the turn that opens a case the notes about the case (review day, value of clarification,
  // triage, skills followed, a comparable case, the case reference) follow the answer as one
  // compact block, so the answer is the situation and the next step (V1 M2b). An output the
  // person ordered keeps its own layout.
  const caseNotes = operation === 'classify' && !situation.requestedOutput?.requested ? [] : null;
  // In a later turn of the case the review day and the value of clarification follow the answer
  // as compact notes too, not as headed sections inside it (gate G1 T2: "### Wert der Klärung"
  // under a two-sentence answer).
  const laterNotes = !caseNotes && !situation.requestedOutput?.requested ? [] : null;
  let loopAdmission = null;
  if (loopJob !== null) {
    // Planned lookups ran next to the case-state update (latency, AP7); their hits pass the same
    // final scope, cross-case and data boundary before they join the answer evidence (#1137).
    const loopWaitStarted = performance.now();
    const loopResult = await loopJob;
    phaseTimes.loopWaitMs = Math.round(performance.now() - loopWaitStarted);
    const admitted = await knowledgeLoop.admitLoopEvidence(loopResult, {
      scope: {
        conversationId: envelope.conversationId,
        caseId: caseId || conversation?.cetCaseId,
        message: envelope.userRequest,
        situation,
      },
      gate: {
        message: envelope.userRequest,
        suggestionPending: Boolean(pending?.comparableSuggested),
        currentCase: { concern: situation.concern, situation: situation.situation },
        tenantId: p.tenantId,
        logger: service.logger,
      },
      dataScope: retrieval.dataScope,
    });
    retrieval.evidence = [...(retrieval.evidence || []), ...admitted.evidence];
    retrieval.knowledgeLoop = admitted.summary;
    loopAdmission = admitted;
  }
  // An analysis answers from what the sources say; searches without a hit stay in the trace and
  // never become answer evidence there (Iserlohn run on 20a3f0e3: the answer reported that a
  // targeted search had found nothing).
  if (situation.analysisRequest?.asked)
    retrieval.evidence = (retrieval.evidence || []).filter((hit) => !hit.metadata?.negative);
  if (microJob !== null) {
    // Findings pass the same final scope, cross-case and data boundary as loop hits.
    const microWaitStarted = performance.now();
    const run = await microJob;
    phaseTimes.microWaitMs = Math.round(performance.now() - microWaitStarted);
    if (run?.evidence?.length) {
      const admitted = await knowledgeLoop.admitLoopEvidence(
        { evidence: run.evidence, trace: [] },
        {
          scope: {
            conversationId: envelope.conversationId,
            caseId: caseId || conversation?.cetCaseId,
            message: envelope.userRequest,
            situation,
          },
          gate: {
            message: envelope.userRequest,
            suggestionPending: Boolean(pending?.comparableSuggested),
            currentCase: { concern: situation.concern, situation: situation.situation },
            tenantId: p.tenantId,
            logger: service.logger,
          },
          dataScope: retrieval.dataScope,
        }
      );
      retrieval.evidence = [
        ...(retrieval.evidence || []),
        ...admitted.evidence.map((hit) => ({
          ...hit,
          metadata: { ...hit.metadata, answerOnly: 'micro-agent' },
        })),
      ];
    }
  }
  // Which material the answer receives, by source and origin (no content): makes leaks and thin
  // evidence visible per turn.
  {
    const counts = {};
    for (const hit of retrieval.evidence || []) {
      let origin = 'plain';
      if (hit.metadata?.ownConversation) origin = 'own';
      if (hit.metadata?.scopeOrigin) origin = 'foreign';
      const key = `${hit.metadata?.answerOnly || hit.retrievalSource || hit.source || 'unknown'}:${origin}`;
      counts[key] = (counts[key] || 0) + 1;
    }
    service.logger?.info?.('Workbench answer evidence', {
      counts,
      ...(retrieval.knowledgeLoop ? { knowledgeLoop: retrieval.knowledgeLoop } : {}),
    });
  }
  let reply;
  let documentResult;
  // Mitdenken 2.1: works out parts this turn left pending, after the turn (scheduleCompletion).
  let completeLater = null;
  try {
    documentResult = await documentFlow.documentReply(service, ctx, {
      p,
      envelope,
      caseId: caseId || conversation?.cetCaseId,
      situation,
      // Upload turns answer from their documents plus the person's stored statements only.
      retrieval: incomingDocuments
        ? memoryContext.evidence.length
          ? { evidence: memoryContext.evidence }
          : null
        : retrieval,
      asked: pending?.askedQuestions || [],
      meta,
      access,
      selectedCapabilities: result.selectedCapabilities,
      statementTurn: Boolean(memoryStatement),
    });
    let storageNote = '';
    if (documentResult?.caseDocuments) {
      // Conversation core: the case documents are evidence of the regular answer.
      retrieval.evidence = [...documentResult.caseDocuments, ...(retrieval.evidence || [])];
      storageNote = documentResult.storageNote;
      documentResult = null;
    }
    // The person bound the answer to the case's attached files: nothing else is its source.
    const restricted = require('./workbench-communication').attachedOnly(situation);
    if (restricted)
      retrieval.evidence = require('./workbench-communication').restrictedEvidence(
        retrieval.evidence
      );
    // The tenant's own organisation is never restricted in a reply (an unreadable entry
    // exempts no one but the recipient, the safe direction).
    const ownOrganisation = caseState?.disclosure?.recipient
      ? await Promise.resolve(service.store.getOwnOrganisation?.(p.tenantId)).catch(() => null)
      : null;
    const answerSituation = require('./case-state').withCaseDisclosure(
      situation,
      caseState,
      ownOrganisation
    );
    // The fixed short form when this turn shows a screen (companion or pasted image).
    const shownScreen =
      !documentResult &&
      require('./workbench-screen-answer').screenShown({
        systemMap: restricted ? null : await systemMapJob,
        documents: envelope.documents,
      });
    reply = documentResult
      ? documentResult.conversationReply || documentFlow.documentAnswer(documentResult)
      : await understanding.answer({
          situation: answerSituation,
          retrieval,
          tenantId: p.tenantId,
          displayName: require('./workbench-chat-presentation').mappedDisplayName(
            mapping,
            ctx.meta
          ),
          asked: pending?.askedQuestions || [],
          previousDraft: actorUpdated ? '' : pending?.draft || '',
          suppressDraft: Boolean(actorUpdated),
          message: envelope.userRequest,
          followup: Boolean(previous),
          // "Continue" yields worked-out content; only a question about the next step stays short.
          nextStepOnly: Boolean(
            previous && nextStepRequest && situation.followupKind === 'next_step'
          ),
          skipModel: false,
          lastAnswer: pending?.lastAnswer || '',
          conversation: documentFlow.cleanDocumentHistory(ctx.params.messages || []),
          // Mitdenken 1.4: a turn that goes on right after an outlined delivery gets its record.
          caseView: caseState
            ? {
                ...workbenchCaseState.caseStateView(caseState),
                ...require('./workbench-partial-delivery').deliveryView(
                  situation,
                  pending?.caseState
                ),
              }
            : null,
          skills: restricted ? [] : turnSkills.skills,
          systemMap: restricted ? null : await startedSystemMap(systemMapJob, companionJob),
          // The fixed short form when this turn shows a screen (companion or pasted image).
          screenShown: shownScreen,
          logger: service.logger,
        });
    // Hard length budget for the model's answer (P4); system additions below are not counted. The
    // answer to a shown screen is checked against the screen form instead (PR-A post-check).
    if (!documentResult) {
      const budgetStarted = performance.now();
      const budget = require('./workbench-answer-budget');
      reply =
        shownScreen && !budget.exempt({ situation, reply })
          ? await require('./workbench-screen-check').checkScreenAnswer(reply, {
              tenantId: p.tenantId,
              logger: service.logger,
              sources: (envelope.documents || []).map((doc) => String(doc?.text || '')),
            })
          : await budget.budgetAnswer(reply, {
              situation,
              message: envelope.userRequest,
              tenantId: p.tenantId,
              logger: service.logger,
            });
      phaseTimes.budgetMs = Math.round(performance.now() - budgetStarted);
    }
    if (!documentResult)
      completeLater = completionPath(service, p, envelope, ctx, {
        situation: answerSituation,
        retrieval,
        mapping,
        restricted,
        skills: turnSkills.skills,
        lastAnswer: () => reply?.responseText || '',
        caseState: () => caseState,
      });
    // The answer to a shown screen gets no appended notes (PR-A): the form is the whole answer.
    if (storageNote && !shownScreen)
      reply = { ...reply, responseText: `${reply.responseText}\n\n${storageNote}` };
    // The addendum is checked together with the answer it precedes.
    const beforeAddendum = caseState;
    ({ reply, caseState } = workbenchCaseState.withAddendum(reply, caseState));
    // Withdrawal runs in the background; failures are caught inside.
    void require('./chat-delivery').withdrawHeldDeliveries(
      service,
      p,
      envelope,
      beforeAddendum,
      caseState
    );
    // Micro-agent tier (Phase 4): every checkable detail of the answer is looked up in the turn's
    // sources; sentences with a detail found nowhere go to the case review as unsourced.
    let unsourced = [];
    if (microJob !== null && reply?.responseText) {
      unsourced = require('./micro-agents/provenance').checkProvenance(reply.responseText, {
        message: envelope.userRequest,
        conversation: documentFlow.cleanDocumentHistory(ctx.params.messages || []),
        evidence: [...(retrieval.evidence || []), ...(envelope.tableEvidence || [])],
        caseView: caseState ? workbenchCaseState.caseStateView(caseState) : null,
      }).unsourced;
      require('./processing-record').recordStep({
        step: 'Herkunftsprüfung von Einzelangaben',
        method: 'regelbasiert',
        component: 'src/micro-agents/provenance.js',
      });
      if (unsourced.length)
        service.logger.info('Micro-agent provenance check', { unsourced: unsourced.length });
    }
    const reviewStarted = performance.now();
    // The answer to a shown screen is checked again when the case review revised it (gate G2 T3:
    // the review restored an open task that read the shown direction backwards).
    let screenRecheck = null;
    const recheck =
      shownScreen && !documentResult && reply?.metadata?.screenForm
        ? async (text) => {
            const checked = await require('./workbench-screen-check').checkScreenAnswer(
              { ...reply, responseText: text },
              {
                tenantId: p.tenantId,
                logger: service.logger,
                sources: (envelope.documents || []).map((doc) => String(doc?.text || '')),
              }
            );
            screenRecheck = checked.metadata?.screenForm || null;
            return checked.responseText;
          }
        : null;
    reply = await workbenchCaseState.reviewTurnReply(reply, caseState, {
      recheck,
      // The turn's disclosure terms: a revision never names what the review kept out.
      situation: answerSituation,
      deferred: caseNotes || laterNotes,
      tenantId: p.tenantId,
      logger: service.logger,
      unsourced,
      evidence: retrieval.evidence,
      // A letter to someone outside the conversation is part of this turn's output.
      outbound: Boolean(situation.requestedOutput?.parts?.some((part) => part.letter === true)),
      message: envelope.userRequest,
      // The earlier messages of the conversation: what the person supplied there is backed.
      conversation: documentFlow.cleanDocumentHistory(ctx.params.messages || []),
      // The sub-questions of an analysis assignment, so the review checks each is worked out.
      // Every explicitly listed sub-question is checked for an answer, with or without the
      // analysis frame (BM-001 on ddd43370: a method layout answered none of six questions).
      // Several parts the person ordered are the outline instead: each ordered part is checked,
      // and the instructions of the message are worked out inside them (Zweitprüfer replay
      // 19.12.: six correction points became sections inside the ordered part "RPA-Prüfgate").
      questions: require('./answer-frame').outlineQuestions(
        situation.requestedOutput,
        analysisQuestions
      ),
      // The listed work orders when the ordered parts are the outline: each is checked for being
      // worked out inside a part (T5 chat9: order 7 of 9 had no part and went missing).
      assignments: require('./answer-frame').outlineAssignments(
        situation.requestedOutput,
        analysisQuestions
      ),
      // Asked for the case envelope, the system appends it from the case state (FR-INT-003).
      envelopeShown: Boolean(situation.envelopeQuestion?.asked || envelope.envelopeCorrected),
      // A structure the person ordered gets no appended method blocks.
      ordered: Boolean(situation.requestedOutput?.requested),
      // A knowledge question gets no case blocks (review day, route note, artefact).
      // A knowledge question and the answer to a shown screen get no case blocks (review day, route
      // note, artefact); lifecycle notices stay.
      knowledge: require('./case-state').knowledgeTurn(situation) || Boolean(shownScreen),
    });
    phaseTimes.reviewMs = Math.round(performance.now() - reviewStarted);
    if (screenRecheck?.deviations?.length && reply?.metadata?.screenForm) {
      const first = reply.metadata.screenForm;
      reply = {
        ...reply,
        metadata: {
          ...reply.metadata,
          screenForm: {
            deviations: [
              ...first.deviations,
              ...screenRecheck.deviations.map((code) => `after_review:${code}`),
            ],
            action: screenRecheck.action,
            remaining: screenRecheck.remaining,
          },
        },
      };
    }
    // Mitdenken 1.4: the delivery record of an outlined artifact, before notes are appended.
    require('./workbench-partial-delivery').recordDelivery(
      caseState,
      situation.requestedOutput,
      reply?.responseText
    );
    // The responsibility this answer was given with is named once, not in every answer.
    require('./case-state').recordRouteNamed(caseState, reply?.responseText);
    // Files the turn could not or only partly read: named with what is needed (FR-INT-005).
    // Knowledge that is no valid evidence (draft, expired) is named (RFP FR-EVI-007).
    const knowledgeNote = require('./knowledge-suitability').knowledgeNote(
      retrieval?.knowledgeWarnings
    );
    if (knowledgeNote && reply?.responseText)
      reply = { ...reply, responseText: `${reply.responseText}\n\n${knowledgeNote}` };
    if (triage.note && caseNotes) caseNotes.push(triage.note);
    else if (triage.note && reply?.responseText)
      reply = { ...reply, responseText: `${reply.responseText}\n\n${triage.note}` };
    if (decision.note && reply?.responseText)
      reply = { ...reply, responseText: `${reply.responseText}\n\n${decision.note}` };
    const companionNote = (await companionJob).note;
    if (companionNote && reply?.responseText)
      reply = { ...reply, responseText: `${reply.responseText}\n\n${companionNote}` };
    // The hand-over of an open input clarification follows the files of this turn.
    const inputNote = [
      require('./input-clarification').inputNote(envelope.inputIssues),
      inputHandover.note,
    ]
      .filter(Boolean)
      .join('\n');
    if (inputNote && reply?.responseText)
      reply = { ...reply, responseText: `${reply.responseText}\n\n${inputNote}` };
    // Mitdenken 1.2: ordered parts a partial delivery still lacks after the review are named and
    // kept in the case state, never silently dropped.
    const partialDelivery = require('./workbench-partial-delivery');
    const stillMissing = partialDelivery.stillMissing(
      reply?.metadata?.partial?.missing,
      reply?.responseText
    );
    if (stillMissing.length && reply?.responseText) {
      const cause = reply.metadata.partial.cause;
      reply = {
        ...reply,
        responseText: `${reply.responseText}\n\n${partialDelivery.partialNote(stillMissing, cause)}`,
      };
      if (caseState)
        caseState.pendingParts = partialDelivery.pendingParts(stillMissing, {
          basis: situation.requestedOutput?.basis || envelope.userRequest,
          cause,
          turn: caseState.turn,
        });
    } else if (caseState?.pendingParts && situation.requestedOutput?.requested) {
      // A complete ordered delivery, the continued parts included, leaves nothing pending.
      caseState.pendingParts = null;
    }
    // The readiness follows the answer when the person asks for it or asks for an action with
    // effect outside (FR-GAT-005): the safe next step and the blocked actions, never silently.
    if (
      caseState &&
      reply?.responseText &&
      (situation.readinessQuestion?.asked || situation.requestedAction?.externalEffect)
    ) {
      const caseModule = require('./case-state');
      const readiness = caseModule.readinessOf(caseState);
      const note = caseModule.readinessNote(readiness);
      if (note) reply = { ...reply, responseText: `${reply.responseText}\n\n${note}` };
      // An action with outside effect before the case is ready for it is blocked and recorded as
      // a gate violation in the chained governance log (RFP FR-EVI-005).
      if (situation.requestedAction?.externalEffect && readiness.level !== 'implementation')
        require('./security-events').recordGovernanceEvent({
          kind: 'gate_blocked',
          tenantId: p.tenantId,
          actorId: p.actorId,
          caseId: caseId || conversation?.cetCaseId || null,
          reason: `outside_effect_at_${readiness.level}`,
          broker: service.broker,
        });
    }
    // The evidence situation is given by the answer's four parts (answer rule, FR-EVI-002). The
    // case-state block is not appended: the case state does not reliably tell a reported estimate
    // from a reported fact, and the block contradicted the answer in UAT reruns (EVI-002 on
    // 94fd1d16); evidenceOverview stays available for views and the API.
    // Every skill the answer followed is named with origin and version (contract section 4).
    // Under a restriction to the attached files no skill was followed, so none is named.
    // Skills are named in the attribution only, not in the answer text (user decision 19.12.).
    if (turnSkills.skills?.length && reply?.responseText)
      reply = {
        ...reply,
        responseText: workbenchSkills.withoutSkillNames(reply.responseText, turnSkills.skills),
      };
    const skillNote = require('./workbench-communication').attachedOnly(situation)
      ? ''
      : workbenchSkills.attributionNote(turnSkills.skills);
    if (skillNote && caseNotes) caseNotes.push(skillNote);
    else if (skillNote && reply?.responseText)
      reply = { ...reply, responseText: `${reply.responseText}\n\n${skillNote}` };
    if (suggestComparable && !reply.responseText.includes(foreignContextGate.SUGGESTION)) {
      if (caseNotes) caseNotes.push(foreignContextGate.SUGGESTION);
      else
        reply = {
          ...reply,
          responseText: `${reply.responseText}\n\n${foreignContextGate.SUGGESTION}`,
        };
    }
  } finally {
    phaseTimes.answerMs = Math.max(1, Math.round(performance.now() - answerStarted));
  }
  const presentStarted = performance.now();
  if (reply.draft && !situation.requestedOutput?.requested) {
    // Document drafts bypass understanding.answer; complete them before durable storage.
    const presentation = require('./workbench-chat-presentation');
    const draft = presentation.completeDraft(
      reply.draft,
      presentation.mappedDisplayName(mapping, ctx.meta)
    );
    if (reply.responseText?.includes(reply.draft))
      reply.responseText = reply.responseText.replace(reply.draft, () => draft);
    reply.draft = draft;
  }
  const { sourceMetadata } = require('./workbench-retrieval');
  const sources = sourceMetadata(
    [...retrieval.trace, ...(turnSkills.trace.status === 'skipped' ? [] : [turnSkills.trace])].map(
      (entry) =>
        entry.source === 'capability-read' && entry.name ? { ...entry, source: entry.name } : entry
    )
  );
  service.logger.info('Workbench turn phases and sources', { phaseTimes, sources });
  let draftId;
  if (reply.draft && caseId)
    draftId = await conversationAssistance.saveDraft(
      service.conversationsDb,
      p,
      caseId,
      reply.draft
    );
  // Keep the visible conversation reference on knowledge turns without advancing its case.
  const presentationCaseId =
    caseId || (!situation.caseSearch?.requested && conversation?.cetCaseId);
  let displayRef;
  if (presentationCaseId) {
    const visible = await service.loadVisibleCase(ctx, p, presentationCaseId);
    displayRef = await service.store.caseDisplayRef({
      tenantId: p.tenantId,
      caseId: presentationCaseId,
    });
    if (!caseId) {
      result.cetCaseId = visible.cetCaseId;
      result.caseStateVersion = visible.caseStateVersion;
    }
  }
  let firstAutoCase = false;
  if (displayRef && operation === 'classify') {
    firstAutoCase = await service.store.claimAutoCaseHint(p);
  }
  const choices = require('./workbench-chat-presentation').needsFunctionChoices(
    envelope.userRequest,
    reply
  )
    ? choiceCandidates(result, service.settings.systemActivityModel).slice(0, 3)
    : [];
  memory.deferred = !memory.settled;
  memory.renderedConfirmation = Boolean(memory.confirmation);
  const suggested = packageTriggers?.length
    ? packageSuggestion.selectSuggestion(
        situation.triggerMatches,
        packageTriggers,
        pending?.packageSuggestionsMade || []
      )
    : null;
  result.responseText = readableCaseText(
    [
      caseNotice,
      memoryContext.text,
      ...(coreMode ? [] : memory.paragraphs.filter((text) => !memoryContext.text.includes(text))),
      reply.responseText,
      continuation.existingCaseNote(assignment?.existing),
      memory.ambiguous,
      memory.confirmation,
      ...(envelope.datasetIds?.length &&
      retrieval.evidence.some((hit) => hit.source === 'dataset.query')
        ? []
        : envelope.datasetConfirmations || []),
      mergeProposal?.text,
      require('./workbench-communication').proposalText(
        situation.linkedCaseProposal,
        situation.conversationPreferences
      ),
      suggested
        ? packageSuggestion.suggestionText(suggested, situation.conversationPreferences?.register)
        : '',
      choices.length
        ? `Optional passende Funktion (Nummer oder Name):\n${choices.map((choice, index) => `${index + 1}. ${choice.label}`).join('\n')}`
        : '',
      caseNotice || caseNotes
        ? ''
        : require('./workbench-chat-presentation').caseReferenceLine({
            displayRef,
            ordered: Boolean(situation.requestedOutput?.requested),
            opened: operation === 'classify',
            hint: firstAutoCase,
            register: situation.conversationPreferences?.register,
            omitted: situation.conversationPreferences?.caseReference === 'omit',
          }),
    ]
      .concat(assignment?.question || '')
      // Notes about a case (review day, value of clarification) need a case: a turn without one
      // shows none (gate G1 T1: a review day proposed under a greeting that opened no case).
      .concat(
        caseNotes && presentationCaseId
          ? require('./workbench-chat-presentation').caseNotesBlock([
              ...caseNotes,
              caseNotice
                ? ''
                : require('./workbench-chat-presentation').caseReferenceLine({
                    displayRef,
                    opened: true,
                    hint: firstAutoCase,
                    register: situation.conversationPreferences?.register,
                    omitted: situation.conversationPreferences?.caseReference === 'omit',
                  }),
            ])
          : ''
      )
      .concat(
        laterNotes && presentationCaseId
          ? require('./workbench-chat-presentation').caseNotesBlock(laterNotes)
          : ''
      )
      .filter(Boolean)
      .join('\n\n')
  );
  // The single-question limit governs CET's own follow-up questions; questions that a grounded
  // document answer lists (e.g. for an interview) are its content.
  const guarded =
    situation.requestedOutput?.requested ||
    situation.caseSearch?.requested ||
    situation.conversationPreferences?.questions === 'requested' ||
    reply.answerStatus === 'document_answer'
      ? { responseText: result.responseText, questions: reply.questions }
      : require('./workbench-conversation-shape').singleQuestion(
          result.responseText,
          reply.questions,
          assignment?.question || memory.ambiguous || ''
        );
  result.responseText = require('./workbench-chat-presentation').withoutRepeatedParagraphs(
    guarded.responseText
  );
  reply.questions = guarded.questions;
  // The cold-start question (#997) belongs to orientation, not to running case work, where it read
  // as an unrelated aside ("Was gilt bei euch für Sparte?").
  phaseTimes.presentMs = Math.round(performance.now() - presentStarted);
  const elicitStarted = performance.now();
  const knowledgeAsk = caseState?.nextActions?.length
    ? null
    : await require('./knowledge-elicitation').inlineAsk(ctx, {
        situation,
        envelope,
        pending,
        reply,
        result,
        retrieval,
        incomingDocuments,
        meta,
      });
  if (knowledgeAsk) {
    result.responseText = `${result.responseText}\n\n${knowledgeAsk.text}`;
    reply.questions = [...reply.questions, knowledgeAsk.question];
  }
  phaseTimes.elicitMs = Math.round(performance.now() - elicitStarted);
  // A source that failed in this turn is named with a reference (RFP NFR-003); while a gap of the
  // case is open the answer names the safe state, and a report to the responsible role once
  // (RFP IR-005).
  const sourceFault = require('./turn-source-faults').sourceFaultNote(sources, {
    requestId: turnReference,
  });
  if (sourceFault) {
    result.responseText = `${result.responseText}\n\n${sourceFault.text}`;
    service.logger.warn('Workbench turn source fault', {
      correlationId: sourceFault.correlationId,
      faults: sourceFault.faults,
      tenantId: p.tenantId,
    });
  }
  const gapNotes = [sourceGaps.safeStateNote(caseState), gapReport.note].filter(Boolean);
  if (gapNotes.length) result.responseText = [result.responseText, ...gapNotes].join('\n\n');
  result.requiredClarifications = reply.questions.map((item) => item.question);
  result.noCallGuards = [
    ...new Set([
      ...(result.noCallGuards || []),
      ...(workbenchContext.noCallGuards || []),
      ...(retrieval.noCallBoundaries || []),
    ]),
  ];
  const routerStarted = performance.now();
  if (caseId) {
    let annotation;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        annotation = await ctx.call(
          'domain-router.recordWorkbenchTurn',
          {
            cetCaseId: caseId,
            caseStateVersion: result.caseStateVersion,
            responseText: require('./workbench-answer-outcome')
              .safeConclusion(reply.responseText, reply)
              .slice(0, 16000),
            requiredClarifications: result.requiredClarifications,
            noCallGuards: result.noCallGuards,
          },
          { meta }
        );
        break;
      } catch (error) {
        if (error.code !== 409 && error.status !== 409) throw error;
        const latest = await service.loadVisibleCase(ctx, p, caseId);
        // The router still rejects discarded cases; never bypass its state guard.
        if (latest.disposition === 'discarded' || attempt === 3) throw error;
        result.caseStateVersion = latest.caseStateVersion;
      }
    }
    result.caseStateVersion = annotation.caseStateVersion;
    await service.store.linkConversation({
      tenantId: p.tenantId,
      client: envelope.channel,
      conversationId: envelope.conversationId,
      cetCaseId: caseId,
      caseStateVersion: result.caseStateVersion,
    });
  }
  phaseTimes.routerMs = Math.round(performance.now() - routerStarted);
  // RFP AI-001: the steps of this turn are part of the stored case state.
  if (caseState) require('./processing-record').keepProcessing(caseState, caseState.turn);
  // Mitdenken 2.2: a known deadline or follow-up due today or tomorrow, or passed, opens the
  // answer once per stage.
  const dueNotices = require('./workbench-deadline-notice').caseNotices(caseState, {
    previous: previousCaseState,
  });
  if (dueNotices) caseState = dueNotices.caseState;
  const saveStarted = performance.now();
  const savedTurn = await conversationAssistance.saveTurn(service.conversationsDb, p, envelope, {
    ...(assignment?.deferred
      ? { caseSelection: assignment.caseSelection, caseSelectionExpired: !assignment.caseSelection }
      : pending?.caseSelection && !caseChoice
        ? continuation.advanceSelection(pending)
        : { caseSelection: null }),
    // The suggestion to continue in an existing own case holds for the next message only.
    existingCaseSuggestion:
      assignment?.existing && caseId && operation === 'classify'
        ? {
            existingCaseId: assignment.existing.cetCaseId,
            existingRef: assignment.existing.displayRef || assignment.existing.cetCaseId,
            newCaseId: caseId,
            newRef: displayRef || caseId,
          }
        : null,
    ...(mergeProposal?.items.length
      ? {
          caseMergeProposal: {
            cetCaseId: caseId,
            sourceCaseIds: mergeProposal.items.map((item) => item.cetCaseId),
          },
        }
      : {}),
    situation,
    packageSuggestion: suggested ? packageSuggestion.pendingSuggestion(suggested, envelope) : null,
    ...(suggested
      ? {
          packageSuggestionsMade: [...(pending?.packageSuggestionsMade || []), suggested.key].slice(
            -20
          ),
        }
      : {}),
    ...(situation.linkedCaseProposal?.requested && (caseId || conversation?.cetCaseId)
      ? {
          linkedCaseProposal: {
            ...situation.linkedCaseProposal,
            parentCaseId: caseId || conversation.cetCaseId,
          },
        }
      : {}),
    ...(situation.requestedOutput?.requested
      ? { lastArtifactRequest: situation.requestedOutput }
      : {}),
    lastConversationShape: situation.conversationShape,
    retrieval: knowledgeLoop.storedRetrieval(retrieval),
    tenantMemoryFactIds: memory.ids.length
      ? memory.ids
      : retrieval.evidence?.some((hit) => hit.source === 'dataset.query')
        ? []
        : pending?.tenantMemoryFactIds || [],
    evidenceRetrievedAt: draftRequest || reuseTools ? pending?.evidenceRetrievedAt : Date.now(),
    draft: reply.draft,
    offeredContent: '',
    lastQuestion: '',
    // An answer built from Knowledge-Loop hits may repeat their lookups; it is not stored.
    lastAnswer: retrieval.knowledgeLoop?.admittedCount ? '' : reply.responseText.slice(0, 600),
    // What this turn delivered, for the next case update: a task whose result it already holds
    // is done (REG-01: the evidence matrix of T01 stayed an open task to the end).
    // Like lastAnswer, an answer built from Knowledge-Loop hits is not stored.
    caseAnswer: retrieval.knowledgeLoop?.admittedCount
      ? ''
      : reply.responseText.slice(0, CASE_ANSWER_CHARS),
    comparableSuggested: suggestComparable,
    comparableSuggestionShown: Boolean(pending?.comparableSuggestionShown || suggestComparable),
    ...(caseState ? { caseState } : {}),
    askedQuestions: [...(pending?.askedQuestions || []), ...reply.questions],
    ...(knowledgeAsk ? { lastKnowledgeAskAt: Date.now() } : {}),
  });
  const savedCaseId = caseId || conversation?.cetCaseId || result?.cetCaseId || durableCaseId;
  if (caseState && savedCaseId && service.store?.saveCaseState)
    await service.store
      .saveCaseState({ tenantId: p.tenantId, caseId: savedCaseId, caseState })
      .catch((error) => service.logger.warn(`Durable case state not saved: ${error.message}`));
  // Background reflection on the stored state; the turn does not wait for it.
  workbenchCaseState.scheduleReflection(service, p, envelope, {
    caseState,
    recentTurns: reflectionTurns(
      documentFlow.cleanDocumentHistory(ctx.params.messages || []),
      envelope.userRequest,
      reply.responseText
    ),
    logger: service.logger,
  });
  workbenchCaseState.scheduleCompletion(service, p, envelope, {
    caseState,
    complete: completeLater,
    logger: service.logger,
  });
  const roleConfirmation = require('./workbench-role-context').roleConfirmation(
    situation,
    envelope.userRequest,
    savedTurn.conversationContext
  );
  if (roleConfirmation)
    result.responseText = [
      roleConfirmation,
      result.responseText.replace(roleConfirmation, '').trim(),
    ]
      .filter(Boolean)
      .join('\n\n');
  if (dueNotices) result.responseText = `${dueNotices.text}\n\n${result.responseText}`;
  memory.deferred = !memory.settled;
  phaseTimes.saveMs = Math.round(performance.now() - saveStarted);
  const memoryStarted = performance.now();
  const turnMemory = caseId
    ? await service.saveTurnMemory(p, {
        caseId,
        caseStateVersion: result.caseStateVersion,
        previousMemory,
        classification: {
          ...result,
          responseText: reply.responseText,
          evidence: retrieval.evidence,
          memorySummary: reply.memorySummary,
          answerStatus: reply.answerStatus,
          metadata: reply.metadata,
        },
        envelope: {
          ...envelope,
          userRequest: understanding.routingRequest(situation),
          knownContext: { ...envelope.knownContext, situation },
        },
        mapping,
        workbenchContext,
      })
    : null;
  phaseTimes.memoryMs = Math.round(performance.now() - memoryStarted);
  const eventsStarted = performance.now();
  const eventSummary = caseId
    ? await service.eventSummary(p, caseId, {
        clientId: envelope.asyncDelivery?.clientId,
        buildIndex: true,
      })
    : service.emptyEventSummary();
  phaseTimes.eventsMs = Math.round(performance.now() - eventsStarted);
  return {
    ...service.chatResponse(operation || 'answer', result, eventSummary, turnMemory),
    state: understandingFailed && !previous ? 'understanding_unavailable' : 'assistance',
    nonBinding: true,
    situation,
    // RFP FR-INT-004: this turn's evidence, claims and corrections with their origin, for the
    // debug turn record only (taken off the response in queuedContentTurn).
    provenance: caseState
      ? require('./case-state').provenanceOf(caseState, { turn: caseState.turn })
      : null,
    draft: reply.draft,
    // Debug turn record only, like provenance (taken off the response in queuedContentTurn).
    ...(reply.filterSamples ? { filterSamples: reply.filterSamples } : {}),
    evidence: reply.evidence,
    retrievalTrace: [...(retrieval.trace || []), reply.evidenceTrace],
    answerAttempts: reply.answerAttempts,
    answerStatus: reply.answerStatus,
    ...(knowledgeAsk ? { contextQuestion: true } : {}),
    metadata: {
      ...reply.metadata,
      ...(sourceFault
        ? { sourceFaults: sourceFault.faults, correlationId: sourceFault.correlationId }
        : {}),
      ...(caseState?.sourceOutages?.length ? { sourceOutages: caseState.sourceOutages } : {}),
      ...(understandingFailed || understandingRecoveryReason
        ? {
            degraded: true,
            degradedReason: understandingFailureReason || understandingRecoveryReason,
            degradedPhase: 'understanding',
          }
        : {}),
    },
    phaseTimes: {
      ...phaseTimes,
      finishMs: Math.round(performance.now() - answerStarted - phaseTimes.answerMs),
    },
    sources,
    // Response-only context-use summary (#1117): closed scalar counts/enums, never stored.
    contextUseSummary: require('./workbench-context-use-summary').contextUseSummary({
      activeConversationIncluded: Boolean(envelope.conversationId),
      selectedCaseIncluded: Boolean(caseId || conversation?.cetCaseId),
      initialGate: gated,
      loopAdmission,
      suggestionShown: suggestComparable,
    }),
    ...documentFlow.documentResponseFields(documentResult, eventSummary),
    ...(displayRef ? { caseDisplayRef: displayRef } : {}),
    ...(draftId ? { draftId } : {}),
    latencyMs: Math.round(performance.now() - started),
  };
}

async function selectChoice(service, ctx, { p, mapping, envelope, conversation, meta }) {
  if (!conversation?.cetCaseId) return null;
  const state = await service.loadVisibleCase(ctx, p, conversation.cetCaseId);
  const model = service.settings.systemActivityModel || getFunctionModel();
  const choice = confirmedCapability(envelope.userRequest, state, model);
  if (!choice) return null;
  const situation = persistentSituation(state.knownContext.situation);
  if (!situation) return null;
  if (
    !situation.hypotheses.some(
      (hypothesis) =>
        hypothesis.confidence >= 0.5 &&
        (hypothesis.kind === 'domain'
          ? normalizePhrase(hypothesis.id) === normalizePhrase(state.currentDomain)
          : model.functions.some(
              (fn) => fn.functionId === hypothesis.id && fn.capabilities.includes(choice.capability)
            ))
    )
  )
    return null;
  const result = await ctx.call(
    'domain-router.continue',
    {
      ...envelope,
      cetCaseId: conversation.cetCaseId,
      userRequest: understanding.routingRequest(situation),
      disableKnowledgeRouting: true,
      knownContext: { situation, capabilityChoice: envelope.userRequest },
    },
    { meta }
  );
  result.responseText = 'Die passende Funktion ist ausgewählt.';
  result.requiredClarifications = [];
  const workbenchContext = await service.loadWorkbenchContext(p, envelope, mapping);
  const previousMemory = await service.loadTurnMemory(p, conversation.cetCaseId);
  const memory = await service.saveTurnMemory(p, {
    caseId: result.cetCaseId,
    caseStateVersion: result.caseStateVersion,
    previousMemory,
    classification: result,
    envelope: { ...envelope, userRequest: understanding.routingRequest(situation) },
    mapping,
    workbenchContext,
  });
  await service.store.linkConversation({
    tenantId: p.tenantId,
    client: envelope.channel,
    conversationId: envelope.conversationId,
    cetCaseId: result.cetCaseId,
    caseStateVersion: result.caseStateVersion,
  });
  return {
    ...service.chatResponse(
      'continue',
      result,
      await service.eventSummary(p, result.cetCaseId),
      memory
    ),
    nonBinding: true,
    situation,
  };
}

// Serialize each conversation; the case-assignment helper separately protects tenant writes.
// Refresh persisted questions after waiting so parallel requests cannot repeat them.
async function queuedContentTurn(service, ctx, input) {
  const capabilityDiagnostics = {
    status: 'skipped',
    reason: 'no_data_need',
    candidateCount: 0,
    operations: [],
    ms: 0,
  };
  const queues = (service.workbenchContentTurns ||= new Map());
  const key = JSON.stringify([
    input.p.tenantId,
    input.p.actorId,
    input.envelope.channel,
    input.envelope.conversationId,
  ]);
  const previous = queues.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  queues.set(key, gate);
  await previous;
  try {
    const pending = await conversationAssistance.readTurn(
      service.conversationsDb,
      input.p,
      input.envelope
    );
    const conversation = await service.store.resolveConversation(
      {
        tenantId: input.p.tenantId,
        client: input.envelope.channel,
        conversationId: input.envelope.conversationId,
      },
      { optional: true }
    );
    // RFP AI-001: the steps of the turn, with their method class, are kept on the case state.
    const response = await require('./processing-record').withProcessingRecord(() =>
      runContentTurn(service, ctx, {
        ...input,
        pending,
        conversation,
        capabilityDiagnostics,
      })
    );
    const displayName = require('./workbench-chat-presentation').mappedDisplayName(
      input.mapping,
      ctx.meta
    );
    if (!response.situation?.requestedOutput?.requested && /Entwurf/iu.test(response.responseText))
      response.responseText = require('./workbench-chat-presentation').completeDraft(
        response.responseText,
        displayName
      );
    // Debug record of the turn for development (src/turn-record.js); the provenance layers go to
    // the debug record, not to the chat response.
    const { provenance, filterSamples } = response;
    delete response.provenance;
    delete response.filterSamples;
    require('./turn-record').recordTurn(service, ctx, {
      p: input.p,
      envelope: input.envelope,
      response: { ...response, provenance, ...(filterSamples ? { filterSamples } : {}) },
    });
    return response;
  } catch (error) {
    capabilityDiagnostics.reason = 'error';
    throw error;
  } finally {
    service.logger.info('Workbench capability loop', capabilityDiagnostics);
    release();
    if (queues.get(key) === gate) queues.delete(key);
  }
}

// The reflection sees the turns before this one too, shortened like the answer's history. With
// only this turn it took a follow-up's claim that delivered parts were open at face value (Mitdenken).
function reflectionTurns(messages, request, answer) {
  const earlier = (Array.isArray(messages) ? messages : []).slice();
  const last = earlier.at(-1);
  if (last?.role === 'user' && String(last.content || '').trim() === String(request || '').trim())
    earlier.pop();
  return require('./conversation-context').conversationHistory(
    [...earlier, { role: 'user', content: request }, { role: 'assistant', content: answer }],
    { recentTurns: 4, budget: 16000 }
  ).turns;
}

module.exports = {
  runContentTurn: queuedContentTurn,
  discard,
  selectChoice,
  incomingDatasetReply,
  analysisIds,
  reflectionTurns,
};

function memoryDocumentContext(ctx, meta) {
  return Object.assign(Object.create(ctx), {
    meta,
    call: (name, params) => ctx.call(name, params, { meta }),
  });
}
