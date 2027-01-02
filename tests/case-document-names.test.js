'use strict';

// Gate G3 T4: a supplier listed only in a contract register reached the reply, because the
// understanding did not name it. The case documents' structure names it (synthetic data only).
const XLSX = require('xlsx');
const { extractOriginal } = require('../src/file-channel-extract');
const { readDocumentNames, cellName } = require('../src/case-document-names');
const caseState = require('../src/case-state');

async function workbook(name, header, rows) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([header, ...rows]), 'Sheet1');
  const contentBase64 = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }).toString('base64');
  const out = await extractOriginal({ name, extension: 'xlsx', contentBase64 });
  return { name, text: typeof out === 'string' ? out : out.text };
}

const OWN = '9900000000003';
const register = () =>
  workbook(
    'Vertragsregister.xlsx',
    ['Gültig', 'Vertragsnummer', 'Anschlussnutzer', 'Vertragspartner', 'Zeitraum', 'Netzbetreiber'],
    [
      [
        'Ja',
        '45107',
        '21356 - Muster, Beispielweg 1, 12345 Musterstadt',
        '12611 - Musterfeld Energie GmbH',
        '01.01.2026 - 30.09.2026',
        'Eigene Netz GmbH',
      ],
      [
        'Ja',
        '45290',
        '21356 - Muster, Beispielweg 1, 12345 Musterstadt',
        '12702 - Nordhafen Vertrieb GmbH',
        '01.10.2026 - Offen',
        'Eigene Netz GmbH',
      ],
    ]
  );
const messages = () =>
  workbook(
    'Nachrichten.xlsx',
    ['Absender', 'Empfänger', 'Referenz', 'Status'],
    [
      ['Nordhafen Vertrieb GmbH (9900000000027)', `Eigene Netz GmbH (${OWN})`, 'REF1', 'Verworfen'],
      [`Eigene Netz GmbH (${OWN})`, 'Nordhafen Vertrieb GmbH (9900000000027)', 'REF2', 'Versand'],
    ]
  );

test('cell formats: a name with its identifier, a numbered name, a plain value', () => {
  expect(cellName('Nordhafen Vertrieb GmbH (9900000000027)')).toEqual({
    name: 'Nordhafen Vertrieb GmbH',
    identifier: '9900000000027',
  });
  expect(cellName('12611 - Musterfeld Energie GmbH')).toEqual({
    name: 'Musterfeld Energie GmbH',
    identifier: '',
  });
  expect(cellName('9900000000027')).toEqual({ name: '', identifier: '9900000000027' });
  expect(cellName('Verworfen')).toEqual({ name: 'Verworfen', identifier: '' });
});

test('the unlisted supplier of a contract register is restricted, the recipient and own are not', async () => {
  const documents = [await register(), await messages()];
  const read = readDocumentNames(documents, {
    recipient: 'Nordhafen Vertrieb',
    own: { identifiers: [OWN], names: [] },
  });
  expect(read.names).toEqual(
    expect.arrayContaining(['Nordhafen Vertrieb GmbH', 'Musterfeld Energie GmbH'])
  );
  expect(read.ownNames).toEqual(['Eigene Netz GmbH']);
  // The column of the end customer overlaps with no known organisation.
  expect(read.names.join('|')).not.toMatch(/Musterstadt/u);
  // Through the case: the understanding named no party at all.
  let state = caseState.keepDisclosure(caseState.createCaseState(), { participants: [] }, read);
  state = caseState.keepDisclosure(state, {
    disclosure: { external: true, recipient: 'Nordhafen Vertrieb', restricted: [] },
  });
  const disclosure = caseState.withCaseDisclosure({}, state, {
    identifiers: [OWN],
    names: [],
  }).caseDisclosure;
  expect(disclosure.restricted).toEqual(['Musterfeld Energie GmbH']);
  expect(disclosure.own.names).toContain('Eigene Netz GmbH');
});

test('without a configured own organisation the addressee of the case messages stands for it', async () => {
  const documents = [await register(), await messages()];
  const addresses = [{ from: '9900000000027', to: OWN }];
  const read = readDocumentNames(documents, {
    recipient: '',
    own: { identifiers: caseState.addressedOwn(addresses), names: [] },
    identifiers: [OWN, '9900000000027'],
  });
  let state = caseState.keepDisclosure(
    caseState.createCaseState(),
    { participants: [] },
    { addresses, ...read }
  );
  state = caseState.keepDisclosure(state, {
    disclosure: { external: true, recipient: 'Nordhafen Vertrieb', restricted: [] },
  });
  const disclosure = caseState.withCaseDisclosure({}, state).caseDisclosure;
  expect(disclosure.restricted).toEqual(['Musterfeld Energie GmbH']);
  expect(disclosure.own.names).toContain('Eigene Netz GmbH');
});

test('an identifier column names the organisations of the one column that goes with it', async () => {
  const doc = await workbook(
    'Partner.xlsx',
    ['Kennung', 'Bezeichnung', 'Status'],
    [
      ['9900000000027', 'Nordhafen Vertrieb GmbH', 'aktiv'],
      ['9900000000010', 'Musterfeld Energie GmbH', 'aktiv'],
      ['9900000000010', 'Musterfeld Energie GmbH', 'inaktiv'],
    ]
  );
  expect(readDocumentNames([doc], {}).names).toEqual([
    'Nordhafen Vertrieb GmbH',
    'Musterfeld Energie GmbH',
  ]);
});

test('a register without any known organisation and running text name no one', async () => {
  const doc = await register();
  expect(readDocumentNames([doc], { recipient: 'Lieferant A' }).names).toEqual([]);
  expect(
    readDocumentNames([{ name: 'mail.txt', text: 'Guten Tag,\nbitte um Klärung.\nGrüße' }], {
      recipient: 'Lieferant A',
    })
  ).toEqual({ names: [], ownNames: [], periods: [] });
});

test('dates in every format read as one calendar date', () => {
  const { datesIn } = require('../src/case-document-names');
  expect([
    ...datesIn('vom 1. Januar 2026 bis 30. September 2026, ab 01.10.2026, Stichtag 2026-12-31'),
  ]).toEqual(['2026-01-01', '2026-09-30', '2026-10-01', '2026-12-31']);
  expect([...datesIn('Zählpunkt 52345678901, Version 3')]).toEqual([]);
});

// Gate G3 replay: the letter named no third party, but the period the contract register ties to
// it ("vom 1. Januar 2026 bis 30. September 2026"). A register with one contract is read too.
test('the period of a register row belongs to the organisation the row names', async () => {
  const doc = await workbook(
    'Vertragsregister.xlsx',
    ['Gültig', 'Vertragspartner', 'Vertragszeitraum', 'Netzbetreiber', 'Lieferant'],
    [
      [
        'Ja',
        '12611 - Musterfeld Energie GmbH',
        '01.01.2026 - 30.09.2026',
        'Eigene Netz GmbH',
        'Musterfeld Energie GmbH',
      ],
    ]
  );
  const own = { identifiers: [OWN], names: ['Eigene Netz GmbH'] };
  // The supplier is known by its identifier from the case messages (as in the replay).
  const earlier = await workbook(
    'Nachrichten.xlsx',
    ['Absender', 'Empfänger', 'Referenz'],
    [
      ['Musterfeld Energie GmbH (9900000000010)', `Eigene Netz GmbH (${OWN})`, 'REF0'],
      ['Nordhafen Vertrieb GmbH (9900000000027)', `Eigene Netz GmbH (${OWN})`, 'REF1'],
    ]
  );
  const read = readDocumentNames([doc, earlier], { recipient: 'Nordhafen Vertrieb', own });
  expect(read.names).toContain('Musterfeld Energie GmbH');
  expect(read.periods).toContainEqual({
    name: 'Musterfeld Energie GmbH',
    from: '2026-01-01',
    to: '2026-09-30',
  });
  let state = caseState.keepDisclosure(caseState.createCaseState(), { participants: [] }, read);
  state = caseState.keepDisclosure(state, {
    disclosure: { external: true, recipient: 'Nordhafen Vertrieb', restricted: [] },
  });
  const disclosure = caseState.withCaseDisclosure({}, state, own).caseDisclosure;
  expect(disclosure.restricted).toEqual(['Musterfeld Energie GmbH']);
  expect(disclosure.periods).toEqual([{ from: '2026-01-01', to: '2026-09-30' }]);
  // Written to the party itself, the period is its own and restricts nothing.
  const toParty = caseState.keepDisclosure(
    caseState.keepDisclosure(caseState.createCaseState(), { participants: [] }, read),
    { disclosure: { external: true, recipient: 'Musterfeld Energie GmbH', restricted: [] } }
  );
  expect(caseState.withCaseDisclosure({}, toParty, own).caseDisclosure.periods).toEqual([]);
});
