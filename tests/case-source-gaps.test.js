'use strict';

// RFP IR-005 (synthetic): a source that fails in a turn leaves a visible gap in the case, keeps it
// at review, counts its retries and is reported once to the responsible role when it persists.

const gaps = require('../src/case-source-gaps');
const {
  createCaseState,
  envelopeOf,
  normalizeCaseState,
  readinessOf,
  readinessNote,
} = require('../src/case-state');

const read = (source, status) => ({ source, called: true, status, hitCount: 0, ms: 5 });
const at = (minute) => `2026-12-21T10:${String(minute).padStart(2, '0')}:00.000Z`;
// A case ready for processing: a task, a named route and evidence seen in a source.
const readyCase = (extra = {}) =>
  normalizeCaseState({
    ...createCaseState(),
    turn: 2,
    workIntent: { ...createCaseState().workIntent, task: 'Prüfung SYN-1', primaryRoute: 'Team A' },
    evidence: [{ id: 'E1', kind: 'source_observed', source: 'Dokument SYN', content: 'SYN' }],
    ...extra,
  });

describe('source gaps of a case', () => {
  test('a failed source adds an entry; the next failed read counts a retry', () => {
    const first = gaps.trackSourceGaps(
      createCaseState(),
      [read('tenant-memory', 'unavailable'), read('documents', 'available')],
      { at: at(1), reference: 'ref-turn-0001' }
    );
    expect(first.sourceOutages).toEqual([
      {
        source: 'tenant-memory',
        status: 'unavailable',
        attempts: 1,
        firstAt: at(1),
        lastAt: at(1),
        reference: 'ref-turn-0001',
      },
    ]);
    const second = gaps.trackSourceGaps(first, [read('tenant-memory', 'timeout')], {
      at: at(2),
      reference: 'ref-turn-0002',
    });
    expect(second.sourceOutages[0]).toMatchObject({
      status: 'timeout',
      attempts: 2,
      firstAt: at(1),
      lastAt: at(2),
      reference: 'ref-turn-0002',
    });
  });

  test('a source that answers again, with or without hits, has recovered', () => {
    const open = gaps.trackSourceGaps(
      createCaseState(),
      [read('tenant-memory', 'timeout'), read('knowledge-rag', 'unavailable')],
      { at: at(1) }
    );
    const recovered = gaps.trackSourceGaps(
      open,
      [read('tenant-memory', 'missing'), read('knowledge-rag', 'available')],
      { at: at(2) }
    );
    expect(recovered.sourceOutages).toEqual([]);
  });

  test('a failure after recovery is a new episode without the earlier report', () => {
    const reported = {
      ...createCaseState(),
      sourceOutages: [
        {
          source: 'documents',
          status: 'unavailable',
          attempts: 3,
          firstAt: at(1),
          lastAt: at(3),
          reference: 'ref-a',
          escalatedItemId: 'item-1',
        },
      ],
    };
    const recovered = gaps.trackSourceGaps(reported, [read('documents', 'available')]);
    const again = gaps.trackSourceGaps(recovered, [read('documents', 'unavailable')], {
      at: at(9),
    });
    expect(again.sourceOutages).toEqual([
      expect.objectContaining({ source: 'documents', attempts: 1, firstAt: at(9) }),
    ]);
    expect(again.sourceOutages[0].escalatedItemId).toBeUndefined();
  });

  test('reused or skipped reads change nothing; failed and answered in one turn stays open', () => {
    const open = gaps.trackSourceGaps(createCaseState(), [read('datapoint', 'timeout')]);
    const reused = gaps.trackSourceGaps(open, [
      { source: 'datapoint', called: false, status: 'timeout' },
      { source: 'datapoint', called: false, status: 'skipped' },
    ]);
    expect(reused).toBe(open);
    const mixed = gaps.trackSourceGaps(open, [
      read('datapoint', 'available'),
      read('datapoint', 'unavailable'),
    ]);
    expect(mixed.sourceOutages[0].attempts).toBe(2);
    expect(gaps.trackSourceGaps(null, [read('datapoint', 'timeout')])).toBeNull();
  });

  test('a new case state starts without gaps and keeps them through normalization', () => {
    expect(createCaseState().sourceOutages).toEqual([]);
    const open = gaps.trackSourceGaps(createCaseState(), [read('cases', 'unavailable')]);
    expect(normalizeCaseState(open).sourceOutages).toHaveLength(1);
  });
});

describe('readiness while a gap is open', () => {
  test('a gap caps the case at review and names what is missing and blocked', () => {
    expect(readinessOf(readyCase()).level).toBe('processing');
    const state = gaps.trackSourceGaps(readyCase(), [read('tenant-memory', 'unavailable')]);
    const readiness = readinessOf(state);
    expect(readiness.level).toBe('review');
    expect(readiness.ruleVersion).toBe('readiness-3');
    expect(readiness.missing[0]).toBe('Tenant-Gedächtnis wieder erreichbar');
    expect(readiness.blocked).toContain(
      'bestätigte Einordnung oder Route, solange eine Quelle fehlt'
    );
    const note = readinessNote(readiness);
    expect(note).toContain('Tenant-Gedächtnis wieder erreichbar');
    expect(note).not.toContain('tenant-memory');
  });

  test('a case in triage stays in triage; after recovery the cap is gone', () => {
    const triage = gaps.trackSourceGaps(createCaseState(), [read('documents', 'timeout')]);
    expect(readinessOf(triage).level).toBe('triage');
    const open = gaps.trackSourceGaps(readyCase(), [read('documents', 'timeout')]);
    const recovered = gaps.trackSourceGaps(open, [read('documents', 'missing')]);
    expect(readinessOf(recovered).level).toBe('processing');
    expect(readinessOf(recovered).blocked).not.toContain(
      'bestätigte Einordnung oder Route, solange eine Quelle fehlt'
    );
  });

  test('the route stays provisional while a gap is open', () => {
    expect(envelopeOf(readyCase()).route.provisional).toBeUndefined();
    const open = gaps.trackSourceGaps(readyCase(), [read('knowledge-gateway', 'unavailable')]);
    expect(envelopeOf(open).route).toMatchObject({ provisional: true, sourceGap: true });
  });
});

describe('safe-state note', () => {
  test('names the sources by their German label, never by an internal id', () => {
    const state = gaps.trackSourceGaps(createCaseState(), [
      read('tenant-memory', 'unavailable'),
      read('willi-mako', 'timeout'),
      read('internal-source-x9', 'unavailable'),
    ]);
    const note = gaps.safeStateNote(state);
    expect(note).toBe(
      'Sicherer Zustand: Solange Tenant-Gedächtnis, Marktkommunikationswissen und eine weitere ' +
        'Quelle nicht erreichbar sind, bleiben Einordnung und Route vorläufig; nichts wird ' +
        'freigegeben oder versendet.'
    );
    expect(note).not.toMatch(/tenant-memory|willi-mako|internal-source-x9/u);
  });

  test('one source reads in the singular; no gap, no note', () => {
    const state = gaps.trackSourceGaps(createCaseState(), [read('documents', 'unavailable')]);
    expect(gaps.safeStateNote(state)).toContain('Solange Dokumente nicht erreichbar ist,');
    expect(gaps.safeStateNote(createCaseState())).toBe('');
    expect(gaps.safeStateNote(null)).toBe('');
  });
});

describe('report of a persistent gap', () => {
  const env = {};
  const NOW = Date.parse('2026-12-21T10:00:00.000Z');
  const turns = (count, call, logger) =>
    Array.from({ length: count }).reduce(
      async (previous, _, index) => {
        const { caseState, notes } = await previous;
        const tracked = gaps.trackSourceGaps(caseState, [read('tenant-memory', 'unavailable')], {
          at: at(index + 1),
          reference: `ref-turn-000${index + 1}`,
        });
        const report = await gaps.reportPersistentGaps(call, {
          caseId: 'SYN-CASE-1',
          caseState: tracked,
          logger,
          env,
          now: NOW,
        });
        return { caseState: report.caseState, notes: [...notes, report.note] };
      },
      Promise.resolve({ caseState: createCaseState(), notes: [] })
    );

  test('reported exactly once when the retry limit is reached, with names and counts only', async () => {
    const call = jest.fn(async () => ({ item: { id: 'item-42' } }));
    const { caseState, notes } = await turns(5, call);
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith('hitl.create', {
      kind: 'source-outage',
      responsibleRole: 'ROLE_TENANT_ADMIN',
      requiredResolverRoles: ['ROLE_TENANT_ADMIN'],
      severity: 'warning',
      dueAt: '2026-12-22T10:00:00.000Z',
      originService: 'workbench',
      originAction: 'source-outage',
      payload: {
        caseId: 'SYN-CASE-1',
        source: 'Tenant-Gedächtnis',
        attempts: 3,
        firstAt: at(1),
        reference: 'ref-turn-0003',
      },
    });
    expect(caseState.sourceOutages[0]).toMatchObject({ attempts: 5, escalatedItemId: 'item-42' });
    expect(notes.filter(Boolean)).toEqual([
      'Tenant-Gedächtnis ist nach wiederholten Versuchen weiterhin nicht erreichbar; ich habe ' +
        'das an die zuständige Rolle (ROLE_TENANT_ADMIN) gemeldet.',
    ]);
    expect(notes.findIndex(Boolean)).toBe(2);
  });

  test('a failing report never breaks the turn and is tried again with the next turn', async () => {
    const logger = { warn: jest.fn() };
    const call = jest
      .fn()
      .mockRejectedValueOnce(new Error('hitl down'))
      .mockResolvedValue({ item: { id: 'item-7' } });
    const { caseState, notes } = await turns(4, call, logger);
    expect(call).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith('Source gap report failed: hitl down');
    expect(caseState.sourceOutages[0].escalatedItemId).toBe('item-7');
    expect(notes.findIndex(Boolean)).toBe(3);
  });

  test('limit and role follow the environment', async () => {
    const call = jest.fn(async () => ({ item: { id: 'item-1' } }));
    const state = gaps.trackSourceGaps(createCaseState(), [read('cases', 'timeout')]);
    const custom = { CET_SOURCE_OUTAGE_RETRY_LIMIT: '1', CET_SOURCE_OUTAGE_ROLE: 'ROLE_OPS' };
    const report = await gaps.reportPersistentGaps(call, {
      caseId: 'SYN-CASE-2',
      caseState: state,
      env: custom,
      now: NOW,
    });
    expect(call.mock.calls[0][1]).toMatchObject({
      responsibleRole: 'ROLE_OPS',
      requiredResolverRoles: ['ROLE_OPS'],
    });
    expect(report.note).toContain('(ROLE_OPS)');
    expect(gaps.retryLimit({})).toBe(3);
    expect(gaps.retryLimit({ CET_SOURCE_OUTAGE_RETRY_LIMIT: '0' })).toBe(3);
    const below = await gaps.reportPersistentGaps(call, { caseState: state, env: {}, now: NOW });
    expect(below).toEqual({ caseState: state, note: '' });
  });
});
