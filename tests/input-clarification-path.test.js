'use strict';

const inputs = require('../src/input-clarification');
const { prepareFileTurn } = require('../src/file-channel-turn');
const { extractOriginal } = require('../src/file-channel-extract');
const {
  applyCaseUpdate,
  caseStateView,
  createCaseState,
  readinessOf,
} = require('../src/case-state');
const { createCaseBroker, auth } = require('./helpers/case-linking-broker');

// Synthetic data only. RFP FR-INT-005: inputs CET cannot process reach a defined clarification
// path with an owner (or the owner gap), a next step, a deadline and an escalation.
const RECORDED = new Date('2026-12-01T08:00:00.000Z');
const HOURS_48 = '2026-12-03T08:00:00.000Z';
const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

const unreadable = (name, fileId = null, message = 'Die Datei ist beschädigt.') =>
  inputs.unreadableIssue({ name, fileId }, new Error(message));

// A case ready for processing: task, named responsibility, evidence seen in a source.
function namedCase() {
  return applyCaseUpdate(
    createCaseState(),
    {
      workIntent: { object: 'Zählpunkt ZP-SYN-7', task: 'prüfen', primaryRoute: 'Messwesen' },
      evidence: [{ ref: 'd1', kind: 'source_observed', source: 'Dokument', content: 'Wert 7' }],
    },
    { turn: 1 }
  );
}
// A case with a task but no named responsibility (owner gap).
function ownerlessCase() {
  return applyCaseUpdate(
    createCaseState(),
    { workIntent: { object: 'Anlage SYN-X', task: 'einordnen' } },
    { turn: 1 }
  );
}
const withIssue = (state, issue, now = RECORDED) =>
  inputs.recordInputs(state, { issues: [issue], now });

afterEach(() => {
  delete process.env.CET_INPUT_CLARIFICATION_HOURS;
  delete process.env.CET_INPUT_CLARIFICATION_ESCALATION;
  delete process.env.CET_TRIAGE_ROLE;
});

describe('(a) readiness with an open input clarification', () => {
  test('an open input caps the level at review and is named as missing', () => {
    const ready = namedCase();
    expect(readinessOf(ready).level).toBe('processing');
    const state = withIssue(ready, unreadable('scan.pdf'));
    const readiness = readinessOf(state);
    expect(readiness.level).toBe('review');
    expect(readiness.missing[0]).toBe('lesbare Fassung von „scan.pdf“');
    expect(readiness.met).not.toContain('Eingangsklärung abgeschlossen');
    expect(readiness.ruleVersion).toBe('readiness-3');
  });

  test('a triage case stays triage; the owner gap comes before the input', () => {
    const state = withIssue(ownerlessCase(), unreadable('scan.pdf'));
    const readiness = readinessOf(state);
    expect(readiness.level).toBe('triage');
    expect(readiness.missing.slice(0, 2)).toEqual([
      'eine benannte zuständige Stelle',
      'lesbare Fassung von „scan.pdf“',
    ]);
  });

  test('a resolved input releases the cap and is named as met', () => {
    const open = withIssue(namedCase(), unreadable('scan.pdf'));
    const resolved = inputs.recordInputs(
      { ...open, turn: 2 },
      { documents: [{ name: 'scan.pdf', reference: { fileId: B, processingStatus: 'extracted' } }] }
    );
    const readiness = readinessOf(resolved);
    expect(readiness.level).toBe('processing');
    expect(readiness.met).toContain('Eingangsklärung abgeschlossen');
    expect(readiness.missing).not.toContain('lesbare Fassung von „scan.pdf“');
    // A case that never had an input issue claims nothing about its inputs.
    expect(readinessOf(namedCase()).met).not.toContain('Eingangsklärung abgeschlossen');
  });
});

describe('(b) clarification path', () => {
  test('owner from the route, next step and deadline from the recording time', () => {
    const state = withIssue(namedCase(), unreadable('scan.pdf', A));
    expect(state.inputIssues[0]).toMatchObject({
      recordedAt: RECORDED.toISOString(),
      attempts: 1,
      fileId: A,
    });
    const [row] = caseStateView(state).eingangsklaerung;
    expect(row).toMatchObject({
      name: 'scan.pdf',
      owner: 'Messwesen',
      ownerGap: false,
      nextStep: expect.stringContaining('lesbare Fassung'),
      dueAt: HOURS_48,
      escalation: null,
    });
    process.env.CET_INPUT_CLARIFICATION_HOURS = '2';
    expect(caseStateView(state).eingangsklaerung[0].dueAt).toBe('2026-12-01T10:00:00.000Z');
  });

  test('the path names the escalation point of the organisation model before it is overdue', () => {
    const state = withIssue(namedCase(), unreadable('scan.pdf', A));
    const route = { primary: 'Abrechnung', escalation: 'Teamleitung Abrechnung' };
    expect(inputs.openInputs(state, { route })[0]).toMatchObject({
      owner: 'Abrechnung',
      escalatesTo: 'Teamleitung Abrechnung',
      escalation: null,
    });
    // Without a named point, or without a responsible function, none is derived.
    expect(
      inputs.openInputs(state, { route: { primary: 'Abrechnung' } })[0].escalatesTo
    ).toBeNull();
    const gap = { primary: '', ownerGap: true, escalation: 'Teamleitung Abrechnung' };
    expect(inputs.openInputs(state, { route: gap })[0].escalatesTo).toBeNull();
  });

  test('without a named responsibility the path names the gap, never an owner', () => {
    const [row] = caseStateView(
      withIssue(ownerlessCase(), unreadable('scan.pdf'))
    ).eingangsklaerung;
    expect(row).toMatchObject({ owner: null, ownerGap: true });
  });

  test('an issue stored before recording times were kept has no derived deadline', () => {
    const legacy = {
      ...namedCase(),
      inputIssues: [{ name: 'alt.pdf', status: 'unreadable', reason: 'x', atTurn: 1 }],
    };
    const [row] = inputs.inputRecord(legacy, { route: { primary: 'Messwesen' } });
    expect(row).toMatchObject({ dueAt: null, overdue: false, attempts: 1 });
  });

  test('an overdue issue escalates once to the triage role, idempotently', async () => {
    process.env.CET_TRIAGE_ROLE = 'ROLE_TRIAGE';
    const call = jest.fn(async () => ({ item: { id: 'hitl-1' } }));
    const state = withIssue(namedCase(), unreadable('scan.pdf', A));
    const early = await inputs.escalateInputs(
      { call },
      {},
      {
        caseId: 'c1',
        caseState: state,
        now: new Date('2026-12-02T08:00:00.000Z'),
      }
    );
    expect(call).not.toHaveBeenCalled();
    expect(early.caseState).toBe(state);
    const later = new Date('2026-12-03T09:00:00.000Z');
    const first = await inputs.escalateInputs(
      { call },
      { tenantId: 't' },
      {
        caseId: 'c1',
        caseState: state,
        now: later,
      }
    );
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith(
      'hitl.create',
      expect.objectContaining({
        kind: 'input_clarification',
        responsibleRole: 'ROLE_TRIAGE',
        payload: expect.objectContaining({
          caseId: 'c1',
          fileId: A,
          name: 'scan.pdf',
          owner: 'Messwesen',
          ownerGap: false,
          dueAt: HOURS_48,
          escalationReason: 'overdue',
          approval: false,
        }),
      }),
      { meta: { tenantId: 't' } }
    );
    expect(first.caseState.inputIssues[0].escalation).toEqual({
      hitlItemId: 'hitl-1',
      at: later.toISOString(),
      reason: 'overdue',
    });
    expect(first.note).toContain('„scan.pdf“ an ROLE_TRIAGE übergeben');
    const second = await inputs.escalateInputs(
      { call },
      {},
      {
        caseId: 'c1',
        caseState: first.caseState,
        now: new Date('2026-12-05T09:00:00.000Z'),
      }
    );
    expect(call).toHaveBeenCalledTimes(1);
    expect(second.note).toBe('');
    const [row] = inputs.inputRecord(first.caseState, {
      route: { primary: 'Messwesen' },
      now: later,
    });
    expect(row).toMatchObject({ overdue: true, escalation: { hitlItemId: 'hitl-1' } });
  });

  test('the access role of the responsible function receives the item when the model names it', async () => {
    const call = jest.fn(async () => ({ item: { id: 'hitl-2' } }));
    const state = {
      ...withIssue(namedCase(), unreadable('scan.pdf')),
      orgRoute: {
        version: 3,
        acting: { function: 'Messwesen', accessRole: 'ROLE_MESSWESEN', rights: ['execute'] },
        gaps: [],
      },
    };
    await inputs.escalateInputs(
      { call },
      {},
      {
        caseId: 'c1',
        caseState: state,
        now: new Date('2026-12-04T00:00:00.000Z'),
      }
    );
    expect(call.mock.calls[0][1]).toMatchObject({ responsibleRole: 'ROLE_MESSWESEN' });
  });

  test('a failed HITL call keeps the issue open for a later turn; switched off creates nothing', async () => {
    const failing = jest.fn(async () => {
      throw new Error('hitl unavailable');
    });
    const state = withIssue(ownerlessCase(), unreadable('scan.pdf'));
    const result = await inputs.escalateInputs(
      { call: failing },
      {},
      {
        caseId: 'c1',
        caseState: state,
      }
    );
    expect(result.caseState).toBe(state);
    expect(result.caseState.inputIssues[0].escalation).toBeUndefined();
    process.env.CET_INPUT_CLARIFICATION_ESCALATION = 'off';
    const call = jest.fn();
    await inputs.escalateInputs({ call }, {}, { caseId: 'c1', caseState: state });
    expect(call).not.toHaveBeenCalled();
  });
});

describe('(c) resubmission versioning', () => {
  test('attempts count unreadable resubmissions; the readable version resolves with its reference', () => {
    const first = withIssue(namedCase(), unreadable('scan.pdf', A));
    const again = inputs.recordInputs(
      { ...first, turn: 2 },
      { issues: [unreadable('scan.pdf', null, 'Wieder unlesbar.')], now: new Date() }
    );
    // The input stays untouched; the deadline keeps the first recording time.
    expect(first.inputIssues[0].attempts).toBe(1);
    expect(again.inputIssues).toHaveLength(1);
    expect(again.inputIssues[0]).toMatchObject({
      attempts: 2,
      atTurn: 2,
      reason: 'Wieder unlesbar.',
      recordedAt: RECORDED.toISOString(),
      fileId: A,
    });
    const resolved = inputs.recordInputs(
      { ...again, turn: 3 },
      {
        documents: [
          {
            name: 'scan.pdf',
            reference: { fileId: B, hash: B, processingStatus: 'extracted' },
          },
        ],
      }
    );
    expect(resolved.inputIssues[0]).toMatchObject({
      status: 'resolved',
      resolvedAtTurn: 3,
      resolvedBy: { fileId: B, hash: B },
      attempts: 2,
    });
    expect(inputs.inputRecord(resolved)[0]).toMatchObject({
      fileId: A,
      resolvedBy: { fileId: B, hash: B },
    });
  });

  test('an inline resubmission without a stored original is kept with its text fingerprint', () => {
    const open = withIssue(namedCase(), unreadable('SYN-Rechnung.pdf'));
    const resolved = inputs.recordInputs(
      { ...open, turn: 2 },
      { documents: [{ id: '1', name: 'SYN-Rechnung.pdf', text: 'Rechnung SYN-7: 120 kWh' }] }
    );
    const { resolvedBy } = inputs.inputRecord(resolved)[0];
    expect(resolvedBy.fileId).toBeNull();
    expect(resolvedBy.textHash).toMatch(/^[0-9a-f]{64}$/u);
  });

  test('a readable version under another name resolves the issue by its file id', () => {
    const open = withIssue(namedCase(), unreadable('scan.pdf', A));
    const resolved = inputs.recordInputs(
      { ...open, turn: 2 },
      {
        documents: [
          { name: 'umbenannt.pdf', reference: { fileId: A, processingStatus: 'extracted' } },
        ],
      }
    );
    expect(resolved.inputIssues[0]).toMatchObject({
      status: 'resolved',
      resolvedBy: { fileId: A },
    });
  });
});

describe('(d) unknown file type without a responsible function', () => {
  test('files.read names the unknown type as the reason', async () => {
    const error = await extractOriginal({
      name: 'messung.xyz',
      extension: 'xyz',
      contentBase64: Buffer.from('binär').toString('base64'),
    }).catch((caught) => caught);
    expect(error).toMatchObject({ code: 422, type: 'FILE_CHANNEL_INVALID' });
    expect(error.message).toContain('Dateityp „.xyz“ wird nicht verarbeitet');
    expect(inputs.contentError(error)).toBe(true);
  });

  test('negative case: owner gap and a HITL escalation point instead of an invented owner', async () => {
    process.env.CET_TRIAGE_ROLE = 'ROLE_TRIAGE';
    const unknownType = await extractOriginal({
      name: 'messung.xyz',
      extension: 'xyz',
      contentBase64: Buffer.from('binär').toString('base64'),
    }).catch((caught) => caught);
    const envelope = {
      userRequest: 'Bitte einordnen.',
      fileRefs: [{ fileId: A, name: 'messung.xyz' }],
    };
    const ctx = {
      call: async () => {
        throw unknownType;
      },
    };
    await prepareFileTurn({}, ctx, { tenantId: 't' }, envelope, {});
    expect(envelope.inputIssues).toEqual([
      expect.objectContaining({
        fileId: A,
        name: 'messung.xyz',
        status: 'unreadable',
        reason: expect.stringContaining('„.xyz“'),
      }),
    ]);
    const state = inputs.recordInputs(ownerlessCase(), {
      issues: envelope.inputIssues,
      now: RECORDED,
    });
    expect(readinessOf(state).level).toBe('triage');
    const call = jest.fn(async () => ({ item: { id: 'hitl-gap' } }));
    const result = await inputs.escalateInputs(
      { call },
      {},
      {
        caseId: 'c-gap',
        caseState: state,
        now: RECORDED,
      }
    );
    const params = call.mock.calls[0][1];
    expect(params).toMatchObject({
      kind: 'input_clarification',
      responsibleRole: 'ROLE_TRIAGE',
      payload: { owner: null, ownerGap: true, escalationReason: 'owner_gap' },
    });
    expect(result.caseState.inputIssues[0].escalation).toMatchObject({
      hitlItemId: 'hitl-gap',
      reason: 'owner_gap',
    });
    expect(caseStateView(result.caseState).eingangsklaerung[0]).toMatchObject({
      owner: null,
      ownerGap: true,
      escalation: { hitlItemId: 'hitl-gap', reason: 'owner_gap' },
    });
  });

  test('a conversation without a named task hands nothing over: the person writing is asked', async () => {
    const state = inputs.recordInputs(
      { turn: 1 },
      { issues: [unreadable('scan.pdf', A)], now: RECORDED }
    );
    const call = jest.fn();
    const result = await inputs.escalateInputs(
      { call },
      {},
      { caseId: 'c-chat', caseState: state, now: new Date('2026-12-05T08:00:00.000Z') }
    );
    expect(call).not.toHaveBeenCalled();
    expect(result.caseState).toBe(state);
  });
});

describe('(e) GET /api/workbench/input-clarifications', () => {
  let app;
  beforeAll(async () => {
    app = await createCaseBroker();
    await app.broker.start();
  });
  afterAll(() => app.cleanup());

  test('lists open issues of visible cases only, read-only', async () => {
    const created = await app.create([{ kind: 'reference-a', value: 'ANON-INPUT-1' }]);
    const state = withIssue(ownerlessCase(), unreadable('messung.xyz', A), new Date(0));
    await app.workbench.store.saveCaseState({
      tenantId: 'tenant-a',
      caseId: created.cetCaseId,
      caseState: state,
    });
    const before = JSON.stringify(
      await app.workbench.store.getCaseState({ tenantId: 'tenant-a', caseId: created.cetCaseId })
    );
    const result = await app.call('workbench.inputClarifications.list', {});
    expect(result.items).toEqual([
      expect.objectContaining({
        caseId: created.cetCaseId,
        fileId: A,
        name: 'messung.xyz',
        status: 'unreadable',
        reason: 'Die Datei ist beschädigt.',
        nextStep: expect.stringContaining('lesbare Fassung'),
        owner: null,
        ownerGap: true,
        dueAt: '1970-01-03T00:00:00.000Z',
        overdue: true,
        escalation: null,
      }),
    ]);
    expect(Object.hasOwn(result.items[0], 'displayRef')).toBe(true);
    // Read-only: the list creates no escalation and changes no case state.
    expect(
      JSON.stringify(
        await app.workbench.store.getCaseState({ tenantId: 'tenant-a', caseId: created.cetCaseId })
      )
    ).toBe(before);
    const other = await app.call(
      'workbench.inputClarifications.list',
      {},
      auth('actor-x', ['ROLE_ALPHA'], 'tenant-b')
    );
    expect(other.items).toEqual([]);
  });

  test('the case export carries every input issue with its reference', async () => {
    const created = await app.create([{ kind: 'reference-a', value: 'ANON-INPUT-2' }]);
    const state = withIssue(namedCase(), unreadable('scan.pdf', A));
    await app.workbench.store.saveCaseState({
      tenantId: 'tenant-a',
      caseId: created.cetCaseId,
      caseState: state,
    });
    const result = await app.call('workbench.cases.state', { caseId: created.cetCaseId });
    expect(result.inputClarifications).toEqual([
      expect.objectContaining({ fileId: A, owner: 'Messwesen', dueAt: HOURS_48 }),
    ]);
    expect(result.readiness.level).toBe('review');
  });

  test('the endpoint is declared read-only in the OpenAPI contract', () => {
    const action = require('../services/workbench.service').actions['inputClarifications.list'];
    expect(action.rest).toBe('GET /input-clarifications');
    expect(action.openapi).toBeTruthy();
  });
});
