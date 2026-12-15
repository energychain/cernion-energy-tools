'use strict';

const { fileError, fileId } = require('./file-channel-policy');
const { loadDocuments } = require('./workbench-document');
function fileReferences(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 16)
    fileError('Höchstens 16 Dateireferenzen pro Anfrage.');
  return value.map((ref) => {
    if (!ref || typeof ref !== 'object') fileError('Ungültige Dateireferenz.');
    return {
      fileId: fileId(ref.fileId),
      hash: ref.hash,
      name: ref.name,
      mimeType: ref.mimeType,
      size: ref.size,
    };
  });
}
// Chat clients such as Open WebUI resend every attachment of a chat with each later message. A
// file this conversation already received is context, not a new attachment of the turn; its
// document and table stay reachable through the conversation and its case.
const RECEIVED_FILES = 200;
function receivedKey(p, envelope) {
  return [
    'received-files',
    encodeURIComponent(p.tenantId),
    encodeURIComponent(envelope.channel || ''),
    encodeURIComponent(envelope.conversationId),
  ].join(':');
}
async function newFileRefs(service, p, envelope, refs) {
  const db = service?.conversationsDb;
  if (!db || !envelope.conversationId || !refs.length) return refs;
  const _id = receivedKey(p, envelope);
  const existing = await db.get(_id).catch(() => null);
  const known = new Set(existing?.fileIds || []);
  const fresh = refs.filter((ref) => !known.has(ref.fileId));
  if (fresh.length)
    await db
      .put({
        _id,
        ...(existing ? { _rev: existing._rev } : {}),
        type: 'received_files',
        tenantId: p.tenantId,
        fileIds: [...known, ...fresh.map((ref) => ref.fileId)].slice(-RECEIVED_FILES),
        at: new Date().toISOString(),
      })
      .catch((error) => {
        if (error.status !== 409) throw error;
      });
  return fresh;
}
// One referenced original: its document, or the issue that sends it to the clarification path
// (RFP FR-INT-005). Access and identity errors still fail the turn.
async function readReference(ctx, ref, meta) {
  const inputs = require('./input-clarification');
  let document;
  try {
    document = await ctx.call('files.read', { fileId: ref.fileId }, { meta });
  } catch (error) {
    if (!inputs.contentError(error)) throw error;
    return { issue: inputs.unreadableIssue(ref, error) };
  }
  for (const key of ['hash', 'name', 'mimeType', 'size'])
    if (ref[key] != null && ref[key] !== document.reference[key])
      fileError('Dateireferenz stimmt nicht mit dem Original überein.');
  return { document, issue: inputs.partialIssue(document) };
}
async function loadReferencedDocuments(service, ctx, p, envelope, meta) {
  const refs = await newFileRefs(service, p, envelope, envelope.fileRefs || []);
  if (!refs.length) return;
  const read = await Promise.all(refs.map((ref) => readReference(ctx, ref, meta)));
  const documents = read.map((row) => row.document).filter(Boolean);
  const issues = read.map((row) => row.issue).filter(Boolean);
  if (issues.length) envelope.inputIssues = issues;
  // Reference path prefers the original. The uninstalled-filter path never enters here.
  if (
    documents.reduce((sum, doc) => sum + doc.text.length, 0) >
    Number(process.env.WORKBENCH_DOCUMENT_MAX_CHARS || 4000000)
  )
    fileError('Dokumente überschreiten gemeinsam das Textbudget.', 413);
  if (documents.length) envelope.documents = documents;
}
async function prepareFileTurn(service, ctx, p, envelope, meta) {
  await require('./openwebui-project-context').excludeProjectContext(service, ctx, envelope, meta);
  await loadReferencedDocuments(service, ctx, p, envelope, meta);
  const match = envelope.userRequest.match(
    /^(?:lösche|loesche)\s+(?:die\s+)?datei\s+([a-f0-9]{64})[.!]?$/i
  );
  if (match) {
    const result = await ctx.call('files.remove', { fileId: match[1] }, { meta });
    return {
      state: 'assistance',
      nonBinding: true,
      responseText: `Datei ${result.fileId} gelöscht; vorhandene Download-Links sind ungültig.`,
    };
  }
  if (
    /^(?:exportiere|export)\s+(?:die\s+)?(?:fallunterlagen|dokumente)\s+(?:als\s+)?txt[.!]?$/i.test(
      envelope.userRequest
    )
  ) {
    const conversation = await service.store.resolveConversation(
      { tenantId: p.tenantId, client: envelope.channel, conversationId: envelope.conversationId },
      { optional: true }
    );
    const caseId = conversation?.cetCaseId;
    if (!caseId) fileError('Für den Export fehlt ein zugeordneter Fall.');
    await service.broker.getLocalService('domain-router').loadCase(p, caseId);
    const docs = await loadDocuments(
      service.store,
      { tenantId: p.tenantId, actorId: p.actorId, caseId, clearance: p.clearance },
      { broker: service.broker, roles: p.roles }
    );
    if (!docs.length) fileError('Keine zugänglichen Fallunterlagen zum Export vorhanden.');
    // Each document carries its intake record in the export as in the API (RFP FR-INT-002).
    const intakeLines = (doc) => {
      const ref = doc.original || doc.reference || {};
      return [
        ['Quelle', ref.source || (ref.channel ? `Eingang über ${ref.channel}` : '')],
        [
          'Eingangskanal',
          ref.declaredChannel ? `${ref.channel} (angegeben: ${ref.declaredChannel})` : ref.channel,
        ],
        ['Eingangszeit', ref.originalReceivedAt || ref.receivedAt],
        ['Originalreferenz', ref.sourceRef || ref.fileId],
        ['Vertraulichkeit', ref.sensitivityLevel],
        ['Verarbeitungsstatus', ref.processingStatus],
      ]
        .filter(([, value]) => value)
        .map(([label, value]) => `${label}: ${value}`);
    };
    const content = docs
      .map((doc) => [doc.name, ...intakeLines(doc), '', doc.text].join('\n'))
      .join('\n\n');
    // Preserve all source clearance requirements in the generated file.
    const evidence = await service.store.listEvidence({ tenantId: p.tenantId, caseId });
    const levels = ['public', 'tenant_internal', 'restricted', 'highly_sensitive'];
    const requiredClearance = [
      ...new Set(
        evidence
          .filter((entry) => docs.some((doc) => doc.evidenceId === entry.evidenceId))
          .flatMap((entry) => [
            entry.sensitivityLevel,
            ...(entry.extracts?.document?.original?.requiredClearance || []),
          ])
          .filter((level) => ['restricted', 'highly_sensitive'].includes(level))
      ),
    ].sort((a, b) => a.localeCompare(b));
    const sensitivityLevel =
      levels[
        Math.max(
          1,
          ...evidence
            .filter((entry) => docs.some((doc) => doc.evidenceId === entry.evidenceId))
            .map((entry) => levels.indexOf(entry.sensitivityLevel))
        )
      ];
    const file = await ctx.call(
      'files.publish',
      {
        name: 'Fallunterlagen.txt',
        contentBase64: Buffer.from(content).toString('base64'),
        caseId,
        sensitivityLevel,
        requiredClearance,
      },
      { meta }
    );
    return {
      state: 'assistance',
      nonBinding: true,
      responseText: file.responseText,
      files: [file],
      cetCaseId: caseId,
    };
  }
  return null;
}
module.exports = { fileReferences, prepareFileTurn };
