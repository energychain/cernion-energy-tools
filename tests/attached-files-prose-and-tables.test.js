'use strict';

// T5 validation (synthetic, 18.12.): of fifteen attachments, eleven prose files with one
// semicolon per paragraph were stored as two-column tables, and the case's list of attachments
// then named only four files. Prose stays a document; every attached table is a case file too.
const { parseDatasetText } = require('../src/dataset-input');
const { documentReply } = require('../src/workbench-document-flow');

const paragraph = (n) =>
  `Absatz ${n} (Prozess): Die Rolle Disposition übernimmt im Ablauf die Aufgabe „Aufträge disponieren“. Jede Änderung wird im SYN-ERP festgehalten; offene Punkte gehen an die Teamleitung.`;
const prose = [
  '# SYN-Prozessbeschreibung',
  '',
  'Synthetisches Testdokument.',
  '',
  ...Array.from({ length: 12 }, (_, i) => [paragraph(i + 1), '']).flat(),
].join('\n');

describe('prose with one semicolon per paragraph', () => {
  test('stays a document; a sentence is no column name', () => {
    expect(parseDatasetText(prose, 'SYN-D06.md')).toEqual([]);
  });

  test('semicolon tables with label headers are still tables', () => {
    const csv = [
      'Rolle;Aufgabe;Termin;Stunden',
      'Disposition;Aufträge disponieren;SYN-JF-1;4',
      'Key User;Stammdaten pflegen;SYN-JF-2;6',
      'Assistenz;Protokoll führen;SYN-JF-3;2',
    ].join('\n');
    const [table] = parseDatasetText(csv, 'SYN-D05.csv');
    expect(table.profile.columns.map((column) => column.name).sort()).toEqual([
      'Aufgabe',
      'Rolle',
      'Stunden',
      'Termin',
    ]);
    expect(table.rows).toHaveLength(3);
  });

  test('a long but label-like header is kept', () => {
    const csv = [
      'Anzahl offener Netzanschlussanträge je Woche;Bearbeitungszeit in Tagen',
      '12;4',
      '15;5',
      '9;3',
    ].join('\n');
    expect(parseDatasetText(csv, 'SYN-D11.csv')).toHaveLength(1);
  });
});

describe('attached tables are files of the case', () => {
  const p = { tenantId: 'synthetic-tenant', actorId: 'person-a', roles: ['ROLE_ALPHA'] };
  const memoryStore = () => {
    const saved = [];
    return {
      saved,
      listEvidence: jest.fn(async () => [...saved]),
      saveEvidence: jest.fn(async (evidence) => {
        const row = { ...evidence, evidenceId: `e${saved.length + 1}` };
        saved.push(row);
        return row;
      }),
    };
  };
  const table = { name: 'SYN-D05.csv', text: 'Rolle;Stunden\nA;1\nB;2\nC;3' };
  const document = { name: 'SYN-D06.md', text: prose };

  async function reply(store, envelope) {
    const service = { store, broker: { call: jest.fn() }, logger: { info() {}, warn() {} } };
    await documentReply(
      service,
      { meta: {}, call: jest.fn() },
      {
        p,
        envelope: { userRequest: 'Prüfe die Dateien.', ...envelope },
        caseId: 'case-a',
        situation: {},
        retrieval: null,
      }
    ).catch(() => null);
  }

  test('the documents and every attached table are stored with the case', async () => {
    const store = memoryStore();
    await reply(store, { documents: [document], caseTableFiles: [table] });
    expect(store.saved.map((row) => row.extracts.document.name)).toEqual([
      'SYN-D06.md',
      'SYN-D05.csv',
    ]);
  });

  test('a table beyond the document budget stays a dataset only', async () => {
    const store = memoryStore();
    const previous = process.env.WORKBENCH_DOCUMENT_MAX_CHARS;
    process.env.WORKBENCH_DOCUMENT_MAX_CHARS = String(prose.length + 5);
    try {
      await reply(store, {
        documents: [document],
        caseTableFiles: [{ ...table, text: `${table.text}\n${'D;4\n'.repeat(prose.length)}` }],
      });
    } finally {
      if (previous === undefined) delete process.env.WORKBENCH_DOCUMENT_MAX_CHARS;
      else process.env.WORKBENCH_DOCUMENT_MAX_CHARS = previous;
    }
    expect(store.saved.map((row) => row.extracts.document.name)).toEqual(['SYN-D06.md']);
  });
});
