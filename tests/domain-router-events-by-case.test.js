'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const PouchDB = require('pouchdb');
PouchDB.plugin(require('pouchdb-find'));
const { methods } = require('../services/domain-router.service');

// BM-001 on 772e86eb: every chat turn read the whole event store for its case's events. The
// events now come through an index on cetCaseId, built in the background on a chat turn; until it
// is ready, and on read-only requests, the scan gives the same result. Synthetic data only.
describe('events by case', () => {
  let dir;
  let service;
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-events-by-case-'));
    const eventsDb = new PouchDB(path.join(dir, 'events'));
    await eventsDb.bulkDocs([
      { _id: 'e1', cetCaseId: 'case-a', tenantId: 't', deliveryState: 'pending' },
      { _id: 'e2', cetCaseId: 'case-b', tenantId: 't', deliveryState: 'pending' },
      { _id: 'e3', cetCaseId: 'case-a', tenantId: 't', deliveryState: 'delivered' },
      { _id: 'case-audit:x', cetCaseId: 'case-a', tenantId: 't', kind: 'observed' },
      { _id: 'e4', cetCaseId: 'case-a', tenantId: 't', deliveryState: 'acknowledged' },
    ]);
    service = { eventsDb, logger: { warn: jest.fn() } };
  });
  afterAll(async () => {
    await service.eventsDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const ids = (docs) => docs.map((doc) => doc._id).sort();

  test('a read-only request scans and writes no index', async () => {
    expect(ids(await methods.eventsForCases.call(service, ['case-a']))).toEqual(['e1', 'e3']);
    expect(service.eventsByCaseIndex).toBeUndefined();
  });

  test('a chat turn starts the index; afterwards the same events come through it', async () => {
    const first = await methods.eventsForCases.call(service, ['case-a'], { buildIndex: true });
    expect(ids(first)).toEqual(['e1', 'e3']);
    await service.eventsByCaseIndex;
    expect(service.eventsByCaseReady).toBe(true);
    expect(ids(await methods.eventsForCases.call(service, ['case-a', 'case-b']))).toEqual([
      'e1',
      'e2',
      'e3',
    ]);
    expect(await methods.eventsForCases.call(service, [])).toEqual([]);
  });

  test('after a restart, an existing index is used from the first chat turn on', async () => {
    const restarted = { eventsDb: service.eventsDb, logger: { warn: jest.fn() } };
    const docs = await methods.eventsForCases.call(restarted, ['case-b'], { buildIndex: true });
    expect(restarted.eventsByCaseReady).toBe(true);
    expect(ids(docs)).toEqual(['e2']);
  });

  test('a read-only request after a restart uses the existing index without creating one', async () => {
    const restarted = { eventsDb: service.eventsDb, logger: { warn: jest.fn() } };
    const docs = await methods.eventsForCases.call(restarted, ['case-a']);
    expect(restarted.eventsByCaseReady).toBe(true);
    expect(restarted.eventsByCaseIndex).toBeUndefined();
    expect(ids(docs)).toEqual(['e1', 'e3']);
  });
  test('after a restart, a chat turn neither re-creates the index nor scans the store', async () => {
    const eventsDb = {
      getIndexes: service.eventsDb.getIndexes.bind(service.eventsDb),
      find: service.eventsDb.find.bind(service.eventsDb),
      createIndex: jest.fn(() => new Promise(() => {})),
      allDocs: jest.fn(),
    };
    const restarted = { eventsDb, logger: { warn: jest.fn() } };
    const docs = await methods.eventsForCases.call(restarted, ['case-a'], { buildIndex: true });
    expect(ids(docs)).toEqual(['e1', 'e3']);
    expect(eventsDb.createIndex).not.toHaveBeenCalled();
    expect(eventsDb.allDocs).not.toHaveBeenCalled();
  });
});
