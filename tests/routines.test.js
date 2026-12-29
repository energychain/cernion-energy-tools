'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ServiceBroker } = require('moleculer');
const RoutinesService = require('../services/routines.service');
const cron = require('../src/cron-schedule');
const { normalizeRoutine, dueRoutines, runValues, runWindow } = require('../src/routines');

const input = {
  title: 'Negative Rückmeldungen von gestern',
  schedule: { cron: '30 6 * * 1-5' },
  source: { flowId: 'flow-1', values: { Von: '{date_from}', Bis: '{date_to}' } },
  evaluation: { question: 'Gruppiere die Zeilen nach Grund und sag, was zuerst dran ist.' },
};
// Monday 2027-01-04 06:30 in Berlin (05:30 UTC).
const MONDAY = new Date('2027-01-04T05:30:00Z');

describe('cron-schedule', () => {
  test('matches lists, ranges and steps in the time zone', () => {
    expect(cron.cronMatches('30 6 * * 1-5', MONDAY, 'Europe/Berlin')).toBe(true);
    expect(cron.cronMatches('30 6 * * 1-5', MONDAY, 'UTC')).toBe(false);
    expect(cron.cronMatches('*/15 6 * * *', MONDAY)).toBe(true);
    expect(cron.cronMatches('*/20 6 * * *', MONDAY)).toBe(false);
    expect(cron.cronMatches('0-40/10 6 4 1 1,3', MONDAY)).toBe(true);
  });

  test('previous working day skips weekends and holidays', () => {
    expect(cron.previousWorkingDay(MONDAY)).toEqual({ from: '2027-01-01', to: '2027-01-01' });
    expect(cron.previousWorkingDay(MONDAY, 'Europe/Berlin', ['2027-01-01'])).toEqual({
      from: '2026-12-31',
      to: '2026-12-31',
    });
    expect(cron.previousWorkingDay(new Date('2027-01-06T08:00:00Z'))).toEqual({
      from: '2027-01-05',
      to: '2027-01-05',
    });
  });

  test('invalid expressions are never due; debounce holds', () => {
    expect(cron.isCronDue({ expression: '30 6 * *' }, null, MONDAY)).toBe(false);
    expect(cron.validCron('30 6 * * 1-5')).toBe(true);
    expect(cron.validTimeZone('Nowhere/City')).toBe(false);
    const last = new Date(MONDAY.getTime() - 60 * 1000).toISOString();
    expect(cron.isCronDue({ expression: '* * * * *' }, last, MONDAY, 5 * 60 * 1000)).toBe(false);
  });
});

describe('routines model', () => {
  const ctx = { tenantId: 't1', actorId: 'u1', id: 'rt:1', now: MONDAY };

  test('a new routine waits for approval and keeps only what it needs', () => {
    const { routine } = normalizeRoutine(input, ctx);
    expect(routine).toMatchObject({
      status: 'pending_approval',
      tenantId: 't1',
      ownerId: 'u1',
      schedule: { cron: '30 6 * * 1-5', timezone: 'Europe/Berlin' },
      window: { kind: 'previous_working_day', holidays: [] },
      outcome: { mode: 'propose' },
    });
  });

  test('invalid input is refused with the reasons', () => {
    const { errors } = normalizeRoutine(
      { ...input, schedule: { cron: 'jeden Morgen' }, outcome: { mode: 'create' } },
      ctx
    );
    expect(errors.join(' ')).toMatch(/schedule.cron/);
    expect(errors.join(' ')).toMatch(/outcome.mode/);
  });

  test('due once per window: Monday runs for Friday, not again the same day', () => {
    const { routine } = normalizeRoutine(input, ctx);
    const active = { ...routine, status: 'active' };
    expect(dueRoutines([routine, active], MONDAY)).toEqual([active]);
    const window = runWindow(active, MONDAY);
    expect(window.from).toBe('2027-01-01');
    expect(runValues(active, window)).toEqual({ Von: '2027-01-01', Bis: '2027-01-01' });
    const ran = { ...active, lastRunAt: '2027-01-04T03:00:00Z', lastWindow: window.from };
    expect(dueRoutines([ran], MONDAY)).toEqual([]);
  });
});

describe('routines service', () => {
  let broker;
  let dbPath;
  let hitlCalls;
  let emitted;
  let flows;
  let jobs;
  let notices;
  let jobResult;
  const meta = (userId, roles = []) => ({ authUser: { userId, tenantId: 't1', roles } });

  beforeEach(async () => {
    dbPath = path.join(os.tmpdir(), `routines-test-${Date.now()}-${Math.random()}`);
    hitlCalls = [];
    emitted = [];
    broker = new ServiceBroker({ logger: false });
    broker.createService({
      ...RoutinesService,
      settings: { ...RoutinesService.settings, dbPath, clock: () => MONDAY },
    });
    broker.createService({
      name: 'hitl',
      actions: {
        create(ctx) {
          hitlCalls.push({ params: ctx.params, meta: ctx.meta });
          return { item: { id: `item-${hitlCalls.length}` } };
        },
      },
    });
    flows = [{ id: 'flow-1', name: 'Aufgabenliste', inputs: ['Von', 'Bis'], readOnly: true }];
    jobs = [];
    notices = [];
    jobResult = (params) => ({
      created: true,
      job: { id: `job-${jobs.length}` },
      companionConnected: true,
      params,
    });
    broker.createService({
      name: 'companion',
      actions: {
        createJob(ctx) {
          jobs.push({ params: ctx.params, meta: ctx.meta });
          return jobResult(ctx.params);
        },
      },
      methods: {
        async automatableFlows() {
          return flows;
        },
      },
    });
    broker.createService({
      name: 'domain-router',
      actions: {
        classify(ctx) {
          return { cetCaseId: `case-${ctx.params.conversationId}` };
        },
      },
    });
    broker.createService({
      name: 'chat-deliveries',
      actions: {
        enqueue(ctx) {
          notices.push(ctx.params);
          return { queued: true };
        },
      },
    });
    broker.createService({
      name: 'listener',
      events: {
        'routines.due'(ctx) {
          emitted.push(ctx.params);
        },
      },
    });
    await broker.start();
  });

  afterEach(async () => {
    await broker.stop();
    fs.rmSync(dbPath, { recursive: true, force: true });
  });

  const resolve = (routine, extra = {}) =>
    broker.emit('hitl.item.resolved', {
      kind: 'routine-approval',
      itemId: routine.hitlItemId,
      tenantId: 't1',
      status: 'approved',
      resolvedBy: 'admin-1',
      resolverRoles: ['ROLE_TENANT_ADMIN'],
      payload: { routineId: routine._id },
      ...extra,
    });
  const settle = () => new Promise((done) => setTimeout(done, 50));

  test('nothing runs before approval; after approval it runs once per window', async () => {
    const routine = await broker.call('routines.create', { routine: input }, { meta: meta('u1') });
    expect(hitlCalls[0].params).toMatchObject({
      kind: 'routine-approval',
      responsibleRole: 'ROLE_TENANT_ADMIN',
    });
    expect(hitlCalls[0].meta.tenantId).toBe('t1');
    expect(await broker.call('routines.tick')).toEqual({ due: 0 });

    resolve(routine, { resolverRoles: ['ROLE_USER'] });
    resolve(routine, { itemId: 'other-item' });
    await settle();
    expect(
      (await broker.call('routines.get', { id: routine._id }, { meta: meta('u1') })).status
    ).toBe('pending_approval');

    resolve(routine);
    await settle();
    expect(await broker.call('routines.tick')).toEqual({ due: 1 });
    expect(await broker.call('routines.tick')).toEqual({ due: 0 });
    await settle();
    expect(emitted).toEqual([
      {
        routineId: routine._id,
        tenantId: 't1',
        ownerId: 'u1',
        window: { from: '2027-01-01', to: '2027-01-01' },
      },
    ]);
  });

  test('pause stops a routine, only owner or admin may change it, tenants stay apart', async () => {
    const routine = await broker.call('routines.create', { routine: input }, { meta: meta('u1') });
    resolve(routine);
    await settle();
    await expect(
      broker.call('routines.pause', { id: routine._id }, { meta: meta('u2') })
    ).rejects.toMatchObject({ code: 403 });
    expect(
      (await broker.call('routines.pause', { id: routine._id }, { meta: meta('u1') })).status
    ).toBe('paused');
    expect(await broker.call('routines.tick')).toEqual({ due: 0 });
    expect(
      (
        await broker.call(
          'routines.resume',
          { id: routine._id },
          { meta: meta('admin-1', ['ROLE_TENANT_ADMIN']) }
        )
      ).status
    ).toBe('active');
    await expect(
      broker.call(
        'routines.get',
        { id: routine._id },
        { meta: { authUser: { userId: 'x', tenantId: 't2' } } }
      )
    ).rejects.toMatchObject({ code: 404 });
    expect(await broker.call('routines.list', {}, { meta: meta('u1') })).toHaveLength(1);
  });

  test('an invalid routine is refused and a rejection keeps it from running', async () => {
    await expect(
      broker.call(
        'routines.create',
        { routine: { ...input, schedule: { cron: 'x' } } },
        { meta: meta('u1') }
      )
    ).rejects.toMatchObject({ code: 422 });
    const routine = await broker.call('routines.create', { routine: input }, { meta: meta('u1') });
    resolve(routine, { status: 'rejected' });
    await settle();
    expect(
      (await broker.call('routines.get', { id: routine._id }, { meta: meta('u1') })).status
    ).toBe('rejected');
    expect(await broker.call('routines.tick')).toEqual({ due: 0 });
  });
});

describe('routine runs', () => {
  let broker;
  let dbPath;
  let flows;
  let jobs;
  let notices;
  let jobResult;
  let evidence;
  let stored;
  let analyses;
  let analysis;
  const owner = { authUser: { userId: 'u1', tenantId: 't1', roles: ['ROLE_SACHBEARBEITUNG'] } };
  const withDelivery = {
    ...input,
    delivery: { conversationId: 'conv-1', openWebuiOrgId: 'org-1', openWebuiUserId: 'ow-1' },
  };

  beforeEach(async () => {
    dbPath = path.join(os.tmpdir(), `routine-runs-${Date.now()}-${Math.random()}`);
    flows = [{ id: 'flow-1', name: 'Aufgabenliste', inputs: ['Von', 'Bis'], readOnly: true }];
    jobs = [];
    notices = [];
    jobResult = () => ({ created: true, job: { id: 'job-1' }, companionConnected: true });
    evidence = [];
    stored = [];
    analyses = [];
    analysis = () => ({
      parts: [
        {
          purpose: 'Gruppen',
          columns: ['grund', 'anzahl', 'dubletten', 'beispiele'],
          rows: [
            { grund: 'Zählerstand fehlt', anzahl: 120, dubletten: 1, beispiele: 'A1, A2, A3' },
            { grund: 'Frist überschritten', anzahl: 80, dubletten: 0, beispiele: 'B1' },
          ],
        },
      ],
    });
    broker = new ServiceBroker({ logger: false });
    broker.createService({
      name: 'workbench',
      created() {
        this.store = { listEvidence: async () => evidence };
      },
    });
    broker.createService({
      name: 'dataset',
      actions: {
        turn(ctx) {
          stored.push({ params: ctx.params, meta: ctx.meta });
          return { handled: false, datasetIds: ['ds_' + 'a'.repeat(32)] };
        },
        analyze(ctx) {
          analyses.push({ params: ctx.params, meta: ctx.meta });
          return analysis();
        },
      },
    });
    broker.createService({
      ...RoutinesService,
      settings: { ...RoutinesService.settings, dbPath, clock: () => MONDAY },
    });
    broker.createService({
      name: 'hitl',
      actions: { create: () => ({ item: { id: 'item-1' } }) },
    });
    broker.createService({
      name: 'companion',
      actions: {
        createJob(ctx) {
          jobs.push(ctx.params);
          return jobResult(ctx.params);
        },
      },
      methods: {
        async automatableFlows() {
          return flows;
        },
      },
    });
    broker.createService({
      name: 'domain-router',
      actions: { classify: (ctx) => ({ cetCaseId: `case-${ctx.params.conversationId}` }) },
    });
    broker.createService({
      name: 'chat-deliveries',
      actions: {
        enqueue(ctx) {
          notices.push(ctx.params);
          return { queued: true };
        },
      },
    });
    await broker.start();
  });

  afterEach(async () => {
    await broker.stop();
    fs.rmSync(dbPath, { recursive: true, force: true });
  });

  const settle = () => new Promise((done) => setTimeout(done, 80));
  const approved = async (routineInput = withDelivery) => {
    const routine = await broker.call(
      'routines.create',
      { routine: routineInput },
      { meta: owner }
    );
    broker.emit('hitl.item.resolved', {
      kind: 'routine-approval',
      itemId: 'item-1',
      tenantId: 't1',
      status: 'approved',
      resolvedBy: 'admin-1',
      resolverRoles: ['ROLE_TENANT_ADMIN'],
      payload: { routineId: routine._id },
    });
    await settle();
    return routine;
  };
  const outcome = async (routine) =>
    (await broker.call('routines.get', { id: routine._id }, { meta: owner })).lastOutcome;

  test('a flow not confirmed as only reading cannot become a source', async () => {
    flows[0].readOnly = false;
    await expect(
      broker.call('routines.create', { routine: withDelivery }, { meta: owner })
    ).rejects.toMatchObject({ code: 422, type: 'ROUTINE_SOURCE_NOT_USABLE' });
  });

  test('a due run opens its case and starts the flow with the window, read-only required', async () => {
    const routine = await approved();
    await broker.call('routines.tick');
    await settle();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      caseId: `case-routine:${routine._id}:2027-01-01`,
      flowId: 'flow-1',
      values: { Von: '2027-01-01', Bis: '2027-01-01' },
      requireReadOnly: true,
      principal: { tenantId: 't1', actorId: 'u1', roles: ['ROLE_SACHBEARBEITUNG'] },
      delivery: { conversationId: 'conv-1' },
    });
    expect(await outcome(routine)).toMatchObject({ window: '2027-01-01', outcome: 'started' });
    expect(notices).toEqual([]);
  });

  test('a flow that lost its read-only mark is skipped, and the owner hears it once', async () => {
    const routine = await approved();
    flows[0].readOnly = false;
    await broker.call('routines.tick');
    await settle();
    expect(jobs).toEqual([]);
    expect(await outcome(routine)).toMatchObject({
      outcome: 'skipped',
      reason: 'flow_not_read_only',
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      kind: 'routine_notice',
      conversationId: 'conv-1',
      externalOrgId: 'org-1',
      dedupKey: `routine:${routine._id}:2027-01-01:flow_not_read_only`,
    });
    expect(notices[0].text).toContain('nur lesend');
  });

  test('without a connected companion the run waits and the owner is told', async () => {
    jobResult = () => ({ created: true, job: { id: 'job-1' }, companionConnected: false });
    const routine = await approved();
    await broker.call('routines.tick');
    await settle();
    expect(await outcome(routine)).toMatchObject({ outcome: 'waiting', notified: true });
    expect(notices[0].text).toContain('nicht verbunden');
  });

  test('the companion refusing the job is passed on; a missing value starts nothing', async () => {
    jobResult = () => ({ created: false, reason: 'flow_not_read_only' });
    const routine = await approved();
    await broker.call('routines.tick');
    await settle();
    expect(await outcome(routine)).toMatchObject({
      outcome: 'skipped',
      reason: 'flow_not_read_only',
    });

    const other = await approved({
      ...withDelivery,
      source: { flowId: 'flow-1', values: { Von: '{date_from}' } },
    });
    jobs.length = 0;
    await broker.call('routines.tick');
    await settle();
    expect(await outcome(other)).toMatchObject({ outcome: 'skipped', reason: 'value_missing' });
    expect(jobs).toEqual([]);
  });

  const resultEvidence = [
    {
      extracts: { document: { name: 'aufgaben.csv', text: 'Kennung;Grund\nA1;Zählerstand fehlt' } },
    },
    { extracts: { document: { name: 'fremd.csv', text: 'Kennung;Grund\nX1;anders' } } },
  ];
  const closed = (routine, change = {}) => ({
    jobId: 'job-1',
    tenantId: 't1',
    actorId: 'u1',
    caseId: `case-routine:${routine._id}:2027-01-01`,
    flowId: 'flow-1',
    status: 'done',
    files: [{ name: 'aufgaben.csv', accepted: true }],
    ...change,
  });
  const ranRoutine = async () => {
    const routine = await approved();
    await broker.call('routines.tick');
    await settle();
    return routine;
  };

  test('a finished run turns its delivered file into a table and sends one digest', async () => {
    evidence = resultEvidence;
    const routine = await ranRoutine();
    broker.emit('companion.job.closed', closed(routine));
    await settle();
    expect(stored).toHaveLength(1);
    expect(stored[0].params.documents).toEqual([
      { name: 'aufgaben.csv', text: 'Kennung;Grund\nA1;Zählerstand fehlt' },
    ]);
    expect(stored[0].params.conversationId).toBe(`routine:${routine._id}:2027-01-01`);
    expect(stored[0].meta.authUser).toMatchObject({ userId: 'u1', tenantId: 't1' });
    expect(analyses[0].params).toMatchObject({ ids: ['ds_' + 'a'.repeat(32)], phrase: false });
    expect(analyses[0].params.question).toContain(input.evaluation.question);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      kind: 'routine_digest',
      dedupKey: `routine:${routine._id}:2027-01-01:digest`,
    });
    const [paragraph, table] = notices[0].text.split('\n\n');
    expect(paragraph).toContain('200 Einträge in 2 Gruppen');
    expect(paragraph).toContain('1 Kennungen kamen mehrfach vor');
    expect(paragraph.split(/\s+/u).length).toBeLessThanOrEqual(120);
    expect(table).toContain('| Zählerstand fehlt | 120 | A1, A2, A3 |');
    expect(await outcome(routine)).toMatchObject({
      evaluation: 'digest',
      groups: [
        { reason: 'Zählerstand fehlt', count: 120, duplicates: 1 },
        { reason: 'Frist überschritten', count: 80, duplicates: 0 },
      ],
    });
  });

  test('a job of another case, owner or tenant evaluates nothing, and a run is evaluated once', async () => {
    evidence = resultEvidence;
    const routine = await ranRoutine();
    broker.emit('companion.job.closed', closed(routine, { caseId: 'case-other' }));
    broker.emit('companion.job.closed', closed(routine, { actorId: 'u2' }));
    broker.emit('companion.job.closed', closed(routine, { tenantId: 't2' }));
    await settle();
    expect(stored).toEqual([]);
    broker.emit('companion.job.closed', closed(routine));
    await settle();
    broker.emit('companion.job.closed', closed(routine));
    await settle();
    expect(stored).toHaveLength(1);
    expect(notices).toHaveLength(1);
  });

  test('a failed or expired job, or one without a table, tells the owner instead', async () => {
    const routine = await ranRoutine();
    broker.emit('companion.job.closed', closed(routine, { status: 'expired' }));
    await settle();
    expect(await outcome(routine)).toMatchObject({ evaluation: 'failed' });
    expect(notices[0]).toMatchObject({
      kind: 'routine_notice',
      dedupKey: `routine:${routine._id}:2027-01-01:expired`,
    });
    expect(stored).toEqual([]);

    const other = await approved({ ...withDelivery, title: 'Zweite Routine' });
    jobResult = () => ({ created: true, job: { id: 'job-2' }, companionConnected: true });
    await broker.call('routines.tick');
    await settle();
    broker.emit(
      'companion.job.closed',
      closed(other, { jobId: 'job-2', files: [{ name: 'aufgaben.csv', accepted: false }] })
    );
    await settle();
    expect(await outcome(other)).toMatchObject({ evaluation: 'no_result' });
    expect(notices.at(-1).text).toContain('keine auswertbare Tabelle');
  });

  test('an analysis that fails leaves the table in the case and says so', async () => {
    evidence = resultEvidence;
    analysis = () => {
      throw new Error('SQL rejected');
    };
    const routine = await ranRoutine();
    broker.emit('companion.job.closed', closed(routine));
    await settle();
    expect(await outcome(routine)).toMatchObject({
      evaluation: 'not_evaluated',
      datasetIds: ['ds_' + 'a'.repeat(32)],
    });
    expect(notices[0].text).toContain('Auswertung ist aber gescheitert');
  });
});
