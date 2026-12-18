'use strict';

const { normalizeEvidenceInput, hashContent, canViewEvidence } = require('./workbench-evidence');

function documentSections(text, chunkChars = 12000) {
  if (!Number.isInteger(chunkChars) || chunkChars < 256) throw new Error('Invalid section budget');
  const markers = [
    ...text.matchAll(
      /^(?:#{1,6}\s+.+|(?:Kapitel|Chapter|Seite|Page)\s+\d+[^\n]*|\d+(?:\.\d+)*[.)]\s+[^\n|]+)$/gim
    ),
  ];
  const markerByOffset = new Map(markers.map((marker) => [marker.index, marker]));
  const starts = [...new Set([0, ...markers.map((marker) => marker.index), text.length])];
  const sections = [];
  let chapter = 'Dokument';
  let page = null;
  for (let i = 0; i < starts.length - 1; i++) {
    const marker = markerByOffset.get(starts[i]);
    if (marker) {
      const pageMatch = marker[0].match(/^(?:Seite|Page)\s+(\d+)/i);
      if (pageMatch) page = Number(pageMatch[1]);
      else chapter = marker[0].trim();
    }
    for (let offset = starts[i]; offset < starts[i + 1]; offset += chunkChars) {
      sections.push({
        chapter,
        page,
        start: offset,
        end: Math.min(offset + chunkChars, starts[i + 1]),
      });
    }
  }
  // Pack contiguous spans without losing the original chapter/page boundaries.
  const packed = [];
  for (const section of sections) {
    let offset = section.start;
    while (offset < section.end) {
      let current = packed[packed.length - 1];
      if (!current || current.end - current.start === chunkChars) {
        current = { ...section, start: offset, end: offset, locations: [] };
        packed.push(current);
      }
      const end = Math.min(section.end, offset + chunkChars - (current.end - current.start));
      current.locations.push({ ...section, start: offset, end });
      current.end = end;
      offset = end;
    }
  }
  return packed;
}

async function attachDocuments(store, identity, documents, options = {}) {
  if (!identity.tenantId || !identity.caseId || !identity.actorId)
    throw new Error('Document identity required');
  const maxChars = Number(options.maxChars ?? process.env.WORKBENCH_DOCUMENT_MAX_CHARS ?? 4000000);
  if (!Number.isSafeInteger(maxChars) || maxChars <= 0) throw new Error('Invalid document budget');
  if (documents.reduce((sum, doc) => sum + String(doc.text || '').length, 0) > maxChars) {
    throw Object.assign(
      new Error(
        `Das Dokument ist zu groß. Die Aufnahmegrenze beträgt ${maxChars.toLocaleString('de-DE')} Zeichen. Bitte teile das Dokument auf oder sende einen kleineren Ausschnitt.`
      ),
      {
        type: 'WORKBENCH_DOCUMENT_LIMIT',
      }
    );
  }
  const prepared = documents.map((document) => {
    if (typeof document.text !== 'string' || !document.text.trim())
      throw new Error('Document text required');
    const hash = document.original
      ? `sha256:${document.original.hash}`
      : hashContent(document.text);
    const evidence = normalizeEvidenceInput(
      {
        evidenceType: 'generic_document',
        sourceType: 'openwebui_file_ref',
        label: document.name,
        sensitivityLevel: document.sensitivityLevel,
        fileHash: hash,
        sourceRef: {
          fileName: document.name,
          ...(document.original
            ? { fileId: document.original.fileId, mimeType: document.original.mimeType }
            : {}),
          fileHash: hash,
          size: document.original?.size || Buffer.byteLength(document.text),
        },
      },
      identity
    );
    // The existing evidence store owns persistence and tenant/case scoping.
    evidence.extracts.document = {
      name: document.name,
      ...(document.knowledgeDocumentId
        ? { knowledgeDocumentId: document.knowledgeDocumentId }
        : {}),
      sourceId: document.id || null,
      text: document.text,
      completeness: document.original ? 'full' : options.completeness || 'unknown',
      ...(document.original ? { original: document.original } : {}),
      sections: documentSections(document.text, options.chunkChars),
    };
    return evidence;
  });
  const saved = [];
  const existing = await store.listEvidence(identity);
  for (const evidence of prepared) {
    const duplicate = existing.find(
      (entry) => entry.extracts?.document && entry.fileHash === evidence.fileHash
    );
    if (duplicate) {
      saved.push({ ...duplicate, duplicate: true, duplicateOf: duplicate.evidenceId });
      continue;
    }
    const result = await store.saveEvidence({ ...evidence, ...identity });
    saved.push(result);
    existing.push(result);
    if (!result.duplicate)
      options.logger?.info('Workbench document stored', {
        name: evidence.extracts.document.name,
        chars: evidence.extracts.document.text.length,
        lines: evidence.extracts.document.text.split(/\r\n|\r|\n/u).length,
        tabular: Boolean(
          require('./workbench-document-question').documentTable(evidence.extracts.document.text)
        ),
      });
  }
  return saved;
}

// A refused or withdrawn knowledge document is left out; a check that could not run (the knowledge
// service unreachable, a timeout) is tried once more and otherwise reported as unavailable, so a
// caller never answers from a silently shortened set of case files (T5 18.12.: an unreachable
// documents source dropped every file of the case and the answer came from other sources).
async function documentAccess(broker, doc, identity, roles) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const row = await broker.call(
        'knowledge-rag.documentGet',
        { id: doc.knowledgeDocumentId },
        {
          meta: {
            tenantId: identity.tenantId,
            authUser: {
              userId: identity.actorId,
              tenantId: identity.tenantId,
              roles,
              sensitivityFlags: identity.clearance || [],
            },
          },
        }
      );
      return row?.status === 'active' ? 'allowed' : 'excluded';
    } catch (error) {
      if ([401, 403, 404].includes(Number(error?.code))) return 'excluded';
    }
  }
  return 'unavailable';
}

async function loadCaseDocuments(store, identity, options = {}) {
  if (!identity.tenantId || !identity.caseId) throw new Error('Document scope required');
  const documents = (await store.listEvidence(identity))
    .filter(
      (entry) =>
        canViewEvidence(entry, identity.clearance, identity.tenantId) &&
        entry.extracts?.document &&
        (!entry.extracts.document.original?.expiresAt ||
          entry.extracts.document.original.expiresAt > Date.now()) &&
        (entry.extracts.document.original?.requiredClearance || []).every((level) =>
          (identity.clearance || []).includes(level)
        )
    )
    .map((entry) => ({
      ...entry.extracts.document,
      evidenceId: entry.evidenceId,
      hash: entry.fileHash,
    }));
  if (!options.broker) return { documents, unavailable: [] };
  const access = await Promise.all(
    documents.map((doc) =>
      doc.knowledgeDocumentId
        ? documentAccess(options.broker, doc, identity, options.roles)
        : 'allowed'
    )
  );
  return {
    documents: documents.filter((_doc, index) => access[index] === 'allowed'),
    unavailable: documents.filter((_doc, index) => access[index] === 'unavailable'),
  };
}

async function loadDocuments(store, identity, options = {}) {
  return (await loadCaseDocuments(store, identity, options)).documents;
}

module.exports = { documentSections, attachDocuments, loadDocuments, loadCaseDocuments };
