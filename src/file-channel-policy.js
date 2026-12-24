'use strict';

const { Errors } = require('moleculer');
const { createHash, createHmac, timingSafeEqual } = require('node:crypto');
const { assertSensitivityAllowed } = require('./workbench-evidence');
const storeCapability = Symbol('file-channel-store');
const LINK_SECONDS = 7 * 24 * 60 * 60;
const TYPES = Object.freeze({
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  md: 'text/markdown',
  edi: 'application/edifact',
  edifact: 'application/edifact',
  eml: 'message/rfc822',
  // Screenshots and scans: read by the vision model into a transcript (operator decision).
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
});
// Types read as UTF-8 text; any other type needs its own reader.
const TEXT_EXTENSIONS = new Set(['csv', 'txt', 'md', 'eml', 'edi', 'edifact']);
// Spellings clients send for the same type; the stored type stays the canonical one.
const MIME_ALIASES = Object.freeze({ md: ['text/plain', 'text/x-markdown'] });
function fileError(message, status = 422, type = 'FILE_CHANNEL_INVALID') {
  throw new Errors.MoleculerClientError(message, status, type);
}
function fileSetting(name, fallback) {
  const value = Number(process.env[`CET_FILE_${name}`] || fallback);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid CET_FILE_${name}`);
  return value;
}
function signingKey() {
  const value = process.env.CET_FILE_SIGNING_KEY;
  if (!value || Buffer.byteLength(value) < 32) fileError('Dateikanal-Schlüssel fehlt.', 503);
  return value;
}
function fileId(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))
    fileError('Ungültige Dateireferenz.');
  return value;
}
function namespace(tenantId) {
  // Object-store namespace grammar; hashing avoids both delimiter and path ambiguities.
  return `files:${createHash('sha256').update(tenantId).digest('hex')}`;
}
function guardFileStore(ctx) {
  if (
    /^files(?:_audit)?:/.test(String(ctx.params.namespace || '')) &&
    ctx.meta.fileStoreCapability !== storeCapability
  )
    fileError('Dateien sind nur über den Dateikanal zugänglich.', 403);
}
// The declared image type must match the file's own signature.
function imageSignature(bytes, mimeType) {
  if (mimeType === 'image/png') return bytes.subarray(0, 8).equals(PNG_SIGNATURE);
  if (mimeType === 'image/jpeg') return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  return (
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  );
}
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function validateFile(input) {
  const { name, contentBase64, mimeType } = input;
  if (
    typeof name !== 'string' ||
    !name ||
    name.length > 200 ||
    /[\\/\x00-\x1f\x7f]/.test(name) ||
    name === '.' ||
    name === '..'
  )
    fileError('Dateiname darf keinen Pfad oder Steuerzeichen enthalten.');
  const extension = name.split('.').at(-1).toLowerCase();
  const allowed = (process.env.CET_FILE_ALLOWED_TYPES || Object.keys(TYPES).join(','))
    .split(',')
    .map((s) => s.trim());
  if (
    !TYPES[extension] ||
    !allowed.includes(extension) ||
    (mimeType &&
      mimeType !== TYPES[extension] &&
      !(MIME_ALIASES[extension] || []).includes(mimeType))
  )
    fileError(
      'Dateityp nicht erlaubt. Erlaubt: ' + allowed.filter((type) => TYPES[type]).join(', ')
    );
  const max = fileSetting('MAX_BYTES', 10 * 1024 * 1024);
  if (typeof contentBase64 !== 'string' || contentBase64.length > 4 * Math.ceil(max / 3))
    fileError(`Datei zu groß. Grenze: ${max} Bytes.`, 413, 'FILE_CHANNEL_LIMIT');
  if (contentBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(contentBase64))
    fileError('Ungültige Dateikodierung.');
  const bytes = Buffer.from(contentBase64, 'base64');
  if (!bytes.length || bytes.length > max)
    fileError(`Datei leer oder zu groß. Grenze: ${max} Bytes.`, 413, 'FILE_CHANNEL_LIMIT');
  if (extension === 'pdf' && bytes.subarray(0, 5).toString() !== '%PDF-')
    fileError('Ungültige PDF-Datei.');
  if (TYPES[extension]?.startsWith('image/') && !imageSignature(bytes, TYPES[extension]))
    fileError('Ungültige Bilddatei.');
  if (['docx', 'xlsx', 'pptx'].includes(extension))
    require('./file-channel-extract').validateOffice(bytes, extension);
  else if (TEXT_EXTENSIONS.has(extension)) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (_error) {
      fileError('Textdateien müssen UTF-8 sein.');
    }
    if (bytes.includes(0)) fileError('Binärdaten sind kein Textdokument.');
  }
  const sensitivityLevel = input.sensitivityLevel || 'tenant_internal';
  if (!['public', 'tenant_internal', 'restricted', 'highly_sensitive'].includes(sensitivityLevel))
    fileError('Ungültige Vertraulichkeitsstufe.');
  return {
    name,
    mimeType: TYPES[extension],
    extension,
    bytes,
    size: bytes.length,
    hash: createHash('sha256').update(bytes).digest('hex'),
    sensitivityLevel,
  };
}
function authorizeFile(p, file) {
  if (file.tenantId !== p.tenantId) fileError('Datei nicht zugänglich.', 403);
  assertSensitivityAllowed(file.sensitivityLevel, p.clearance);
  for (const level of file.requiredClearance || []) assertSensitivityAllowed(level, p.clearance);
  if (
    file.deletedAt ||
    (!file.projectId && !file.projectIds?.length && file.expiresAt <= Date.now())
  )
    fileError('Datei gelöscht oder Aufbewahrung abgelaufen.', 410);
}
function reference(file) {
  return {
    fileId: file.fileId,
    name: file.name,
    mimeType: file.mimeType,
    size: file.size,
    hash: file.hash,
    receivedAt: file.createdAt ? new Date(file.createdAt).toISOString() : null,
    channel: file.channel || null,
    declaredChannel: file.declaredChannel || null,
    source: file.source || (file.channel ? `Eingang über ${file.channel}` : null),
    sourceOrigin: file.sourceOrigin || (file.source ? 'declared' : 'channel'),
    sensitivityLevel: file.sensitivityLevel || null,
    sensitivitySource: file.sensitivitySource || null,
    sourceRef: file.sourceRef || null,
    originalReceivedAt: file.originalReceivedAt || null,
    processingStatus: file.processingStatus || null,
    clarification: file.clarification || [],
  };
}

// Channel of arrival: Open WebUI when the upload carries its identity, otherwise the API caller.
// Channels an original can arrive through (RFP FR-INT-001/002). A declared channel outside this
// list is not silently replaced: the intake record sends it to clarification.
const INTAKE_CHANNELS = new Set([
  'open-webui',
  'api',
  'mcp',
  'webhook',
  'email',
  'form',
  'dms',
  'portal',
  'scan',
]);
function intakeChannel(input = {}) {
  if (INTAKE_CHANNELS.has(input.channel)) return input.channel;
  return input.openWebuiUserId || input.openWebuiOrgId ? 'open-webui' : 'api';
}
const knownChannel = (channel) => INTAKE_CHANNELS.has(channel);

// Processing state of an extracted original: fully read, partly read (scanned pages or images
// whose content could not be read stay marked), or no readable text.
function processingStatus(document = {}) {
  const text = String(document.text || '');
  if (!text.trim()) return 'unreadable';
  return /Inhalt nicht gelesen|konnte gerade nicht gelesen werden/u.test(text)
    ? 'partially_readable'
    : 'extracted';
}
function signDownload(file, now = Date.now()) {
  const expires = Math.floor(now / 1000) + LINK_SECONDS;
  const payload = Buffer.from(
    JSON.stringify({ fileId: file.fileId, tenantId: file.tenantId, expires, version: file.version })
  ).toString('base64url');
  return {
    ticket: payload + '.' + createHmac('sha256', signingKey()).update(payload).digest('base64url'),
    expiresAt: new Date(expires * 1000).toISOString(),
  };
}
function verifyDownload(ticket, p, file, now = Date.now()) {
  if (typeof ticket !== 'string' || ticket.length > 2048)
    fileError('Ungültiger Download-Link.', 403);
  const [payload, signature, extra] = ticket.split('.');
  const expected = createHmac('sha256', signingKey())
    .update(payload || '')
    .digest();
  const actual = Buffer.from(signature || '', 'base64url');
  if (extra || actual.length !== expected.length || !timingSafeEqual(actual, expected))
    fileError('Ungültiger Download-Link.', 403);
  let value;
  try {
    value = JSON.parse(Buffer.from(payload, 'base64url').toString());
  } catch (_error) {
    fileError('Ungültiger Download-Link.', 403);
  }
  if (
    value.tenantId !== p.tenantId ||
    value.fileId !== file.fileId ||
    value.version !== file.version ||
    !Number.isSafeInteger(value.expires) ||
    value.expires <= now / 1000 ||
    value.expires > now / 1000 + LINK_SECONDS
  )
    fileError('Download-Link abgelaufen oder nicht zugänglich.', 403);
  authorizeFile(p, file);
}
module.exports = {
  intakeChannel,
  knownChannel,
  processingStatus,
  TYPES,
  TEXT_EXTENSIONS,
  LINK_SECONDS,
  storeCapability,
  fileError,
  fileSetting,
  fileId,
  namespace,
  guardFileStore,
  validateFile,
  authorizeFile,
  reference,
  signDownload,
  verifyDownload,
};
