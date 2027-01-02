'use strict';

// D10 (T5 validation 2026-12-21), synthetic: a risk list had to be reconciled with a deployment
// plan of 260 rows, but only a digest of the plan reached the answer.

jest.mock('../src/llm-client', () => ({ generateStructured: jest.fn(), generateText: jest.fn() }));
const llm = require('../src/llm-client');
const { caseTableView, VIEW_CHARS, OVERVIEW_CHARS } = require('../src/case-table-view');
const { wholeCaseDocuments } = require('../src/workbench-document-flow');
const { prepareAnswerEvidence } = require('../src/workbench-answer-evidence');
const { applyCaseUpdate, createCaseState } = require('../src/case-state');
const { reviewTurnReply } = require('../src/workbench-case-state');

const ROLES = ['Rolle Alpha', 'Rolle Beta', 'Rolle Gamma', 'Rolle Delta'];
const TASKS = ['Stammdaten pflegen', 'Messwerte prüfen', 'Aufträge disponieren'];
const planRows = (count) =>
  Array.from({ length: count }, (_, index) => [
    1 + Math.floor(index / 5),
    ROLES[(index * 3 + Math.floor(index / 7)) % ROLES.length],
    TASKS[(index * 5 + Math.floor(index / 11)) % TASKS.length],
    4 + ((index * 7) % 35),
  ]);
const HEADER = 'KW;Rolle;Einsatz;Stunden';
const csv = (rows) => [HEADER, ...rows.map((row) => row.join(';'))].join('\n');
// The chat platform's loader repeats the header in front of every row.
const loaderText = (rows) => rows.map((row) => `${HEADER}: ${row.join(';')}`).join('\n');
const table = (text, name = 'Plan.csv') => ({ id: name, name, hash: `h:${name}`, text });

// Every row can be read back from the view, whichever column is the outer group.
function rowsOf(view) {
  const found = new Map();
  const group = {};
  for (const line of view.text.split('\n')) {
    const [, column, value] = line.match(/^\s*- (Rolle|Einsatz) = (.+?)(?: \(\d|:)/u) || [];
    if (column) group[column] = value;
    for (const [, number, week, hours] of line.matchAll(/Z(\d+): (\d+) \| (\d+)/gu))
      found.set(Number(number), [Number(week), group.Rolle, group.Einsatz, Number(hours)]);
  }
  return found;
}

describe('table view', () => {
  test('a plan of 260 rows is carried with every row, in both stored forms', () => {
    const rows = planRows(260);
    for (const text of [csv(rows), loaderText(rows)]) {
      const view = caseTableView(table(text));
      expect(view).toMatchObject({ rows: 260, allRows: true });
      expect(view.text.length).toBeLessThanOrEqual(VIEW_CHARS);
      const found = rowsOf(view);
      expect(found.size).toBe(260);
      rows.forEach((row, index) => expect(found.get(index + 1)).toEqual(row));
    }
  });

  test('each value names its rows, range and sum; a running key gets no sum', () => {
    const rows = planRows(260);
    const own = rows.filter((row) => row[2] === 'Messwerte prüfen');
    const hours = own.reduce((sum, row) => sum + row[3], 0);
    const line = caseTableView(table(csv(rows)))
      .text.split('\n')
      .find((entry) => entry.startsWith('- Einsatz = Messwerte prüfen ('));
    expect(line).toContain(`${own.length} Zeile(n)`);
    expect(line).toContain(`Summe ${hours}`);
    expect(line).toMatch(/KW \d+ bis \d+;/u);
  });

  test('text around the table and lost number forms stay readable', () => {
    const text = `Stand der Planung vom Projektbüro\nSchlüssel;Rolle\n0043;Alpha\n0044;Beta\n0045;Beta\n0046;Beta`;
    const view = caseTableView(table(text));
    expect(view.allRows).toBe(true);
    expect(view.text).toContain('Stand der Planung vom Projektbüro');
    expect(view.text).toContain('0043;Alpha');
  });

  test('a table too large for the cap is given as figures per value and says so', () => {
    const rows = planRows(4000);
    const view = caseTableView(table(csv(rows)));
    expect(view).toMatchObject({ rows: 4000, allRows: false });
    expect(view.text.length).toBeLessThanOrEqual(OVERVIEW_CHARS);
    const own = rows.filter((row) => row[1] === 'Rolle Gamma');
    expect(view.text).toContain(`- Rolle Gamma: ${own.length} Zeile(n)`);
  });

  test('every sheet of a workbook is carried', () => {
    const sheet = (name) => `Sheet: ${name}\n"Rolle","Tage"\n"Alpha","3"\n"Beta","4"\n"Gamma","5"`;
    const view = caseTableView(table(`${sheet('Januar')}\n\n${sheet('Februar')}`, 'Plan.xlsx'));
    expect(view).toMatchObject({ rows: 6, allRows: true });
    expect(view.text).toContain('Blatt Januar');
    expect(view.text).toContain('Blatt Februar');
  });

  test('prose is no table', () => {
    const prose = Array.from(
      { length: 30 },
      (_, i) =>
        `Absatz ${i} erklärt, wer im Ablauf welchen Schritt bis wann erledigt; danach folgt die Prüfung.`
    );
    expect(caseTableView(table(prose.join('\n'), 'Ablauf.md'))).toBeNull();
  });
});

describe('case documents with a table', () => {
  const service = { logger: { warn: jest.fn() } };
  const p = { tenantId: 't' };
  const prose = {
    id: 'Risiken.md',
    name: 'Risiken.md',
    hash: 'h:Risiken.md',
    text: 'Risiko R-1: Ausfall der Rolle Beta verzögert die Stammdatenpflege.\n'.repeat(250),
  };
  beforeEach(() => {
    llm.generateStructured.mockReset();
    llm.generateStructured.mockResolvedValue({ purpose: 'Digest.', statements: [] });
  });

  test('the table reaches answer and completion with its rows and needs no digest', async () => {
    const rows = planRows(260);
    const hits = await wholeCaseDocuments(service, p, [prose, table(loaderText(rows))]);
    expect(llm.generateStructured).toHaveBeenCalledTimes(1);
    expect(hits[0].value).toMatch(
      /Plan\.csv – \d+ Zeichen, ganz gelesen, alle 260 Tabellenzeilen/u
    );
    expect(hits[0].value).toMatch(/Risiken\.md – \d+ Zeichen, ganz gelesen, als Verdichtung/u);

    const prepared = prepareAnswerEvidence(hits, { concern: 'Risiken gegen den Plan' });
    const plan = prepared.find((hit) => hit.source === 'Plan.csv');
    expect(rowsOf({ text: plan.value }).size).toBe(260);

    llm.generateStructured.mockReset();
    llm.generateStructured
      .mockResolvedValueOnce({ issues: [], revisedReply: '' })
      .mockResolvedValue({ assignments: [] });
    const state = applyCaseUpdate(createCaseState(), {
      workIntent: { object: 'Abteilung X', task: 'konsultieren' },
    });
    // The path a turn takes: the review picks the evidence of the completion itself.
    await reviewTurnReply(
      { responseText: '## Rollen\n\nVier Rollen.\n\n## Lücken\n\nKeine Vertretung.' },
      state,
      {
        tenantId: 't',
        evidence: hits,
        message: 'Bewerte die Risiken gegen den Plan.',
        assignments: ['Ermittle alle Rollen.', 'Bewerte die Risiken gegen den Einsatzplan.'],
      }
    );
    const files = [];
    for (const [, prompt] of llm.generateStructured.mock.calls) {
      const request = JSON.parse(prompt);
      if (request.candidates) files.push(...request.evidence);
    }
    const carried = files.find((item) => item.source === 'Plan.csv');
    expect(rowsOf({ text: carried.content }).size).toBe(260);
    expect(files.some((item) => item.source === 'Risiken.md')).toBe(true);
    // The review sees the case files too (a finding drawn from them is backed), within its own
    // smaller budget; the completion steps above keep every row.
    const review = JSON.parse(llm.generateStructured.mock.calls[0][1]);
    const reviewed = review.evidence.find((item) => item.source === 'Plan.csv');
    expect(reviewed.content.length).toBeLessThanOrEqual(6000);
  });

  test('a table that does not fit comes as overview with its digest, both uncut', async () => {
    llm.generateStructured.mockResolvedValue({ purpose: 'D'.repeat(5000), statements: [] });
    const hits = await wholeCaseDocuments(service, p, [table(csv(planRows(4000)))]);
    expect(hits[0].value).toMatch(/Auswertung über alle 4000 Tabellenzeilen .*Einzelzeilen nicht/u);
    const [, plan] = prepareAnswerEvidence(hits, { concern: 'Plan' });
    expect(plan.value).toBe(hits[1].value);
    expect(plan.value).toContain('Nach Rolle:');
    expect(plan.value).toContain('Verdichtung des ganzen Dokuments');
  });

  test('small documents stay verbatim', async () => {
    const hits = await wholeCaseDocuments(service, p, [table(csv(planRows(20)))]);
    expect(hits[1].value).toContain(HEADER);
    expect(llm.generateStructured).not.toHaveBeenCalled();
  });
});
