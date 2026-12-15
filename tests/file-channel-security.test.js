'use strict';
const path = require('node:path');
const { createCaseBroker, auth } = require('./helpers/case-linking-broker');
const { syntheticWorkbook } = require('./helpers/file-channel-fixtures');
const {
  authorizeFile,
  validateFile,
  signDownload,
  verifyDownload,
  namespace,
  storeCapability,
} = require('../src/file-channel-policy');
const { extractOriginal } = require('../src/file-channel-extract');
const XLSX = require('xlsx');

function syntheticOffice(extension, extra = {}) {
  const cfb = XLSX.CFB.utils.cfb_new();
  const parts = {
    '[Content_Types].xml': '<Types/>',
    ...(extension === 'docx'
      ? {
          'word/document.xml':
            '<w:document><w:p><w:t>SYNTHETIC-PRIVATE-790</w:t></w:p></w:document>',
        }
      : {
          'ppt/presentation.xml': '<p:presentation/>',
          'ppt/slides/slide1.xml': '<a:p><a:t>SYNTHETIC-PRIVATE-790</a:t></a:p>',
        }),
    ...extra,
  };
  for (const [name, text] of Object.entries(parts))
    XLSX.CFB.utils.cfb_add(cfb, name, Buffer.from(text));
  return XLSX.CFB.write(cfb, { type: 'buffer', fileType: 'zip' });
}
function original(name, bytes) {
  return { name, contentBase64: bytes.toString('base64') };
}

test('Office type validation, traversal, expanded budget, embedded/external content, valid DOCX/PPTX extraction', async () => {
  for (const extension of ['docx', 'pptx']) {
    const bytes = syntheticOffice(extension);
    const file = {
      ...validateFile(original('Synthetic.' + extension, bytes)),
      contentBase64: bytes.toString('base64'),
      fileId: 'a'.repeat(64),
    };
    expect((await extractOriginal(file)).text).toContain('SYNTHETIC-PRIVATE-790');
  }
  const zip = syntheticWorkbook();
  expect(() => validateFile(original('Wrong.docx', zip))).toThrow('Dateityp und Inhalt');
  for (const extra of [
    { '../escape.xml': 'Synthetic' },
    { 'word/vbaProject.bin': 'Synthetic' },
    { 'word/embeddings/file.bin': 'Synthetic' },
    {
      'word/_rels/document.xml.rels':
        '<Relationship TargetMode="External" Target="https://example.invalid"/>',
    },
    { 'word/evil.xml': '<!DOCTYPE text [<!ENTITY a "Synthetic">]><text>&a;</text>' },
  ])
    expect(() =>
      validateFile(original('Synthetic.docx', syntheticOffice('docx', extra)))
    ).toThrow();
  const previous = process.env.CET_FILE_MAX_EXPANDED_BYTES;
  process.env.CET_FILE_MAX_EXPANDED_BYTES = '5';
  try {
    expect(() => validateFile(original('Synthetic.xlsx', zip))).toThrow('Entpackbudget');
  } finally {
    if (previous == null) delete process.env.CET_FILE_MAX_EXPANDED_BYTES;
    else process.env.CET_FILE_MAX_EXPANDED_BYTES = previous;
  }
});

test('signed links require the live tenant, version, all clearances and expiry, independently of link possession', () => {
  const previous = process.env.CET_FILE_SIGNING_KEY;
  process.env.CET_FILE_SIGNING_KEY = 'synthetic-key-for-790-security-test-only';
  try {
    const file = {
      fileId: 'a'.repeat(64),
      tenantId: 'tenant-a',
      version: 'synthetic-version',
      sensitivityLevel: 'highly_sensitive',
      requiredClearance: ['restricted'],
      expiresAt: Date.now() + 30 * 86400000,
    };
    const p = { tenantId: 'tenant-a', clearance: ['restricted', 'highly_sensitive'] };
    const signed = signDownload(file);
    expect(new Date(signed.expiresAt).getTime() - Date.now()).toBeGreaterThan(7 * 86400000 - 1100);
    expect(() => verifyDownload(signed.ticket, p, file)).not.toThrow();
    expect(() => verifyDownload(signed.ticket, { ...p, tenantId: 'foreign' }, file)).toThrow();
    expect(() =>
      verifyDownload(signed.ticket, { ...p, clearance: ['highly_sensitive'] }, file)
    ).toThrow();
    expect(() => verifyDownload(signed.ticket, p, { ...file, version: 'new' })).toThrow();
    expect(() => verifyDownload(signed.ticket + 'x', p, file)).toThrow();
    expect(() => verifyDownload(signed.ticket, p, file, Date.now() + 8 * 86400000)).toThrow();
    expect(() => authorizeFile(p, { ...file, expiresAt: Date.now() - 1 })).toThrow();
  } finally {
    if (previous == null) delete process.env.CET_FILE_SIGNING_KEY;
    else process.env.CET_FILE_SIGNING_KEY = previous;
  }
});

test('scanner fail-closed, retention purge, expired deletion, and no content in logs or audit', async () => {
  const app = await createCaseBroker();
  const Store = require('../services/object-store.service');
  const File = require('../services/files.service');
  app.broker.createService({ ...Store, settings: { dbPath: path.join(app.dir, 'objects') } });
  const files = app.broker.createService({
    ...File,
    settings: { scanAction: 'synthetic-scanner.scan' },
  });
  let verdict = { clean: false };
  app.broker.createService({
    name: 'synthetic-scanner',
    actions: {
      scan: () => {
        if (verdict instanceof Error) throw verdict;
        return verdict;
      },
    },
  });
  const meta = auth();
  const input = original('Synthetic.txt', Buffer.from('SYNTHETIC-PRIVATE-790'));
  try {
    await app.broker.start();
    await expect(app.broker.call('files.upload', input, { meta })).rejects.toMatchObject({
      type: 'FILE_SCAN_REJECTED',
    });
    verdict = new Error('SYNTHETIC-PRIVATE-790');
    await expect(app.broker.call('files.upload', input, { meta })).rejects.toMatchObject({
      type: 'FILE_SCAN_UNAVAILABLE',
      message: 'Virenscan nicht verfügbar. Datei nicht gespeichert.',
    });
    const before = await app.broker.call(
      'object-store.query',
      { namespace: namespace('tenant-a') },
      { meta: { fileStoreCapability: storeCapability } }
    );
    expect(before.docs).toEqual([]);
    verdict = { clean: true };
    const ref = await app.broker.call('files.upload', input, { meta });
    const stored = await app.broker.call(
      'object-store.get',
      { namespace: namespace('tenant-a'), key: ref.fileId },
      { meta: { fileStoreCapability: storeCapability } }
    );
    await app.broker.call(
      'object-store.put',
      {
        namespace: namespace('tenant-a'),
        key: ref.fileId,
        payload: { ...stored.payload, expiresAt: Date.now() - 1 },
      },
      { meta: { fileStoreCapability: storeCapability } }
    );
    expect(await app.broker.call('files.purge', {}, { meta })).toEqual({ removed: 1 });
    expect(await app.broker.call('files.purge', {}, { meta })).toEqual({ removed: 0 });
    await expect(
      files.readFile(
        { call: (name, input, opts) => app.broker.call(name, input, opts), meta },
        { tenantId: 'tenant-a', clearance: [] },
        ref.fileId
      )
    ).rejects.toMatchObject({ code: 404 });
    const audit = await app.broker.call(
      'object-store.query',
      { namespace: namespace('tenant-a').replace('files:', 'files_audit:') },
      { meta: { fileStoreCapability: storeCapability } }
    );
    expect(audit.docs.some((entry) => entry.payload.operation === 'retention')).toBe(true);
    expect(JSON.stringify(audit)).not.toContain('SYNTHETIC-PRIVATE-790');
    for (const method of ['log', 'info', 'error', 'warn'])
      expect(JSON.stringify(console[method].mock?.calls || [])).not.toContain(
        'SYNTHETIC-PRIVATE-790'
      );
  } finally {
    await app.cleanup();
  }
});

test('valid multi-megabyte base64 remains below the configured budget without regex-stack failure', () => {
  const bytes = Buffer.alloc(5 * 1024 * 1024, 120);
  const file = validateFile(original('Synthetic.txt', bytes));
  expect(file.bytes.equals(bytes)).toBe(true);
  expect(file.size).toBe(bytes.length);
  for (const encoded of ['A===', 'AAAA!', 'AA=A', 'AAA'])
    expect(() => validateFile({ name: 'Synthetic.txt', contentBase64: encoded })).toThrow(
      'Dateikodierung'
    );
});

test('Office text extraction rejects nested and unterminated tags before document use', async () => {
  for (const xml of ['<w:document><<script>synthetic</w:document>', '<w:document><w:t']) {
    const bytes = syntheticOffice('docx', { 'word/document.xml': xml });
    const file = {
      ...validateFile(original('Synthetic.docx', bytes)),
      contentBase64: bytes.toString('base64'),
      fileId: 'a'.repeat(64),
    };
    await expect(extractOriginal(file)).rejects.toThrow('Beschädigtes Office-XML');
  }
});

test('Markdown is a UTF-8 text document in the file channel', async () => {
  const bytes = Buffer.from('# Synthetische Notiz\n\n- Punkt A\n');
  const checked = validateFile(original('Notiz.md', bytes));
  expect(checked).toMatchObject({ extension: 'md', mimeType: 'text/markdown' });
  const file = { ...checked, contentBase64: bytes.toString('base64'), fileId: 'b'.repeat(64) };
  expect((await extractOriginal(file)).text).toContain('Punkt A');
  expect(() => validateFile(original('Binär.md', Buffer.from([0x23, 0x00, 0x41])))).toThrow(
    'Binärdaten'
  );
});

// RFP FR-INT-002: each intake names channel, receipt time, sensitivity and processing status.
describe('intake record', () => {
  const policy = require('../src/file-channel-policy');
  test('channel, receipt time and processing status', () => {
    expect(policy.intakeChannel({ openWebuiUserId: 'u' })).toBe('open-webui');
    expect(policy.intakeChannel({})).toBe('api');
    expect(policy.intakeChannel({ channel: 'mcp' })).toBe('mcp');
    expect(policy.intakeChannel({ channel: 'fax' })).toBe('api');
    const ref = policy.reference({
      fileId: 'f',
      name: 'a.pdf',
      hash: 'h',
      createdAt: Date.UTC(2026, 0, 1),
      channel: 'open-webui',
      sensitivityLevel: 'tenant_internal',
    });
    expect(ref).toMatchObject({
      receivedAt: '2026-01-01T00:00:00.000Z',
      channel: 'open-webui',
      sensitivityLevel: 'tenant_internal',
    });
    expect(policy.processingStatus({ text: 'Inhalt' })).toBe('extracted');
    expect(
      policy.processingStatus({ text: 'Seite 2: gescannte Seite, Inhalt nicht gelesen.' })
    ).toBe('partially_readable');
    expect(policy.processingStatus({ text: '' })).toBe('unreadable');
  });
});

test('intake record: released channels, zoned receipt time, original reference, clarification (FR-INT-001/002/007)', async () => {
  const app = await createCaseBroker();
  const Store = require('../services/object-store.service');
  app.broker.createService({ ...Store, settings: { dbPath: path.join(app.dir, 'objects') } });
  app.broker.createService(require('../services/files.service'));
  const env = { ...process.env };
  process.env.CET_INTAKE_CHANNELS = JSON.stringify({ 'tenant-a': ['open-webui'] });
  process.env.CET_INTAKE_STRICT_TENANTS = 'tenant-a';
  const meta = auth();
  const upload = (name, extra) =>
    app.broker.call('files.upload', { ...original(name, Buffer.from(name)), ...extra }, { meta });
  try {
    await app.broker.start();
    await expect(upload('Api.txt', {})).rejects.toMatchObject({ code: 403 });
    const audit = await app.broker.call(
      'object-store.query',
      { namespace: namespace('tenant-a').replace('files:', 'files_audit:') },
      { meta: { fileStoreCapability: storeCapability } }
    );
    expect(JSON.stringify(audit.docs)).toContain('upload:api');
    const valid = await upload('Mail.txt', {
      channel: 'open-webui',
      sourceRef: 'synthetic-message-1',
      receivedAt: '2026-12-01T08:15:00+01:00',
      sensitivityLevel: 'tenant_internal',
    });
    expect(valid).toMatchObject({
      channel: 'open-webui',
      sourceRef: 'synthetic-message-1',
      originalReceivedAt: '2026-12-01T07:15:00.000Z',
      sensitivitySource: 'declared',
      processingStatus: 'received',
      clarification: [],
    });
    const unclear = await upload('Scan.txt', {
      channel: 'open-webui',
      sourceRef: ' ',
      receivedAt: '2026-12-01T08:15:00',
    });
    expect(unclear.processingStatus).toBe('clarification');
    expect(unclear.clarification.map((row) => row.field)).toEqual([
      'sourceRef',
      'receivedAt',
      'sensitivityLevel',
    ]);
    const read = await app.broker.call('files.read', { fileId: unclear.fileId }, { meta });
    expect(read.reference.processingStatus).toBe('clarification');
    // A declared channel CET does not know is not replaced by another one silently.
    const { intakeRecord } = require('../src/file-intake-record');
    expect(intakeRecord('tenant-x', { channel: 'telefax' }, {}).clarification).toEqual([
      { field: 'channel', reason: 'Eingangskanal ist nicht bekannt.' },
    ]);
    expect(intakeRecord('tenant-x', { channel: 'email' }, {}).clarification).toEqual([]);
    // The declared channel and the source stay visible (UAT INT-002 rerun 2026-12-15).
    expect(intakeRecord('tenant-x', { channel: 'telefax' }, {})).toMatchObject({
      declaredChannel: 'telefax',
      source: null,
      sourceOrigin: 'channel',
    });
    expect(
      intakeRecord('tenant-x', { channel: 'email', source: 'Synthetischer Absender' }, {})
    ).toMatchObject({
      declaredChannel: null,
      source: 'Synthetischer Absender',
      sourceOrigin: 'declared',
    });
    expect(read.reference).toMatchObject({
      source: 'Eingang über open-webui',
      sourceOrigin: 'channel',
    });
  } finally {
    process.env = env;
    await app.cleanup();
  }
});
