'use strict';

// Rows whose content the viewer may not read take the summary-only branch of the case list; the
// visibility rule itself is not changed here, so the test marks such cases explicitly.
const mockRestrictedCases = new Set();
jest.mock('../src/case-linking', () => {
  const actual = jest.requireActual('../src/case-linking');
  return {
    ...actual,
    rawContentAllowed: (p, state) =>
      actual.rawContentAllowed(p, state) && !mockRestrictedCases.has(state.cetCaseId),
  };
});

const { createCaseBroker } = require('./helpers/case-linking-broker');
const { applyCaseUpdate, createCaseState } = require('../src/case-state');
const { OWNER_GAP, RESTRICTED, UNKNOWN } = require('../src/case-core-status');

const FACTS = ['status', 'route', 'deadline', 'evidenceGaps', 'nextStep', 'reviewBoundary'];
const key = (tenant, id) => `${encodeURIComponent(tenant)}:${encodeURIComponent(id)}`;

// RFP FR-UI-002: GET /api/workbench/cases shows the core status of every case in the list.
describe('GET /api/workbench/cases core status', () => {
  let app;
  beforeAll(async () => {
    app = await createCaseBroker();
    await app.broker.start();
  });
  afterAll(() => app.cleanup());
  afterEach(() => mockRestrictedCases.clear());

  const saveState = (caseId, caseState) =>
    app.workbench.store.saveCaseState({ tenantId: 'tenant-a', caseId, caseState });
  const list = async (params = {}) => (await app.call('workbench.cases.list', params)).items;

  test('each row keeps its old fields and adds the seven core facts', async () => {
    const routed = await app.create([{ kind: 'reference-a', value: 'ANON-CORE-1' }]);
    const open = await app.create([{ kind: 'reference-a', value: 'ANON-CORE-2' }]);
    await saveState(
      routed.cetCaseId,
      applyCaseUpdate(
        createCaseState(),
        {
          workIntent: {
            object: 'Zählpunkt ZP-SYN-1',
            task: 'prüfen',
            primaryRoute: 'Funktion Messwesen',
            confidence: 0.9,
            deadline: '2026-12-31',
          },
        },
        { turn: 1 }
      )
    );
    await saveState(
      open.cetCaseId,
      applyCaseUpdate(
        createCaseState(),
        { workIntent: { object: 'Rechnung SYN-2', task: 'prüfen' } },
        { turn: 1 }
      )
    );
    const items = await list();
    const byId = new Map(items.map((item) => [item.caseId, item]));
    for (const item of [byId.get(routed.cetCaseId), byId.get(open.cetCaseId)]) {
      expect(item).toMatchObject({
        title: expect.any(String),
        primaryDomain: expect.any(String),
        readinessState: expect.any(String),
        status: expect.any(String),
        severity: expect.any(String),
      });
      for (const fact of FACTS) expect(item.core[fact].label).toEqual(expect.any(String));
      expect(item.core.line).toEqual(expect.any(String));
    }
    expect(byId.get(routed.cetCaseId).core.route.label).toBe('Funktion Messwesen');
    expect(byId.get(routed.cetCaseId).core.deadline).toMatchObject({ value: '2026-12-31' });
    // Negative case of the desk review: unknown deadline and open responsibility are explicit.
    expect(byId.get(open.cetCaseId).core.deadline.label).toBe(UNKNOWN);
    expect(byId.get(open.cetCaseId).core.route.label).toBe(OWNER_GAP);
  });

  test('a summary-only row gets "nicht einsehbar" and no case content', async () => {
    const hidden = await app.create([{ kind: 'reference-a', value: 'ANON-CORE-3' }]);
    await saveState(
      hidden.cetCaseId,
      applyCaseUpdate(
        createCaseState(),
        {
          workIntent: {
            object: 'Zählpunkt ZP-SYN-SECRET',
            task: 'prüfen',
            primaryRoute: 'Funktion Geheim',
            deadline: '2026-12-24',
          },
        },
        { turn: 1 }
      )
    );
    mockRestrictedCases.add(hidden.cetCaseId);
    const item = (await list()).find((row) => row.caseId === hidden.cetCaseId);
    expect(item.core.contentVisible).toBe(false);
    for (const fact of FACTS) expect(item.core[fact].label).toBe(RESTRICTED);
    const serialized = JSON.stringify(item.core);
    for (const secret of ['ZP-SYN-SECRET', 'Funktion Geheim', '2026-12-24'])
      expect(serialized).not.toContain(secret);
  });

  test('a page of 100 rows out of 200 cases reads the case states once', async () => {
    const seed = await app.create([{ kind: 'reference-a', value: 'ANON-CORE-SEED' }]);
    const doc = await app.router.db.get(key('tenant-a', seed.cetCaseId));
    const ids = Array.from({ length: 200 }, (_, index) => `case-core-load-${index}`);
    const seededAt = Date.now() + 86400000;
    await app.router.db.bulkDocs(
      ids.map((cetCaseId, index) => {
        const { _rev, ...rest } = doc;
        return {
          ...structuredClone(rest),
          _id: key('tenant-a', cetCaseId),
          cetCaseId,
          // A day ahead of the clock, whenever the test runs, so the seeded cases sort first; a
          // fixed date that the clock reaches lets the other tests' cases into the page (CI red
          // from 2027-01-01 00:03 UTC).
          updatedAt: new Date(seededAt + index * 1000).toISOString(),
        };
      })
    );
    for (const caseId of ids)
      await saveState(
        caseId,
        applyCaseUpdate(
          createCaseState(),
          { workIntent: { object: `Vorgang SYN-${caseId}`, task: 'prüfen' } },
          { turn: 1 }
        )
      );
    const reads = jest.spyOn(app.workbench.store, 'getCaseStates');
    const single = jest.spyOn(app.workbench.store, 'getCaseState');
    const started = performance.now();
    const items = await list({ limit: 100 });
    const elapsed = performance.now() - started;
    expect(items).toHaveLength(100);
    expect(items.every((item) => item.core.caseStateAvailable)).toBe(true);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(single).not.toHaveBeenCalled();
    // Measured about 50-80 ms locally for the whole list call over 200+ cases (40-70 ms with
    // the core block stubbed out); the bound catches a per-row state read, not normal variance.
    expect(elapsed).toBeLessThan(5000);
    reads.mockRestore();
    single.mockRestore();
  });
});
