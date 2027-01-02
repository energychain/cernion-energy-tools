'use strict';

// T5 re-consultation (2026-12-18), synthetic: of fifteen attachments the answer got the first 24
// sections of four files and cited ten files that were never attached.

jest.mock('../src/llm-client', () => ({ generateStructured: jest.fn(), generateText: jest.fn() }));
const llm = require('../src/llm-client');
const { caseDocumentEvidence } = require('../src/workbench-document-flow');
const { documentDigests, documentHash } = require('../src/case-document-digest');
const { prepareAnswerEvidence } = require('../src/workbench-answer-evidence');
const files = require('../src/source-file-names');
const { applyCaseUpdate, createCaseState, CASE_VIEW_RULES } = require('../src/case-state');
const workbenchCaseState = require('../src/workbench-case-state');

const doc = (name, chars, hash) => ({
  id: name,
  name,
  hash: hash || `sha256:${name}`,
  completeness: 'full',
  text: Array.from({ length: Math.ceil(chars / 100) }, (_, line) =>
    `${name} Zeile ${line} `.padEnd(99, 'x')
  ).join('\n'),
});
const pack = () => [
  doc('00_Leitfaden.md', 3000),
  ...['B01', 'B02', 'T01', 'T02', 'T03', 'D01'].map((prefix) =>
    doc(`${prefix}_Synthetisch.txt`, 4000)
  ),
  doc('D05_Einsatzplan.xlsx', 20000),
];

beforeEach(() => llm.generateStructured.mockReset());

describe('D1 every attachment reaches the answer', () => {
  test('the inventory names every file and sections are taken across all files', () => {
    const hits = caseDocumentEvidence(pack());
    const [inventory, ...sections] = hits;
    expect(inventory.metadata.documentInventory).toBe(true);
    expect(inventory.metadata.files).toHaveLength(8);
    expect(inventory.value).toMatch(/vollständige Liste \(8 Datei\(en\)\)/u);
    expect(new Set(sections.map((hit) => hit.source)).size).toBe(8);
    expect(sections).toHaveLength(24);
    expect(inventory.value).toMatch(
      /D05_Einsatzplan\.xlsx – \d+ Zeichen, teilweise gelesen \(4 von 14/u
    );
  });

  test('a digested document stands whole and is named as read whole', () => {
    const documents = pack();
    const digests = new Map([[documentHash(documents[0]), '- (zahl) Wert 6,8 – „6,8 %“ [S. 2]']]);
    const hits = caseDocumentEvidence(documents, digests);
    const digest = hits.find((hit) => hit.metadata.documentDigest);
    expect(digest.source).toBe('00_Leitfaden.md');
    expect(digest.value).toMatch(/Verdichtung des ganzen Dokuments 00_Leitfaden\.md/u);
    expect(hits[0].value).toMatch(/00_Leitfaden\.md – \d+ Zeichen, ganz gelesen, als Verdichtung/u);
    expect(
      hits.some((hit) => hit.source === '00_Leitfaden.md' && !hit.metadata.documentDigest)
    ).toBe(false);
  });

  test('inventory and digests survive the passage budget whole', () => {
    const documents = Array.from({ length: 15 }, (_, index) => doc(`F${index}.txt`, 4000));
    const digests = new Map(documents.map((d) => [documentHash(d), 'Inhalt '.repeat(400)]));
    const prepared = prepareAnswerEvidence(caseDocumentEvidence(documents, digests), {
      concern: 'Lagebild',
    });
    expect(prepared).toHaveLength(16);
    expect(prepared.every((hit) => hit.whole)).toBe(true);
    expect(prepared[1].value.length).toBeGreaterThan(2000);
  });

  test('no entry of the kind in question in a supplied export is a finding within its scope', () => {
    // Case gate N5: an absence the export already showed came back as an assumption with a check.
    const { caseViewRules } = require('../src/case-state');
    const rule = /ist das ein Befund mit der Reichweite dieses Exports/u;
    expect(caseViewRules({}).join(' ')).toMatch(rule);
    expect(caseViewRules({}).join(' ')).toMatch(/Filter, Zeitraum oder Ausschnitt des Exports/u);
    expect(caseViewRules({}, { knowledge: true }).join(' ')).not.toMatch(rule);
  });

  test('a fact only in an application of the person is asked for as a screenshot or export', () => {
    // Case gate R2: without a learned system map the next step was only "look it up in the system".
    const { caseViewRules } = require('../src/case-state');
    const rule = /als Bildschirmfoto oder die Liste als Export in dieses Gespräch gibt/u;
    expect(caseViewRules({}).join(' ')).toMatch(rule);
    expect(caseViewRules({}).join(' ')).toMatch(/nennt systemMap keinen flow/u);
    expect(caseViewRules({}, { knowledge: true }).join(' ')).not.toMatch(rule);
  });

  test('material reported from elsewhere but missing from the case is named as not in the case', () => {
    // G2 T2: without a learned system map there was no rule for a reported hand-over at all.
    const { caseViewRules } = require('../src/case-state');
    const rule = /dem Fall noch nicht vorliegt und du sie deshalb nicht geprüft hast/u;
    expect(caseViewRules({}).join(' ')).toMatch(rule);
    expect(caseViewRules({}).join(' ')).toMatch(/sonst als Datei in dieses Gespräch/u);
    expect(caseViewRules({}, { knowledge: true }).join(' ')).not.toMatch(rule);
  });

  test('the case view rules bind file names to the inventory', () => {
    expect(CASE_VIEW_RULES.join(' ')).toMatch(
      /Anlagenverzeichnis des Falls, ist es die vollständige Liste/u
    );
  });
});

describe('D1 digests', () => {
  const stored = new Map();
  const db = {
    get: jest.fn(async (key) => {
      if (!stored.has(key)) throw new Error('missing');
      return stored.get(key);
    }),
    put: jest.fn(async (row) => stored.set(row._id, row)),
  };

  test('each document is read once, cached by hash and reused', async () => {
    llm.generateStructured.mockResolvedValue({
      purpose: 'Bericht.',
      statements: [{ kind: 'zahl', text: 'MAPE 6,8 %', quote: '6,8 %', location: 'S. 2' }],
    });
    const documents = [doc('A.md', 2000, 'h1'), doc('B.md', 2000, 'h2')];
    const first = await documentDigests(documents, { tenantId: 't', db });
    expect(first.get('h1')).toBe('Bericht.\n- (zahl) MAPE 6,8 % – „6,8 %“ [S. 2]');
    expect(llm.generateStructured).toHaveBeenCalledTimes(2);
    expect(llm.generateStructured.mock.calls[0][2]).toMatchObject({ phase: 'document_digest' });
    const again = await documentDigests(documents, { tenantId: 't', db });
    expect(again.size).toBe(2);
    expect(llm.generateStructured).toHaveBeenCalledTimes(2);
  });

  test('a failed or late digest leaves that document to its sections', async () => {
    llm.generateStructured
      .mockRejectedValueOnce(new Error('provider'))
      .mockImplementationOnce(() => new Promise(() => {}));
    const result = await documentDigests([doc('C.md', 2000, 'h3'), doc('D.md', 2000, 'h4')], {
      tenantId: 't',
      deadlineMs: 50,
    });
    expect(result.size).toBe(0);
  });
});

describe('D2 cited files must exist', () => {
  test('file names outside the turn are found and marked', () => {
    const answer =
      'Laut `D05_MaBiS_Benchmark_BNetzA_2026.pdf` und 00_Leitfaden.md sowie T05_Gespraech.txt.';
    const unknown = files.unknownFileNames(answer, [
      ...files.evidenceFileTexts([{ source: 'x', metadata: { files: ['00_Leitfaden.md'] } }]),
      'Bitte T05_Gespraech.txt auswerten.',
    ]);
    expect(unknown).toEqual(['D05_MaBiS_Benchmark_BNetzA_2026.pdf']);
    expect(files.markUnknownFileNames(answer, unknown)).toBe(
      'Laut [nicht beigefügte Datei] und 00_Leitfaden.md sowie T05_Gespraech.txt.'
    );
    expect(files.fileNamesIn('Version 2.5 und Kapitel 3.1.')).toEqual([]);
  });

  test('the answer review names unknown files and the rest is marked', async () => {
    const state = applyCaseUpdate(createCaseState(), {});
    llm.generateStructured.mockResolvedValueOnce({ issues: [], revisedReply: '' });
    llm.generateStructured.mockResolvedValue({ statements: [] });
    const result = await workbenchCaseState.reviewTurnReply(
      {
        responseText: 'Beleg: D08_Monitoring.xlsx zeigt Rückstände; 00_Leitfaden.md nennt Rollen.',
        draft: '',
        questions: [],
      },
      state,
      {
        evidence: [
          { source: 'Anlagenverzeichnis des Falls', metadata: { files: ['00_Leitfaden.md'] } },
        ],
        message: 'Werte die Anlagen aus.',
      }
    );
    expect(JSON.parse(llm.generateStructured.mock.calls[0][1]).unknownFiles).toEqual([
      'D08_Monitoring.xlsx',
    ]);
    expect(result.responseText).toContain('Beleg: [nicht beigefügte Datei] zeigt Rückstände');
    expect(result.responseText).toContain('00_Leitfaden.md nennt Rollen');
  });
});
