'use strict';

jest.mock('../src/llm-client', () => ({ generateStructured: jest.fn() }));
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ServiceBroker } = require('moleculer');
const llm = require('../src/llm-client');
const { parseDatasetText } = require('../src/dataset-input');
const { generateDatasetFixture } = require('../scripts/generate-dataset-fixtures');
const Dataset = require('../services/dataset.service');
const Datapoint = require('../services/datapoint.service');

describe('tenant dataset catalog', () => {
  it('normalizes floating and offset timestamps independently of server timezone', () => {
    const { normalizeDatasetTimes } = require('../src/dataset-time');
    const original = process.env.TZ;
    try {
      for (const timezone of ['UTC', 'Europe/Berlin']) {
        process.env.TZ = timezone;
        for (const value of [
          '14.01.2025 18:15',
          '2025-01-14 18:15:00',
          '2025-01-14T18:15:00+01:00',
        ])
          expect(normalizeDatasetTimes([{ Zeit: value }], 'Zeit', 'Europe/Berlin').utc).toEqual([
            '2025-01-14T17:15:00.000Z',
          ]);
      }
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });
  it('offers the dataset read only when its backend is available for the turn', () => {
    const { candidatesFor } = require('../src/workbench-capability-loop');
    const options = {
      model: require('../src/function-model').getFunctionModel(),
      index: require('../src/operation-capability-index').loadOperationCapabilityIndex(),
      api: require('../openapi-export.json'),
    };
    const situation = {
      dataNeeds: 'Nutzerdatensatz Spitzenwert',
      hypotheses: [],
      retrievalTerms: [],
    };
    expect(
      candidatesFor(situation, { ...options, datasetAvailable: false }).some(
        (entry) => entry.operation.action === 'dataset.query'
      )
    ).toBe(false);
    expect(
      candidatesFor(situation, {
        ...options,
        datasetAvailable: true,
        datasetCandidates: [{ id: 'synthetic' }],
      }).some((entry) => entry.operation.action === 'dataset.query')
    ).toBe(true);
  });
  it('does not parse an assistant draft with labelled lines as a table', () => {
    expect(parseDatasetText('Antwort.\nEntwurf:\nBetreff: Rückmeldung\nGuten Tag,\nText.')).toEqual(
      []
    );
  });
  it('keeps correspondence metadata out of the dataset parser', () => {
    const { mail } = require('./fixtures/workbench-758.json');
    expect(parseDatasetText(mail)).toEqual([]);
  });
  let broker, dir, env;
  const meta = (
    tenantId = 'synthetic-a',
    userId = 'synthetic-person-a',
    sensitivityFlags = []
  ) => ({
    authUser: {
      tenantId,
      userId,
      name: userId,
      roles: ['ROLE_EDM'],
      scope: 'full-access',
      sensitivityFlags,
    },
  });
  const call = (action, input, identity = meta()) => broker.call(action, input, { meta: identity });
  const upload = async (format = 'csv', corrected = false) => {
    const response = await call('dataset.turn', {
      question: 'Gibt es Auffälligkeiten?',
      documents: [
        { name: 'synthetischer-lastgang.csv', text: generateDatasetFixture(format, corrected) },
      ],
      conversationId: 'synthetic-chat',
    });
    if (!response.confirmations?.length) return response;
    const query = await call('dataset.query', {
      id: response.datasetIds[0],
      question: 'Gibt es Auffälligkeiten?',
    });
    return {
      ...response,
      responseText: [query.responseText, ...response.confirmations].join('\n\n'),
      sources: [{ name: 'dataset.query', called: true }],
    };
  };
  beforeAll(async () => {
    env = { ...process.env };
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dataset-test-'));
    process.env.DATAPOINT_DB_PATH = path.join(dir, 'catalog');
    process.env.WORKBENCH_DATASET_DB_PATH = path.join(dir, 'rows');
    process.env.DATAPOINT_SCHEDULER_ENABLED = 'false';
    llm.generateStructured.mockImplementation(async (_schema, prompt) => {
      const input = JSON.parse(prompt);
      return input.datasets ? { datasetIds: input.datasets.map((record) => record.id) } : null;
    });
    broker = new ServiceBroker({ logger: false });
    broker.createService({
      ...Datapoint,
      settings: { ...Datapoint.settings, dbPath: path.join(dir, 'catalog') },
    });
    broker.createService(Dataset);
    await broker.start();
  });
  afterAll(async () => {
    await broker.stop();
    process.env = env;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test.each(['csv', 'markdown', 'pairs'])(
    'full synthetic year parses identically: %s',
    (format) => {
      const table = parseDatasetText(generateDatasetFixture(format))[0];
      expect(table.rows).toHaveLength(35040);
      expect(table.hash).toBe(parseDatasetText(generateDatasetFixture('csv'))[0].hash);
    }
  );
  test('persists complete rows, answers anomalies and exact reference calculations', async () => {
    const result = await upload();
    expect(result.responseText).toContain('Hab ich abgelegt:');
    expect(result.responseText).toContain('1.243,7 kW am 14.01.2025 18:15');
    expect(result.responseText).toContain('3.478,874 MWh');
    expect(result.responseText).toContain('4 leere Werte');
    expect(result.responseText).toContain('0 fehlende Zeitintervalle');
    expect(result.responseText).toContain('2 Zeitumstellungen');
    expect(result.sources).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'dataset.query', called: true })])
    );
    const catalog = await call('datapoint.datasetCatalog', { operation: 'list' });
    expect(catalog).toHaveLength(1);
    expect(catalog[0].rowCount).toBe(35040);
    expect(catalog[0].oemetadata._cernion.dataset.provenance.person).toBe('synthetic-person-a');
    const query = await call(
      'dataset.query',
      { question: 'Wie hoch war die Spitzenlast 2025?' },
      meta('synthetic-a', 'synthetic-person-b')
    );
    expect(query.summaries[0].integral / 1000).toBeCloseTo(3478.874, 9);
    expect(query.responseText).toContain('Nutzerangabe von synthetic-person-a');
    expect(query.summaries[0]).not.toHaveProperty('sum');
  });
  test('standard questions bypass adversarial model plans and retain the complete metric scope', async () => {
    const [record] = await call('datapoint.datasetCatalog', { operation: 'list' });
    const field = 'Wirkleistung Bezug [kW]';
    const badPlan = {
      sources: [{ alias: 'table', sourceId: record.id }],
      operations: [
        { op: 'filter', field, operator: 'notNull' },
        {
          op: 'aggregate',
          metrics: [
            { fn: 'count', field, as: 'rows' },
            { fn: 'max', field, as: 'peak' },
          ],
        },
      ],
    };
    for (const question of ['Gibt es Auffälligkeiten?', 'Wie hoch war die Spitzenlast und wann?']) {
      const result = await call('dataset.query', { id: record.id, question, plan: badPlan });
      expect(result.rowCount).toBe(35040);
      expect(result.summaries[0].missing).toBe(4);
      expect(result.responseText).toContain('14.01.2025 18:15');
      expect(result.responseText).not.toContain('35036 Zeilen');
      expect(result.summaries[0].integral / 1000).toBeCloseTo(3478.874, 9);
    }
    const { datasetQueryPlan } = require('../src/dataset-semantics');
    const before = llm.generateStructured.mock.calls.length;
    for (const question of [
      'Gibt es Auffälligkeiten?',
      'Wie hoch war die Spitzenlast und wann?',
      'Jahresenergie 2025?',
    ])
      await datasetQueryPlan(record, question);
    expect(llm.generateStructured.mock.calls).toHaveLength(before);
    const scope = await call('dataset.query', {
      id: record.id,
      question: 'Gibt es Auffälligkeiten?',
      from: '2025-03-01',
      to: '2025-04-01',
      plan: badPlan,
    });
    expect(scope.rowCount).toBe(2972);
    expect(scope.summaries[0].missing).toBe(2);
    expect(scope.quality.transitions).toHaveLength(1);
    expect(scope.quality.gaps).toBe(0);
    const minimum = await call('dataset.query', {
      id: record.id,
      question: 'Wann war das Minimum?',
    });
    expect(minimum.responseText).toMatch(/ am .*2025.*:/);
  });
  test('calendar filters use dataset time around year boundaries and DST', async () => {
    for (const [from, to, rows] of [
      ['2025-01-01', '2026-01-01', 35040],
      ['2025-01-01', '2025-02-01', 2976],
      ['2025-12-01', '2026-01-01', 2976],
      ['2025-03-01', '2025-04-01', 2972],
      ['2025-10-01', '2025-11-01', 2980],
      ['2025-01-01', '2025-01-02', 96],
      ['2025-12-31', '2026-01-01', 96],
      ['2025-03-30', '2025-03-31', 92],
      ['2025-10-26', '2025-10-27', 100],
    ]) {
      const query = await call('dataset.query', { question: 'Energie?', from, to });
      expect(query.rowCount).toBe(rows);
      if (rows === 35040) expect(query.summaries[0].integral / 1000).toBeCloseTo(3478.874, 9);
    }
    const year = await call('dataset.query', { question: 'Spitzenlast 2025?' });
    expect(year.rowCount).toBe(35040);
    expect(year.summaries[0].integral / 1000).toBeCloseTo(3478.874, 9);
  });
  test('planner calendar boundaries with UTC suffix retain the entire local year', async () => {
    const [record] = await call('datapoint.datasetCatalog', { operation: 'list' });
    const query = await call('dataset.query', {
      question: 'Spitzenlast 2025?',
      id: record.id,
      plan: {
        sources: [{ alias: 'table', sourceId: record.id }],
        operations: [
          {
            op: 'filter',
            field: 'Zeitstempel (Beginn)',
            operator: 'gte',
            value: '2025-01-01T00:00:00Z',
          },
          {
            op: 'filter',
            field: 'Zeitstempel (Beginn)',
            operator: 'lt',
            value: '2026-01-01T00:00:00Z',
          },
          {
            op: 'aggregate',
            metrics: [{ fn: 'max', field: 'Wirkleistung Bezug [kW]', as: 'spitzenlast' }],
          },
        ],
      },
    });
    expect(query.rowCount).toBe(35040);
    expect(query.summaries[0].integral / 1000).toBeCloseTo(3478.874, 9);
    expect(query.responseText).not.toContain('spitzenlast:');
  });
  test.each([
    ['2025', 35040],
    ['2025-03', 2972],
    ['2025-10', 2980],
    ['2025-03-30', 92],
    ['2025-10-26', 100],
  ])('calendar equality filter %s covers the full local period', async (value, rows) => {
    const [record] = await call('datapoint.datasetCatalog', { operation: 'list' });
    const query = await call('dataset.query', {
      question: 'Anzahl?',
      id: record.id,
      plan: {
        sources: [{ alias: 'table', sourceId: record.id }],
        operations: [
          { op: 'filter', field: 'Zeitstempel (Beginn)', operator: 'eq', value },
          { op: 'aggregate', metrics: [{ fn: 'count', as: 'anzahl' }] },
        ],
      },
    });
    expect(query.rowCount).toBe(rows);
  });
  test('power sums are forbidden even when a plan labels them as energy', async () => {
    const [record] = await call('datapoint.datasetCatalog', { operation: 'list' });
    await expect(
      call('dataset.query', {
        id: record.id,
        plan: {
          sources: [{ alias: 'table', sourceId: record.id }],
          operations: [
            {
              op: 'aggregate',
              metrics: [{ fn: 'sum', field: 'Wirkleistung Bezug [kW]', as: 'energie_summe' }],
            },
          ],
        },
      })
    ).rejects.toThrow('Leistungswerte');
  });
  test('short answers contain only requested figures with German rounding and one origin line', async () => {
    const peak = await call('dataset.query', { question: 'Spitzenlast 2025?' });
    expect(peak.responseText).toContain('1.243,7 kW');
    expect(peak.responseText).not.toMatch(/Mittelwert|MWh|statistische|energie_summe|spitzenlast:/);
    const energy = await call('dataset.query', { question: 'Jahresenergie 2025?' });
    expect(energy.responseText).toContain('3.478,874 MWh');
    expect(energy.responseText).not.toMatch(/Maximum|Mittelwert|13.915/);
    const mean = await call('dataset.query', { question: 'Mittelwert?' });
    expect(mean.responseText).toContain('397,2 kW');
    expect(mean.responseText.match(/Herkunft:/g)).toHaveLength(1);
  });
  test.each(['from', 'to'])(
    'invalid %s boundaries fail instead of returning an empty result',
    async (key) => {
      await expect(
        call('dataset.query', { question: 'Energie?', [key]: 'invalid-date' })
      ).rejects.toThrow('Ungültiger Zeitfilter');
    }
  );
  test('selected measures, multiple metrics and native MWh retain their own result values', async () => {
    const { executeDatasetQuery } = require('../src/dataset-query');
    const { normalizeDatasetTimes } = require('../src/dataset-time');
    const [base] = await call('datapoint.datasetCatalog', { operation: 'list' });
    const table = parseDatasetText(
      'Zeitstempel (Beginn);Erste [MW];Zweite [MW]\n01.01.2025 00:00;1;3\n01.01.2025 00:15;2;4'
    )[0];
    const times = normalizeDatasetTimes(table.rows, base.semantic.timeField, 'Europe/Berlin');
    const record = {
      ...base,
      id: `ds_${require('node:crypto').randomBytes(16).toString('hex')}`,
      columns: table.profile.columns,
      profile: table.profile,
      quality: times,
      semantic: { ...base.semantic, units: { 'Erste [MW]': 'MW', 'Zweite [MW]': 'MW' } },
    };
    const pool = broker.getLocalService('dataset').datasetPool;
    pool.putRows(record.tenantId, record.id, table.rows, record.columns, times.utc, times.local);
    const query = (question, metrics) =>
      executeDatasetQuery(pool, record, {
        question,
        plan: {
          sources: [{ alias: 'table', sourceId: record.id }],
          operations: [{ op: 'aggregate', metrics }],
        },
      });
    try {
      const metric = { fn: 'max', field: 'Zweite [MW]', as: 'second_max' };
      expect(query('Spitzenlast?', [metric]).responseText).toContain('4 MW');
      const multiple = query('Maximum und Mittelwert?', [
        metric,
        { fn: 'avg', field: 'Erste [MW]', as: 'first_mean' },
      ]);
      expect(multiple.responseText).toContain('4 MW');
      expect(multiple.responseText).toContain('1,5 MW');
      expect(multiple.responseText).not.toMatch(/second_max|first_mean/);
      expect(query('Energie?', [metric]).responseText.match(/1,75 MWh/g)).toHaveLength(1);
    } finally {
      pool.removeRows(record.tenantId, record.id);
    }
  });
  test('repeated attachments in all renderings produce neither versions nor confirmations', async () => {
    for (const format of ['csv', 'markdown', 'pairs']) {
      const response = await upload(format);
      expect(response.handled).toBe(false);
      expect(response.documents).toEqual([]);
    }
    expect(await call('datapoint.datasetCatalog', { operation: 'list' })).toHaveLength(1);
  });
  test('the same file uploaded in another conversation joins it once, with a confirmation', async () => {
    const [record] = await call('datapoint.datasetCatalog', { operation: 'list' });
    const again = () =>
      call('dataset.turn', {
        question: 'Gibt es Auffälligkeiten?',
        documents: [{ name: 'synthetischer-lastgang.csv', text: generateDatasetFixture('csv') }],
        conversationId: 'synthetic-chat-2',
      });
    const first = await again();
    expect(first.datasetIds).toEqual([record.id]);
    expect(first.confirmations.join(' ')).toContain('Bereits abgelegt');
    // The answer of a data question confirms it the same way, not as newly stored.
    expect(first.datasetReceipts).toEqual([{ id: record.id, known: true }]);
    const [joined] = await call('datapoint.datasetCatalog', { operation: 'list' });
    expect(joined.usedInConversations).toEqual(['synthetic-chat-2']);
    expect(joined.version).toBe(record.version);
    // Within that conversation a resent attachment stays silent again.
    const resent = await again();
    expect(resent.confirmations || []).toEqual([]);
    expect(resent.datasetReceipts || []).toEqual([]);
  });
  test('an excerpt of a known table file binds that table to the turn', async () => {
    const [record] = await call('datapoint.datasetCatalog', { operation: 'list' });
    const excerpt = (name) =>
      call('dataset.turn', {
        question: 'Wann war die Spitzenlast?',
        documents: [{ name, text: 'Auszug aus einer großen Datei ohne vollständige Tabelle.' }],
        conversationId: 'synthetic-chat',
      });
    expect((await excerpt('synthetischer-lastgang.csv')).datasetIds).toEqual([record.id]);
    expect((await excerpt('unbekannt.csv')).datasetIds).toEqual([]);
  });
  test('a repeated attachment stays bound to the turn when a correction finds no target', async () => {
    const [record] = await call('datapoint.datasetCatalog', { operation: 'list' });
    const spy = jest
      .spyOn(require('../src/dataset-correction'), 'datasetCorrection')
      .mockResolvedValueOnce({ kind: 'unit', datasetId: 'synthetic-unknown' });
    try {
      const response = await upload('csv');
      expect(response.handled).toBe(false);
      expect(response.datasetIds).toEqual([record.id]);
    } finally {
      spy.mockRestore();
    }
  });
  test('no source rows or cell samples reach the model', () => {
    expect(llm.generateStructured).toHaveBeenCalled();
    for (const [, prompt] of llm.generateStructured.mock.calls.filter(
      ([, prompt]) => !prompt.includes('toolAnswerInstruction')
    )) {
      expect(prompt).not.toContain('14.01.2025 18:15');
      expect(prompt).not.toContain('Zeitstempel (Beginn);');
      expect(prompt).not.toContain('examples');
      expect(prompt).not.toContain('rows":[');
    }
  });
  test('local months and DST days match independent integer CSV totals exactly', async () => {
    const query = await call('dataset.query', { question: 'Monatswerte?' });
    const expected = new Map();
    const daily = new Map();
    for (const line of generateDatasetFixture().split('\n').slice(1)) {
      const [time, value] = line.split(';');
      const month = `${time.slice(6, 10)}-${time.slice(3, 5)}`;
      expected.set(
        month,
        (expected.get(month) || 0) + (value ? Number(value.replace(',', '')) : 0)
      );
      const day = `${time.slice(6, 10)}-${time.slice(3, 5)}-${time.slice(0, 2)}`;
      daily.set(day, (daily.get(day) || 0) + 1);
    }
    expect(query.summaries[0].monthly).toHaveLength(12);
    for (const month of query.summaries[0].monthly)
      expect(month.value).toBeCloseTo(expected.get(month.month) / 40, 7);
    expect(query.summaries[0].daily.find((day) => day.day === '2025-03-30').intervals).toBe(92);
    expect(query.summaries[0].daily.find((day) => day.day === '2025-10-26').intervals).toBe(100);
    expect(daily.get('2025-03-30')).toBe(92);
    expect(daily.get('2025-10-26')).toBe(100);
  });
  test('small throwaway table answers without catalog persistence', async () => {
    const before = await call('datapoint.datasetCatalog', { operation: 'list' });
    const response = await call('dataset.turn', {
      question: 'Berechne die Summe?',
      documents: [{ name: 'Synthetic snippet', text: 'Gruppe;Wert\na;1\nb;2\nc;3\nd;4\ne;5' }],
      conversationId: 'snippet',
    });
    expect(response.responseText).toContain('nur für diese Frage');
    expect(await call('datapoint.datasetCatalog', { operation: 'list' })).toHaveLength(
      before.length
    );
  });
  test('schema-checked SQL filters constrain the entire summary and aggregate with units', async () => {
    const records = await call('datapoint.datasetCatalog', { operation: 'list' });
    const record = records[0];
    const field = 'Wirkleistung Bezug [kW]';
    const query = await call('dataset.query', {
      id: record.id,
      plan: {
        sources: [{ alias: 'table', sourceId: record.id }],
        operations: [
          { op: 'filter', field, operator: 'gt', value: 1000 },
          { op: 'aggregate', metrics: [{ fn: 'max', field, as: 'spitzenlast_rohwert' }] },
        ],
      },
    });
    expect(query.summaries[0].rows).toBe(35040);
    expect(query.summaries[0].missing).toBe(4);
    expect(query.summaries[0].integral / 1000).toBeCloseTo(3478.874, 9);
    expect(query.result).toEqual([{ spitzenlast_rohwert: 1243.7 }]);
    expect(query.responseText).not.toContain('spitzenlast_rohwert:');
    const month = await call('dataset.query', {
      id: record.id,
      plan: {
        sources: [{ alias: 'table', sourceId: record.id }],
        operations: [
          { op: 'timeBucket', field: 'Zeitstempel (Beginn)', as: 'Monat', interval: 'month' },
          { op: 'aggregate', groupBy: ['Monat'], metrics: [{ fn: 'count', as: 'Intervalle' }] },
        ],
      },
    });
    expect(month.result).toHaveLength(12);
    expect(month.result.reduce((sum, row) => sum + row.Intervalle, 0)).toBe(35040);
  });
  test('multiple sheets and inline XLSX pairs retain all data, multiline headers retain units', () => {
    const sheets = parseDatasetText(
      'Sheet: One\nGruppe;Wert\na;1\nb;2\nSheet: Two\nGruppe;Wert\na;3\nb;4'
    );
    expect(sheets.map((sheet) => [sheet.sheet, sheet.rows.length])).toEqual([
      ['One', 2],
      ['Two', 2],
    ]);
    const inline = parseDatasetText(
      Array.from({ length: 5 }, (_, i) => `Zeit: 01.01.2025 0${i}:00; Wert [kW]: ${i},1`).join('\n')
    );
    expect(inline[0].rows).toHaveLength(5);
    const headers = parseDatasetText(
      'Zeit;Wert\n(Beginn);[kW]\n01.01.2025 00:00;1,0\n01.01.2025 00:15;2,0'
    );
    expect(headers[0].profile.columns.map((column) => column.name)).toContain('Wert [kW]');
  });
  test('confidentiality prevents discovery, querying and mutation without clearance', async () => {
    const identity = meta('synthetic-private', 'synthetic-person', ['restricted']);
    await call(
      'dataset.turn',
      {
        question: 'Speichern und Daten prüfen?',
        documents: [
          { name: 'Synthetic private', text: 'ID;Wert\nsynthetic-id-a;1\nsynthetic-id-b;2' },
        ],
        conversationId: 'private',
        sensitivityLevel: 'restricted',
      },
      identity
    );
    const privateRecords = await call('datapoint.datasetCatalog', { operation: 'list' }, identity);
    expect(privateRecords).toHaveLength(1);
    expect(
      await call('datapoint.datasetCatalog', { operation: 'list' }, meta('synthetic-private'))
    ).toEqual([]);
    expect(
      (await call('dataset.query', { id: privateRecords[0].id }, meta('synthetic-private')))
        .datasets
    ).toEqual([]);
    await expect(
      call(
        'datapoint.datasetCatalog',
        { operation: 'remove', id: privateRecords[0].id },
        meta('synthetic-private')
      )
    ).rejects.toThrow();
  });
  test('foreign tenant cannot discover or read catalog, public datapoint listing excludes it', async () => {
    const records = await call('datapoint.datasetCatalog', { operation: 'list' });
    expect(
      await call('datapoint.datasetCatalog', { operation: 'list' }, meta('synthetic-b'))
    ).toEqual([]);
    expect(
      (await call('dataset.query', { id: records[0].id }, meta('synthetic-b'))).datasets
    ).toEqual([]);
    expect((await call('datapoint.list', {})).datapoints).toEqual([]);
  });
  test('corrected content gets a new version while old rows remain queryable', async () => {
    await upload('csv', true);
    const records = await call('datapoint.datasetCatalog', { operation: 'list' });
    expect(records).toHaveLength(2);
    const first = records.find((record) => record.version === 1);
    const historical = await call('dataset.query', { id: first.id, version: 1 });
    expect(historical.summaries[0].integral / 1000).toBeCloseTo(3478.874, 9);
  });
  test('semantic correction changes energy calculation without row upload', async () => {
    // Answers are keyed by the requested schema, not by call order: a late call of an earlier
    // test must not consume the correction judgement.
    const fallback = llm.generateStructured.getMockImplementation();
    llm.generateStructured.mockImplementation(async (schema, prompt) => {
      const fields = schema?.properties || {};
      if (fields.kind && fields.rowNumbers)
        return {
          kind: 'metadata',
          basis: 'Die Werte sind kWh je Viertelstunde.',
          datasetId: '',
          rowNumbers: [],
          units: [],
        };
      if (fields.timezone && fields.units)
        return {
          title: 'synthetischer-lastgang.csv',
          timezone: 'Europe/Berlin',
          units: { 'Wirkleistung Bezug [kW]': 'kWh' },
          assumptions: [],
        };
      return fallback(schema, prompt);
    });
    try {
      await call('dataset.turn', {
        question: 'Die Werte sind kWh je Viertelstunde.',
        conversationId: 'synthetic-chat',
      });
    } finally {
      llm.generateStructured.mockImplementation(fallback);
    }
    const [current] = (await call('datapoint.datasetCatalog', { operation: 'list' })).filter(
      (record) => record.current
    );
    const query = await call('dataset.query', { id: current.id });
    expect(query.summaries[0].integralUnit).toBe('kWh');
    expect(query.summaries[0].integral / 1000).toBeCloseTo((3478.874 + 0.00025) * 4, 8);
  });
  test('a corrected value of an entry is no table semantics correction', async () => {
    const { datasetCorrection } = require('../src/dataset-correction');
    const records = [
      {
        id: 'ds-register',
        title: 'register.csv',
        columns: [{ name: 'reference' }, { name: 'event_date' }],
        semantic: { units: {} },
        quality: {},
        selectedInConversations: ['synthetic-chat'],
      },
    ];
    const question = 'Korrektur: Das Versanddatum war der 11.04.2026, nicht der 14.04.2026.';
    const judged = (target) => ({
      kind: 'metadata',
      target,
      basis: 'Das Versanddatum war der 11.04.2026',
      datasetId: 'ds-register',
      rowNumbers: [],
      units: [],
    });
    llm.generateStructured.mockResolvedValueOnce(judged('entry_value'));
    expect(await datasetCorrection(records, question, 'synthetic', 'synthetic-chat')).toBeNull();
    llm.generateStructured.mockResolvedValueOnce(judged('column_meaning'));
    expect(await datasetCorrection(records, question, 'synthetic', 'synthetic-chat')).toMatchObject(
      {
        kind: 'metadata',
        datasetIds: ['ds-register'],
      }
    );
    const [schema] = llm.generateStructured.mock.calls.at(-1);
    expect(schema.required).toContain('target');
  });
  test('byte limit refuses the whole dataset', async () => {
    process.env.WORKBENCH_DATASET_MAX_BYTES = '100';
    await expect(upload()).rejects.toMatchObject({ type: 'WORKBENCH_DATASET_LIMIT' });
    delete process.env.WORKBENCH_DATASET_MAX_BYTES;
  });
  test('row and column limits reject instead of truncating', async () => {
    process.env.WORKBENCH_DATASET_MAX_ROWS = '100';
    await expect(upload()).rejects.toMatchObject({ type: 'WORKBENCH_DATASET_LIMIT' });
    delete process.env.WORKBENCH_DATASET_MAX_ROWS;
    process.env.WORKBENCH_DATASET_MAX_COLUMNS = '1';
    await expect(upload()).rejects.toMatchObject({ type: 'WORKBENCH_DATASET_LIMIT' });
    delete process.env.WORKBENCH_DATASET_MAX_COLUMNS;
  });
  test('read capability accepts no SQL, foreign plans or mutation', async () => {
    const records = await call('datapoint.datasetCatalog', { operation: 'list' });
    await expect(
      call('dataset.query', {
        id: records[0].id,
        plan: {
          sources: [{ alias: 'table', sourceId: records[0].id }],
          operations: [{ op: 'delete' }],
        },
      })
    ).rejects.toThrow();
  });
  test('delete removes all versions and physical tables', async () => {
    const records = await call('datapoint.datasetCatalog', { operation: 'list' });
    const result = await call('dataset.turn', {
      question: 'Lösch den Datensatz synthetischer-lastgang.csv.',
      conversationId: 'synthetic-chat',
    });
    expect(result.responseText).toContain('physisch gelöscht');
    expect(await call('datapoint.datasetCatalog', { operation: 'list' })).toEqual([]);
    const pool = broker.getLocalService('dataset').datasetPool;
    for (const record of records)
      expect(
        pool
          .tenant('synthetic-a')
          .prepare('SELECT name FROM sqlite_master WHERE name = ?')
          .get(record.id)
      ).toBeUndefined();
    const audits = await broker.getLocalService('datapoint').db.allDocs({
      startkey: 'dataset-audit:',
      endkey: 'dataset-audit:\uffff',
      include_docs: true,
    });
    expect(
      audits.rows.some(
        (row) => row.doc.kind === 'deleted' && row.doc.actorId === 'synthetic-person-a'
      )
    ).toBe(true);
  });
  test('deleted attachment replay neither recreates it nor deletes a different dataset', async () => {
    const replayed = await upload('pairs');
    expect(replayed.handled).toBe(false);
    expect(replayed.documents).toEqual([]);
    await call('dataset.turn', {
      question: 'Bitte speichern.',
      documents: [{ name: 'andere-synthetische-tabelle.csv', text: 'Tag;Wert\nA;2\nB;4' }],
      conversationId: 'synthetic-other-chat',
    });
    const repeatedDelete = await call('dataset.turn', {
      question: 'Lösch den Datensatz synthetischer-lastgang.csv.',
      documents: [{ name: 'synthetischer-lastgang.csv', text: generateDatasetFixture('markdown') }],
      conversationId: 'synthetic-chat',
    });
    expect(repeatedDelete.responseText).toContain('kein zugänglicher Datensatz');
    const records = await call('datapoint.datasetCatalog', { operation: 'list' });
    expect(records).toHaveLength(1);
    expect(records[0].sourceName).toBe('andere-synthetische-tabelle.csv');
    const newContent = await call('dataset.turn', {
      question: 'Wie hoch war das Maximum in synthetischer-lastgang.csv?',
      documents: [
        { name: 'synthetischer-lastgang.csv', text: generateDatasetFixture('csv') },
        {
          name: 'synthetischer-lastgang.csv',
          text: 'Zeit;Wert [kW]\n01.01.2026 00:00;2\n01.01.2026 00:15;4',
        },
      ],
      conversationId: 'synthetic-chat',
    });
    expect(newContent.confirmations).toHaveLength(1);
    const answer = await call('dataset.query', {
      id: newContent.datasetIds[0],
      question: 'Maximum?',
    });
    expect(answer.responseText).toContain('4 kW');
    const current = await call('datapoint.datasetCatalog', { operation: 'list' });
    expect(current).toHaveLength(2);
    expect(
      current.find((record) => record.sourceName === 'synthetischer-lastgang.csv').rowCount
    ).toBe(2);
  });
});
