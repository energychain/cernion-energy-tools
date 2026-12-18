'use strict';

// File names an answer cites must exist: among the case's attachments, the sources of the turn or
// in the person's own messages (T5 re-consultation 2026-12-18: ten of fourteen cited files were
// invented, with findings built on them). A format check on file names against the turn's own
// material, no judgement of content.

const EXTENSIONS =
  'pdf|docx?|xlsx?|xlsm|csv|tsv|txt|md|pptx?|json|xml|eml|msg|zip|png|jpe?g|tiff?|html?|edi';
const FILE_NAME = new RegExp(
  String.raw`(?<![\p{L}\p{N}_.\-/])[\p{L}\p{N}][\p{L}\p{N}_.\-]{0,160}\.(?:${EXTENSIONS})(?![\p{L}\p{N}_])`,
  'giu'
);

function fileNamesIn(text) {
  return [...new Set([...String(text || '').matchAll(FILE_NAME)].map((match) => match[0]))];
}

// The file names of the answer that occur in none of the known texts (case-insensitive).
function unknownFileNames(answer, knownTexts = []) {
  const known = knownTexts
    .filter(Boolean)
    .map((value) => String(value).toLowerCase())
    .join('\n');
  return fileNamesIn(answer).filter((name) => !known.includes(name.toLowerCase()));
}

const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

// Every remaining mention of an unknown file is replaced by a visible marker.
function markUnknownFileNames(answer, names = []) {
  return names.reduce(
    (current, name) =>
      current.replace(
        new RegExp(String.raw`\x60?${escape(name)}\x60?`, 'giu'),
        '[nicht beigefügte Datei]'
      ),
    String(answer || '')
  );
}

// The names a turn knows: sources and file lists of its evidence.
function evidenceFileTexts(evidence = []) {
  return evidence.flatMap((hit) => [
    hit?.source,
    hit?.title,
    hit?.metadata?.name,
    ...(Array.isArray(hit?.metadata?.files) ? hit.metadata.files : []),
  ]);
}

module.exports = { fileNamesIn, unknownFileNames, markUnknownFileNames, evidenceFileTexts };
