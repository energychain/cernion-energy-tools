'use strict';
// K6 (practice test): an UTILMD Abmeldung named its codes "Bedeutung ungeklärt" and read as
// "Gesamtbetrag ungeklärt; Zeitraum ungeklärt bis ungeklärt". The format's own code list resolves
// them; codes it does not name stay unresolved and are never guessed.
const adapter = require('../src/edifact-message-adapter');

// Synthetic interchange: sender, receiver, location and references are invented.
const UTILMD = [
  "UNA:+.? '",
  "UNB+UNOC:3+9900000000001:500+9900000000002:500+261130:2316+SYNREF1'",
  "UNH+SYNMSG1+UTILMD:D:11A:UN:S2.2'",
  "BGM+E02+SYNDOC1'",
  "DTM+137:202611302316?+00:303'",
  "NAD+MS+9900000000001::293'",
  "NAD+MR+9900000000002::293'",
  "IDE+24+SYNVORGANG1'",
  "DTM+93:202612312300?+00:303'",
  "STS+7++ZT5'",
  "STS+7++ZQ9'",
  "LOC+Z16+10000000001'",
  "UNT+11+SYNMSG1'",
  "UNZ+1+SYNREF1'",
].join('');

const ctx = (sources = []) => ({
  meta: {},
  call: jest.fn().mockResolvedValue({ success: true, data: { sources } }),
});

async function recordOf(text) {
  const parsed = adapter.parse(text, 'synthetic.txt');
  const call = ctx();
  const resolutions = await adapter.resolve(call, parsed.codes);
  return {
    call,
    record: {
      id: 'ds_synthetic',
      tenantId: 'synthetic',
      title: 'synthetic.txt · EDIFACT',
      version: 1,
      rowCount: parsed.rows.length,
      columns: [],
      quality: {},
      provenance: { person: 'Synthetic Person', at: '2026-12-26T00:00:00Z' },
      structured: { ...parsed, resolutions },
    },
    rows: parsed.rows,
  };
}

test('UTILMD codes resolve from the code list, per message type and STS code list', async () => {
  const { record, rows, call } = await recordOf(UTILMD);
  const byKey = Object.fromEntries(
    record.structured.resolutions.map((c) => [`${c.tag} ${c.value}`, c])
  );
  expect(byKey['BGM E02']).toMatchObject({ status: 'resolved', origin: 'catalog' });
  expect(byKey['STS ZT5'].sources[0].excerpt).toBe(
    'Transaktionsgrund: Ende wegen Kündigung durch Kunde/LFN'
  );
  expect(byKey['LOC Z16'].sources[0].excerpt).toBe('Marktlokation');
  expect(byKey['STS ZQ9'].status).toBe('unresolved');
  // Only the code the list does not name is looked up remotely.
  expect(call.call).toHaveBeenCalledTimes(1);
  expect(call.call.mock.calls[0][1].query).toBe('STS Qualifier ZQ9');

  const result = adapter.query({ rows: () => rows }, record, { question: 'Überblick' });
  expect(result.responseText).toContain(
    'Abmeldungen (BGM E02); Datum Vertragsende 2026-12-31T23:00+00 (DTM 93); Transaktionsgrund: Ende wegen Kündigung durch Kunde/LFN (STS ZT5); Marktlokation 10000000001 (LOC Z16); Lokationen 10000000001.'
  );
  expect(result.responseText).not.toContain('Gesamtbetrag ungeklärt');
  expect(result.responseText).toContain('Bedeutung ungeklärt: STS ZQ9.');
  expect(result.responseText).toMatch(/Codebedeutungen: BGM E02 Abmeldungen; .*NAD MS /u);
  expect(result.responseText).toContain('Quelle: BDEW, UTILMD Anwendungshandbuch Strom');
});

test('a code of another message type is not read with the UTILMD list', async () => {
  const invoic = UTILMD.replace('UTILMD:D:11A:UN:S2.2', 'INVOIC:D:06A:UN:2.8');
  const { record } = await recordOf(invoic);
  expect(record.structured.resolutions.every((c) => c.origin !== 'catalog')).toBe(true);
});

test('a message stored before the code list resolves its codes on a new delivery', async () => {
  const { record } = await recordOf(UTILMD);
  const stored = {
    ...record.structured,
    resolutions: record.structured.resolutions.map(({ tag, value }) => ({
      tag,
      value,
      status: 'unresolved',
      sources: [],
    })),
  };
  const refreshed = adapter.refreshResolutions(stored, UTILMD);
  expect(refreshed.find((c) => c.value === 'ZT5')).toMatchObject({ origin: 'catalog' });
  expect(refreshed.find((c) => c.value === 'ZQ9').status).toBe('unresolved');
  expect(adapter.refreshResolutions({ resolutions: refreshed }, UTILMD)).toBeNull();
});

// Colleague tone: the receipt of a file without findings says so in plain words.
test('the overview of a file without findings says so in plain language', async () => {
  const { record } = await recordOf(UTILMD);
  const text = adapter.overview(record);
  expect(text).toContain(
    'Formal ist die Datei in Ordnung: Aufbau, Pflichtsegmente und Summen passen.'
  );
  expect(text).not.toContain('implementierten Syntax-');
});
