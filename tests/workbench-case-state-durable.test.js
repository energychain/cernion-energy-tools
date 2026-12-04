'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const PouchDB = require('pouchdb');
const { WorkbenchStore } = require('../src/workbench-store');
const { applyCaseUpdate, createCaseState, envelopeOf } = require('../src/case-state');

test('the case state is kept per case beyond the pending turn (FR-AUD-001)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-case-state-'));
  const turnMemoryDb = new PouchDB(path.join(dir, 'turn-memory'));
  const store = new WorkbenchStore({ turnMemoryDb });
  try {
    const state = applyCaseUpdate(createCaseState(), {
      workIntent: {
        object: 'Zählpunkt ZP-SYN-42',
        task: 'Messwert klären',
        processFamily: 'Messwesen',
      },
    });
    expect(await store.getCaseState({ tenantId: 't', caseId: 'c1' })).toBeNull();
    await store.saveCaseState({ tenantId: 't', caseId: 'c1', caseState: state });
    await store.saveCaseState({ tenantId: 't', caseId: 'c1', caseState: { ...state, turn: 2 } });
    await store.saveCaseState({ tenantId: 'other', caseId: 'c1', caseState: state });
    const loaded = await store.getCaseState({ tenantId: 't', caseId: 'c1' });
    expect(loaded.turn).toBe(2);
    expect(envelopeOf(loaded).processFamily).toBe('Messwesen');
    const listed = await store.listCaseStates({ tenantId: 't' });
    expect(listed.map((doc) => [doc.tenantId, doc.caseId])).toEqual([['t', 'c1']]);
  } finally {
    await turnMemoryDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
