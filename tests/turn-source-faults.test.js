'use strict';

const {
  correlationReference,
  sourceFaults,
  sourceFaultNote,
  sourceLabel,
} = require('../src/turn-source-faults');

describe('turn source faults', () => {
  const sources = [
    { name: 'knowledge-rag', status: 'available', hitCount: 3 },
    { name: 'willi-mako', status: 'timeout', hitCount: 0 },
    { name: 'datapoint', status: 'skipped', hitCount: 0 },
    { name: 'knowledge-gateway', status: 'unavailable', hitCount: 0 },
    { name: 'knowledge-gateway', status: 'unavailable', hitCount: 0 },
  ];

  it('lists only failed sources, once each', () => {
    expect(sourceFaults(sources)).toEqual([
      { name: 'willi-mako', status: 'timeout' },
      { name: 'knowledge-gateway', status: 'unavailable' },
    ]);
  });

  it('names the failed sources and a reference, without content', () => {
    const note = sourceFaultNote(sources, { requestId: 'req-12345678' });
    expect(note.correlationId).toBe('req-12345678');
    expect(note.text).toContain('Marktkommunikationswissen (Zeitbudget überschritten)');
    expect(note.text).toContain('Unternehmenswissen (nicht erreichbar)');
    expect(note.text).toContain('Referenz req-12345678');
  });

  it('creates a reference when the request id is unusable', () => {
    const note = sourceFaultNote(sources, { requestId: 'bad id' });
    expect(note.correlationId).toMatch(/^[0-9a-f-]{36}$/u);
  });

  it('names an unknown source generically, never by its internal id', () => {
    const note = sourceFaultNote([{ name: 'op-internal-read-7', status: 'unavailable' }], {
      requestId: 'req-12345678',
    });
    expect(note.text).toContain('eine weitere Quelle (nicht erreichbar)');
    expect(note.text).not.toContain('op-internal-read-7');
    expect(sourceLabel('tenant-memory')).toBe('Tenant-Gedächtnis');
    expect(sourceLabel('constructor')).toBe('eine weitere Quelle');
  });

  it('keeps a well-formed reference and replaces an unusable one', () => {
    expect(correlationReference('req-12345678')).toBe('req-12345678');
    expect(correlationReference('bad id')).toMatch(/^[0-9a-f-]{36}$/u);
  });

  it('stays silent when every source answered or was skipped', () => {
    expect(sourceFaultNote(sources.slice(0, 1).concat(sources[2]))).toBeNull();
    expect(sourceFaultNote(undefined)).toBeNull();
  });
});

describe('source names', () => {
  it("names CET's own record sources in German and never shows an internal identifier", () => {
    const note = sourceFaultNote(
      [
        { source: 'tenant-memory', status: 'timeout' },
        { source: 'cases', status: 'unavailable' },
        { source: 'documents', status: 'unavailable' },
        { source: 'internal-x', status: 'timeout' },
      ],
      { requestId: 'req-12345678' }
    );
    expect(note.text).toContain('Tenant-Gedächtnis (Zeitbudget überschritten)');
    expect(note.text).toContain('Fälle (nicht erreichbar)');
    expect(note.text).toContain('Dokumente (nicht erreichbar)');
    expect(note.text).toContain('eine weitere Quelle (Zeitbudget überschritten)');
    expect(note.text).not.toMatch(/tenant-memory|internal-x|\bcases\b|\bdocuments\b/u);
  });
});
