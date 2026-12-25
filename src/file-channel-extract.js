'use strict';

const { inflateRawSync } = require('node:zlib');
const { fileError, fileSetting, TEXT_EXTENSIONS, TYPES } = require('./file-channel-policy');
const { assertArchiveEntry } = require('./archive-entry-policy');
// Inspect the central directory before allocating expanded data. ZIP64, encrypted files,
// macros, external relationships and traversal entries are deliberately rejected.
function officeEntries(bytes) {
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--)
    if (
      bytes.readUInt32LE(i) === 0x06054b50 &&
      i + 22 + bytes.readUInt16LE(i + 20) === bytes.length
    ) {
      end = i;
      break;
    }
  if (end < 0) fileError('Ungültige Office-Datei.');
  const count = bytes.readUInt16LE(end + 10);
  let offset = bytes.readUInt32LE(end + 16),
    total = 0;
  const entries = new Map();
  const budget = fileSetting('MAX_EXPANDED_BYTES', 32 * 1024 * 1024);
  if (count > 2048 || bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6))
    fileError('Office-Archiv nicht unterstützt.');
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50)
      fileError('Ungültiges Office-Archiv.');
    const { name, data, next } = officeEntry(bytes, offset, end, budget - total);
    total += data.length;
    if (total > budget || entries.has(name))
      fileError(
        'Office-Datei überschreitet das Entpackbudget oder enthält doppelte Einträge.',
        413
      );
    entries.set(name, data);
    offset = next;
  }
  return entries;
}
function officeEntry(bytes, offset, end, budget) {
  const flags = bytes.readUInt16LE(offset + 8),
    method = bytes.readUInt16LE(offset + 10);
  const compressed = bytes.readUInt32LE(offset + 20),
    expanded = bytes.readUInt32LE(offset + 24);
  const nameLength = bytes.readUInt16LE(offset + 28),
    extraLength = bytes.readUInt16LE(offset + 30),
    commentLength = bytes.readUInt16LE(offset + 32);
  const next = offset + 46 + nameLength + extraLength + commentLength;
  const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
  if (next > end) fileError('Unsicheres Office-Archiv.');
  assertArchiveEntry({ name, flags, method }, { office: true });
  if (expanded > budget || compressed > bytes.length)
    fileError('Office-Datei überschreitet das Entpackbudget.', 413, 'FILE_CHANNEL_LIMIT');
  const local = bytes.readUInt32LE(offset + 42);
  if (local + 30 > offset || bytes.readUInt32LE(local) !== 0x04034b50)
    fileError('Ungültiger Office-Eintrag.');
  const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
  if (start + compressed > offset) fileError('Ungültiger Office-Eintrag.');
  let data;
  try {
    data =
      method === 0
        ? bytes.subarray(start, start + compressed)
        : inflateRawSync(bytes.subarray(start, start + compressed), {
            maxOutputLength: Math.max(1, expanded),
          });
  } catch (_error) {
    fileError('Beschädigte Office-Datei.');
  }
  if (data.length !== expanded) fileError('Ungültige Office-Eintragsgröße.');
  if (name.endsWith('.rels') && /TargetMode\s*=\s*["']External["']/i.test(data.toString()))
    fileError('Externe Office-Verknüpfungen sind nicht erlaubt.');
  if (
    name.endsWith('.xml') &&
    /<!DOCTYPE|<!ENTITY|<Override\b[^>]*macroEnabled/i.test(data.toString())
  )
    fileError('Unsichere Office-XML-Inhalte.');
  return { name, data, next };
}
function validateOffice(bytes, extension) {
  const entries = officeEntries(bytes);
  const required = {
    xlsx: 'xl/workbook.xml',
    docx: 'word/document.xml',
    pptx: 'ppt/presentation.xml',
  }[extension];
  if (!entries.has('[Content_Types].xml') || !entries.has(required))
    fileError('Dateityp und Inhalt stimmen nicht überein.');
  return entries;
}
function xmlText(xml) {
  // Parse tag boundaries once instead of repeatedly deleting patterns. Literal nested
  // '<' and unclosed tags are malformed XML and fail closed.
  const text = [];
  let start = 0;
  while (start < xml.length) {
    const open = xml.indexOf('<', start);
    if (open < 0) {
      text.push(xml.slice(start));
      break;
    }
    text.push(xml.slice(start, open));
    const close = xml.indexOf('>', open + 1);
    if (close < 0) fileError('Beschädigtes Office-XML.');
    const tag = xml.slice(open + 1, close);
    if (tag.includes('<')) fileError('Beschädigtes Office-XML.');
    if (tag === '/w:p' || tag === '/a:p') text.push('\n');
    start = close + 1;
  }
  return text
    .join('')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}
function createPdfParser(options) {
  const { PDFParse } = require('pdf-parse');
  return new PDFParse(options);
}
// A screenshot becomes its transcript, marked as such; an unreadable image says so instead of
// failing the turn.
async function imageTranscript(file, bytes) {
  try {
    const { text } = await require('./image-understanding').transcribeImage(
      { data: bytes, mimeType: file.mimeType, fileName: file.name },
      { tenantId: file.tenantId }
    );
    return `Bildabschrift von „${file.name}“ (Screenshot, maschinell gelesen):\n\n${text}`;
  } catch (_error) {
    return `Bild „${file.name}“: Der Bildinhalt konnte gerade nicht gelesen werden.`;
  }
}
// A scanned page has no text layer; it is rendered and read like a screenshot, so a scan is
// evidence instead of an empty document (bounded number of pages per file).
const MAX_SCANNED_PAGES = 10;
async function scannedPages(parser, file, numbers) {
  const read = numbers.slice(0, MAX_SCANNED_PAGES);
  const shots = await parser.getScreenshot({ partial: read, scale: 2 });
  const transcripts = await Promise.all(
    (shots.pages || []).map((page) =>
      require('./image-understanding')
        .transcribeImage(
          { data: Buffer.from(page.data), mimeType: 'image/png', fileName: `${file.name}.png` },
          { tenantId: file.tenantId }
        )
        .then(({ text }) => [page.pageNumber, text])
        // An unreadable page stays without transcript; the text says so instead of failing.
        .catch(() => [page.pageNumber, ''])
    )
  );
  return new Map(transcripts);
}
async function pdfText(file, bytes) {
  const parser = createPdfParser({ data: bytes });
  try {
    const result = await parser.getText();
    const pages = result.pages || [];
    const scanned = pages.filter((page) => !String(page.text || '').trim()).map((page) => page.num);
    if (!scanned.length) return result.text;
    const read = await scannedPages(parser, file, scanned);
    return pages
      .map((page) => {
        if (String(page.text || '').trim()) return `Seite ${page.num}\n${page.text}`;
        const transcript = read.get(page.num);
        return transcript
          ? `Seite ${page.num} (Scan, maschinell gelesen)\n${transcript}`
          : `Seite ${page.num}: gescannte Seite, Inhalt nicht gelesen.`;
      })
      .join('\n\n');
  } finally {
    await parser.destroy();
  }
}
// A stored original of a type no reader handles (RFP FR-INT-005): named with its type, so the turn
// sends it to the clarification path with a specific reason instead of reading bytes as text.
const READER_EXTENSIONS = new Set(['xlsx', 'docx', 'pptx', 'pdf']);
function extensionOf(file) {
  const named = String(file.name || '').includes('.')
    ? String(file.name).split('.').at(-1).toLowerCase()
    : '';
  return String(file.extension || named).toLowerCase();
}
// The reason a file type is not processed, or '' when CET reads it (also for files whose text
// another client already extracted, src/workbench-document-knowledge.js).
function unhandledTypeReason(file, extension = extensionOf(file)) {
  if (String(file.mimeType || '').startsWith('image/')) return '';
  if (READER_EXTENSIONS.has(extension) || TEXT_EXTENSIONS.has(extension) || TYPES[extension])
    return '';
  const type = extension ? `„.${extension}“` : 'ohne Endung';
  return `Dateityp ${type} wird nicht verarbeitet. Bitte in einem lesbaren Format senden (${Object.keys(TYPES).join(', ')}).`;
}
function assertReadableType(file, extension) {
  const reason = unhandledTypeReason(file, extension);
  if (reason) fileError(reason);
}
async function extractOriginal(file) {
  const bytes = Buffer.from(file.contentBase64, 'base64');
  assertReadableType(file, extensionOf(file));
  let text;
  if (file.extension === 'xlsx') {
    validateOffice(bytes, 'xlsx');
    const XLSX = require('xlsx');
    const workbook = XLSX.read(bytes, { type: 'buffer', cellFormula: true, raw: true });
    text = workbook.SheetNames.map((name) => {
      const sheet = workbook.Sheets[name];
      const range = XLSX.utils.decode_range(sheet['!ref'] || 'A1');
      if (
        range.e.r - range.s.r > fileSetting('MAX_SHEET_ROWS', 50000) ||
        range.e.c - range.s.c > 127
      )
        fileError('Tabellenblatt überschreitet die Zeilen- oder Spaltengrenze.', 413);
      const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null });
      // Cached formula results are deterministic; never invent or evaluate missing results.
      for (const [address, cell] of Object.entries(sheet))
        if (!address.startsWith('!') && cell.f && cell.v == null)
          fileError(
            'Formelergebnis fehlt. Bitte die Datei in einer Tabellenanwendung neu berechnen und speichern.'
          );
      const csv = matrix
        .map((row) =>
          row.map((cell) => '"' + String(cell ?? '').replace(/"/g, '""') + '"').join(',')
        )
        .join('\n');
      return `Sheet: ${name}\n${csv}`;
    }).join('\n\n');
  } else if (['docx', 'pptx'].includes(file.extension)) {
    const entries = validateOffice(bytes, file.extension);
    text = [...entries]
      .filter(([name]) =>
        file.extension === 'docx'
          ? name === 'word/document.xml'
          : /^ppt\/slides\/slide\d+\.xml$/.test(name)
      )
      .sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))
      .map(
        ([name, data]) =>
          `${file.extension === 'pptx' ? `\n# ${name}\n` : ''}${xmlText(data.toString('utf8'))}`
      )
      .join('\n');
  } else if (file.extension === 'pdf') {
    text = await pdfText(file, bytes);
  } else if (/^image\//u.test(String(file.mimeType || ''))) {
    text = await imageTranscript(file, bytes);
  } else text = bytes.toString('utf8');
  if (!text?.trim())
    fileError(
      'Die Originaldatei enthält keinen lesbaren Text. Bitte aktiviere OCR in Open WebUI und lade sie erneut hoch.'
    );
  const max = Number(process.env.WORKBENCH_DOCUMENT_MAX_CHARS || 4000000);
  if (text.length > max) fileError('Extrahiertes Dokument überschreitet das Textbudget.', 413);
  return {
    name: file.name,
    id: file.fileId,
    text,
    original: {
      fileId: file.fileId,
      hash: file.hash,
      size: file.size,
      mimeType: file.mimeType,
      expiresAt: file.expiresAt,
      requiredClearance: file.requiredClearance || [],
      // Intake record (RFP FR-INT-002), carried with the document into case and export.
      channel: file.channel || null,
      receivedAt: file.createdAt ? new Date(file.createdAt).toISOString() : null,
      sourceRef: file.sourceRef || null,
      originalReceivedAt: file.originalReceivedAt || null,
      sensitivityLevel: file.sensitivityLevel || null,
      processingStatus: file.processingStatus || null,
    },
    sensitivityLevel: file.sensitivityLevel,
  };
}
module.exports = {
  officeEntries,
  validateOffice,
  extractOriginal,
  createPdfParser,
  unhandledTypeReason,
};
