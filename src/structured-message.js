'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { profileRows } = require('./tabular-intelligence');
const { datasetSetting, datasetLimit, parseDatasetText } = require('./dataset-input');
const config = require('./structured-message-adapters.json');
const adapters = config.adapters.map((entry) => ({
  ...entry,
  implementation: require(entry.module),
}));

function adapterFor(id) {
  const adapter = adapters.find((entry) => entry.id === id);
  if (!adapter) throw new Error('Unbekanntes strukturiertes Nachrichtenformat.');
  return adapter.implementation;
}
function queryStructured(pool, record, input) {
  return adapterFor(record.structuredFormat).query(pool, record, input);
}

// Every punctuation-joined span of a whitespace chunk, matching exactToken boundaries.
function referenceCandidates(question) {
  const candidates = new Set();
  for (const chunk of String(question).split(/\s+/u)) {
    const tokens = [...chunk.matchAll(/[\p{L}\p{N}]+/gu)].slice(0, 8);
    for (let start = 0; start < tokens.length; start++)
      for (let end = start; end < tokens.length; end++)
        candidates.add(chunk.slice(tokens[start].index, tokens[end].index + tokens[end][0].length));
  }
  return [...candidates];
}

// A stored message another person filed in another conversation is theirs: it is read for this
// conversation only after the person here agrees, and its origin is named (S-1, 2026-12-28: a
// document number in a message returned a colleague's file without asking or naming its origin).
function foreignRecord(record, p, conversationId) {
  const origin = record.provenance || {};
  if (origin.conversationId && origin.conversationId === conversationId) return false;
  if (record.structured?.conversations?.includes(conversationId)) return false;
  return Boolean(origin.actorId) && origin.actorId !== p.actorId;
}

function originText(record) {
  const origin = record.provenance || {};
  const by = `abgelegt von ${origin.person || origin.actorId}`;
  if (!origin.at) return by;
  return `${by} am ${new Date(origin.at).toLocaleDateString('de-DE')}`;
}

// The consent answer is a fixed reply format, like the case selection ("neu", "1"): a safety
// gate, not an interpretation of the message.
const CONSENT_YES = new Set(['ja', 'ja bitte', 'ja heranziehen', 'heranziehen']);
const CONSENT_NO = new Set(['nein', 'nein danke', 'nicht heranziehen']);

function consentReply(question) {
  let text = String(question).trim().toLowerCase().replaceAll(',', '');
  while (text.endsWith('.') || text.endsWith('!')) text = text.slice(0, -1);
  if (CONSENT_YES.has(text)) return 'yes';
  if (CONSENT_NO.has(text)) return 'no';
  return null;
}

async function askForeignUse(ctx, record, conversationId, question, p) {
  const clarification = {
    id: `foreign-use:${conversationId}`,
    kind: 'foreign-use',
    conversationId,
    question: String(question).slice(0, 4000),
    askedBy: p.actorId,
    at: new Date().toISOString(),
  };
  await ctx.call('datapoint.datasetCatalog', {
    operation: 'put',
    record: {
      ...record,
      clarifications: [
        ...(record.clarifications || []).filter((entry) => entry.id !== clarification.id),
        clarification,
      ],
    },
  });
  return {
    handled: true,
    consent: true,
    datasetIds: [record.id],
    selectionDatasetIds: [record.id],
    sources: [{ source: 'dataset.query', status: 'skipped', called: false }],
    responseText: `Zu „${record.sourceName}“ liegt eine abgelegte Nachricht vor, ${originText(record)} in einem anderen Gespräch. Soll ich sie für deine Frage heranziehen? Antworte mit „ja“ oder „nein“.`,
  };
}

// The answer to an open consent question of this conversation: on yes the record joins the
// conversation (with an audit entry) and the original question is answered from it.
async function foreignUseAnswer(ctx, records, question, conversationId, p) {
  const reply = consentReply(question);
  const selected = ctx.params.selectionDatasetIds || [];
  if (!reply || selected.length !== 1) return null;
  const record = records.find((entry) => entry.id === selected[0]);
  const open = record?.clarifications?.find(
    (entry) => entry.kind === 'foreign-use' && entry.conversationId === conversationId
  );
  if (!open) return null;
  const now = new Date().toISOString();
  const updated = {
    ...record,
    clarifications: record.clarifications.filter((entry) => entry !== open),
    ...(reply === 'yes'
      ? {
          structured: {
            ...record.structured,
            conversations: [...(record.structured.conversations || []), conversationId],
          },
          audit: [
            ...(record.audit || []),
            { kind: 'used-in-conversation', actorId: p.actorId, conversationId, at: now },
          ],
        }
      : {}),
  };
  await ctx.call('datapoint.datasetCatalog', { operation: 'put', record: updated });
  return { reply, record: updated, question: open.question };
}

async function structuredTurn(service, ctx, p) {
  const { question, documents, conversationId } = ctx.params;
  const candidates = documents.length
    ? documents
    : [{ text: question, name: 'Eingefügte Nachricht' }];
  const incoming = candidates
    .map((document) => ({
      document,
      adapter: adapters.find((a) => a.implementation.recognizes(document.text)),
    }))
    .filter((entry) => entry.adapter);
  if (!incoming.length) {
    if (documents.length || require('./workbench-thread').isThreadInput(question)) return null;
    try {
      if (parseDatasetText(question, 'Eingefügte Tabelle').length) return null;
    } catch (error) {
      if (error.type === 'WORKBENCH_DATASET_DAMAGED') throw error;
      return null;
    }
    const records = (await ctx.call('datapoint.datasetCatalog', { operation: 'list' })).filter(
      (record) => !record.provenance?.projectId
    );
    const consent = await foreignUseAnswer(ctx, records, question, conversationId, p);
    if (consent?.reply === 'no')
      return {
        handled: true,
        consent: true,
        datasetIds: [],
        selectionDatasetIds: [],
        sources: [],
        responseText: 'In Ordnung, ich ziehe die Nachricht nicht heran.',
      };
    if (consent?.reply === 'yes') {
      const input = { question: consent.question, id: consent.record.id, conversationId };
      const read = await ctx.call('dataset.query', input);
      const shown = await presentStructured(ctx, consent.record, input, read);
      return {
        handled: true,
        answerMs: shown.answerMs || 0,
        datasetIds: [consent.record.id],
        responseText: `Ich ziehe „${consent.record.sourceName}“ heran (${originText(consent.record)}).\n\n${shown.responseText}`,
        sources: [{ source: 'dataset.query', status: 'available', called: true }],
        documents,
      };
    }
    const named = new Map();
    const explicitlyNamed = (record) => {
      if (named.has(record.id)) return named.get(record.id);
      const references = [record.sourceName, ...(record.structured.references || [])];
      // Legacy records lack a reference list; look up only the question's tokens.
      if (!record.structured.references && service.datasetPool)
        references.push(
          ...service.datasetPool.matchingValues(
            record.tenantId,
            record.id,
            record.columns,
            'Nummer',
            referenceCandidates(question)
          )
        );
      const result = references
        .filter(Boolean)
        .some((reference) => require('./workbench-codes').exactToken(question, String(reference)));
      named.set(record.id, result);
      return result;
    };
    const associated = records.filter(
      (r) =>
        r.current !== false &&
        r.structuredFormat &&
        (explicitlyNamed(r) ||
          (conversationId &&
            (r.provenance?.conversationId === conversationId ||
              r.structured.conversations?.includes(conversationId))))
    );
    if (
      associated.length !== 1 ||
      (!explicitlyNamed(associated[0]) &&
        !adapterFor(associated[0].structuredFormat).accepts(question))
    )
      return null;
    const competing = records.some(
      (record) =>
        record.current !== false &&
        !record.structuredFormat &&
        (record.provenance?.conversationId === conversationId ||
          question.includes(record.sourceName) ||
          ctx.params.previousReads?.some(
            (read) => read.source === 'dataset.query' && read.metadata?.datasetId === record.id
          ))
    );
    if (
      competing &&
      !explicitlyNamed(associated[0]) &&
      !adapterFor(associated[0].structuredFormat).accepts(question, { explicitOnly: true })
    )
      return null;
    if (/lösch|loesch|delete|korrigier/iu.test(question)) return null;
    if (foreignRecord(associated[0], p, conversationId))
      return askForeignUse(ctx, associated[0], conversationId, question, p);
    const result = await ctx.call('dataset.query', {
      question,
      id: associated[0].id,
      conversationId,
    });
    const presented = await presentStructured(
      ctx,
      associated[0],
      { question, id: associated[0].id, conversationId },
      result
    );
    return {
      handled: true,
      answerMs: presented.answerMs || 0,
      responseText: presented.responseText,
      sources: [{ source: 'dataset.query', status: 'available', called: true }],
      documents,
    };
  }
  const records = (await ctx.call('datapoint.datasetCatalog', { operation: 'list' })).filter(
    (record) => !record.provenance?.projectId
  );
  const deleted = await ctx.call('datapoint.datasetCatalog', { operation: 'deleted' });
  const answers = [];
  // The deterministic reading of each message (segments, codes and their meanings), apart from
  // the worded answer: a running case keeps it as the content of the message (gate G1 T6).
  const readings = [];
  let askPurpose = false;
  const purposeUnclear = /was.*(?:sagen|dazu|kannst)|^\s*$/iu.test(question) || !documents.length;
  let answerMs = 0;
  for (const { document, adapter } of incoming) {
    if (Buffer.byteLength(document.text) > datasetSetting('MAX_BYTES', 8000000))
      datasetLimit('Die strukturierte Nachricht überschreitet das Bytebudget.');
    const hash = createHash('sha256').update(document.text).digest('hex');
    if (deleted.some((r) => r.hash === hash)) {
      answers.push(
        'Dieser Inhalt wurde bereits gelöscht und wird durch einen erneut übermittelten Anhang nicht wieder abgelegt.'
      );
      continue;
    }
    let record = records.find((r) => r.hash === hash);
    const refreshed =
      record && adapter.implementation.refreshResolutions?.(record.structured, document.text);
    if (refreshed) {
      record = { ...record, structured: { ...record.structured, resolutions: refreshed } };
      await ctx.call('datapoint.datasetCatalog', { operation: 'put', record });
    }
    if (!record) {
      const parsed = adapter.implementation.parse(document.text, document.name);
      if (parsed.rows.length > datasetSetting('MAX_ROWS', 50000))
        datasetLimit('Zu viele Nachrichten.');
      const resolutions = await adapter.implementation.resolve(ctx, parsed.codes);
      const prior = records
        .filter((r) => r.sourceName === document.name && r.structuredFormat === adapter.id)
        .sort((a, b) => b.version - a.version)[0];
      const id = `ds_${randomUUID().replaceAll('-', '')}`;
      // Complete message content stays local; profile samples are never needed.
      const rows = parsed.rows.length ? parsed.rows : [{ Befund: 'Keine Nachricht', Inhalt: '' }];
      const profile = profileRows(rows);
      profile.columns.forEach((column) => {
        delete column.examples;
        if (column.name === 'Inhalt') column.sensitive = true;
      });
      const now = new Date().toISOString();
      const auth = ctx.meta.authUser || ctx.meta.apiToken || {};
      record = {
        id,
        tenantId: p.tenantId,
        familyId: prior?.familyId || id,
        version: (prior?.version || 0) + 1,
        current: true,
        hash,
        sourceName: document.name,
        sheet: 'Nachrichten',
        title: parsed.title,
        sensitivityLevel: document.sensitivityLevel || ctx.params.sensitivityLevel,
        requiredClearance: document.original?.requiredClearance || [],
        structuredFormat: adapter.id,
        structured: {
          ...parsed,
          references: [...new Set(parsed.rows.map((row) => row.Nummer).filter(Boolean))],
          rows: undefined,
          resolutions,
          original: document.original,
        },
        columns: profile.columns,
        profile,
        rowCount: parsed.rows.length,
        semantic: {
          title: parsed.title,
          anchors: parsed.types,
          units: {},
          assumptions: [],
          timeField: '',
          timezone: 'UTC',
        },
        period: { from: parsed.rows[0]?.Von || null, to: parsed.rows.at(-1)?.Bis || null },
        quality: { findings: parsed.findings, gaps: 0, duplicates: 0, transitions: [] },
        provenance: {
          person: auth.name || auth.displayName || p.actorId,
          actorId: p.actorId,
          roles: p.roles,
          at: now,
          conversationId,
          filename: document.name,
        },
        audit: [{ kind: 'created', actorId: p.actorId, at: now }],
      };
      service.datasetPool.putRows(p.tenantId, id, rows, record.columns);
      try {
        await ctx.call('datapoint.datasetCatalog', { operation: 'put', record });
      } catch (error) {
        service.datasetPool.removeRows(p.tenantId, id);
        throw error;
      }
      if (prior)
        await ctx.call('datapoint.datasetCatalog', {
          operation: 'put',
          record: { ...prior, current: false },
        });
      records.push(record);
    }
    if (!record.structured.conversations?.includes(conversationId)) {
      record.structured.conversations = [
        ...(record.structured.conversations || []),
        conversationId,
      ];
      await ctx.call('datapoint.datasetCatalog', { operation: 'put', record });
      askPurpose ||= purposeUnclear;
    }
    const result = await ctx.call('dataset.query', {
      id: record.id,
      question: documents.length ? question : 'Überblick',
      conversationId,
    });
    const presented = await presentStructured(
      ctx,
      record,
      { id: record.id, question: documents.length ? question : 'Überblick', conversationId },
      result
    );
    answerMs += presented.answerMs || 0;
    answers.push(presented.responseText);
    readings.push({
      name: document.name,
      text: result.responseText,
      addresses: adapter.implementation.addresses?.(record.structured) || [],
    });
  }
  if (askPurpose)
    answers.push(
      'Worum geht’s dir – um einen Überblick, eine Prüfung oder die Aufschlüsselung einzelner Nachrichten?'
    );
  return {
    handled: true,
    responseText: answers.join('\n\n'),
    readings,
    answerMs,
    sources: [{ source: 'dataset.query', status: 'available', called: true }],
    documents: documents.filter((doc) => !incoming.some((item) => item.document === doc)),
  };
}

async function presentStructured(ctx, record, request, result) {
  const auth = ctx.meta.authUser || ctx.meta.apiToken || {};
  const scopes = new Set([auth.scope, ...(auth.scopes || [])]);
  if (!scopes.has('full-access') && !scopes.has('read-only'))
    throw new Error('Leseberechtigung für dataset.query erforderlich.');
  const loop = await require('./workbench-understanding').answer({
    situation: {
      concern: request.question,
      situation: request.question,
      hypotheses: [],
      identifiers: [],
      deadlines: [],
      missingInformation: [],
      requestedAction: { externalEffect: false },
      outputKind: 'analysis',
    },
    retrieval: {
      evidence: [
        {
          source: 'dataset.query',
          retrievalSource: 'capability-read',
          title: record.title,
          value: result.responseText,
          metadata: { tenantId: record.tenantId, datasetId: record.id, version: record.version },
        },
      ],
      toolTrace: [],
    },
    tenantId: record.tenantId,
    message: request.question,
    followup: true,
  });
  loop.responseText = require('./workbench-chat-presentation').withoutUnsolicitedAdvice(
    loop.responseText,
    request.question
  );
  const required = adapterFor(record.structuredFormat).markers(record, result);
  const acceptable =
    loop.answerStatus === 'grounded' &&
    required.every((text) => loop.responseText.includes(text)) &&
    !/\?|\b(?:Prüfe|Kläre|Nenne|Der Nutzer|Der Anfragende)\b/u.test(loop.responseText);
  const origin = result.responseText.split('\n\n').at(-1);
  return {
    responseText: acceptable
      ? [loop.responseText, loop.responseText.includes(origin) ? '' : origin]
          .filter(Boolean)
          .join('\n\n')
      : result.responseText,
    answerMs: loop.answerMs,
  };
}

// A structured message filed as a case document starts with its reading; the original follows.
function withReadings(documents, readings = []) {
  const byName = new Map((readings || []).map((reading) => [reading.name, reading.text]));
  return documents.map((doc) => {
    const reading = byName.get(doc?.name);
    if (!reading || typeof doc.text !== 'string') return doc;
    return { ...doc, text: `Ausgelesen:\n${reading}\n\nOriginalnachricht:\n${doc.text}` };
  });
}

module.exports = {
  structuredTurn,
  queryStructured,
  foreignRecord,
  consentReply,
  withReadings,
};
