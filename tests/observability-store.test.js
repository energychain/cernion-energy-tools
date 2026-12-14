'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

describe('observability store reads and prunes by time-ordered ids, without Mango indexes', () => {
  let store;
  let dir;

  beforeEach(async () => {
    jest.resetModules();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-store-'));
    const PouchDB = require('pouchdb');
    PouchDB.plugin(require('pouchdb-find'));
    // A store written by an earlier version: its five Mango indexes exist.
    const legacy = new PouchDB(path.join(dir, 'db'));
    for (const fields of [
      ['docType', 'timestamp'],
      ['docType', 'service', 'timestamp'],
      ['docType', 'level', 'timestamp'],
      ['docType', 'action', 'timestamp'],
      ['docType', 'status', 'timestamp'],
    ])
      await legacy.createIndex({ index: { fields } });
    await legacy.close();
    store = require('../src/observability-store');
    store.configure({ dbPath: path.join(dir, 'db'), logRetentionDays: 1 });
  });

  afterEach(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60000).toISOString();

  test('lists newest first with filters and a time range', async () => {
    store.captureLog({ level: 'error', service: 'a', message: 'old', timestamp: at(120) });
    store.captureLog({ level: 'info', service: 'a', message: 'info', timestamp: at(5) });
    store.captureLog({ level: 'error', service: 'b', message: 'other', timestamp: at(4) });
    store.captureLog({ level: 'error', service: 'a', message: 'new', timestamp: at(1) });
    await store.flush();
    const errors = await store.listLogs({ level: 'error', service: 'a' });
    expect(errors.map((row) => row.message)).toEqual(['new', 'old']);
    const recent = await store.listLogs({ sinceMinutes: 30 });
    expect(recent.map((row) => row.message)).toEqual(['new', 'other', 'info']);
    expect(await store.listMetrics({})).toEqual([]);
  });

  test('prunes entries older than the retention and drops the earlier indexes', async () => {
    const db = await store.init();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await db.getIndexes()).indexes.filter((index) => index.ddoc)).toEqual([]);
    store.captureLog({ message: 'expired', timestamp: at(3 * 24 * 60) });
    store.captureLog({ message: 'kept', timestamp: at(1) });
    await store.flush();
    expect((await store.listLogs({})).map((row) => row.message)).toEqual(['kept']);
    const { rows } = await db.allDocs({ startkey: 'log:', endkey: 'log:￿' });
    expect(rows).toHaveLength(1);
  });
});
