'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ServiceBroker } = require('moleculer');

jest.mock('../src/llm-client', () => ({ generateStructured: jest.fn() }));
const llm = require('../src/llm-client');
const diagnosis = require('../src/self-diagnosis');
const transcripts = require('../src/turn-transcript');

// Weekly self-diagnosis (Mitdenken 3.3): reasons with frequency, share, trend and an example free of
// identifiers; a separate proposal in prose that may fail alone. Synthetic data only.
const NOW = new Date();
const period = diagnosis.periodOf(NOW);
const SYNTHETIC = [
  'F-123',
  'SYN-VG-8830',
  'max.muster@example.invalid',
  'Max Mustermann',
  'chat-syn-1',
  'case-syn-1',
  'Synthetische Frage',
  'Synthetische Antwort',
  '4711,00 EUR',
];

const turn = (at, extra = {}) => ({
  at,
  state: 'assistance',
  answerStatus: 'grounded',
  latencyMs: 1000,
  phaseTimes: { understandMs: 300, answerMs: 600 },
  sources: [],
  faults: [],
  degraded: null,
  partial: null,
  ...extra,
});
const timeout = { faults: [{ name: 'willi-mako', status: 'timeout' }] };
const day = (offset) => new Date(Date.parse(period.to) - offset * 86400000).toISOString();

describe('self-diagnosis report', () => {
  test('counts reasons per turn with share, trend and one structured example', () => {
    const turns = [
      turn(day(6), timeout),
      turn(day(5), timeout),
      turn(day(4), {
        ...timeout,
        degraded: { reason: 'understanding_timeout', phase: 'understanding' },
      }),
      turn(day(3), { answerStatus: 'fallback', latencyMs: 9000 }),
      turn(day(2)),
    ];
    const previousTurns = [
      turn(day(13), timeout),
      turn(day(12), { partial: { part: 'artifact', cause: 'artifact_filtered', dropped: 2 } }),
      turn(day(11)),
      turn(day(10)),
    ];
    const report = diagnosis.buildReport({
      tenantId: 'tenant-a',
      period,
      turns,
      previousTurns,
      signals: [
        { at: day(3), kind: 'unanswered', reason: 'understanding_timeout', turn: 1, sources: [] },
      ],
      previousSignals: [],
      generatedAt: NOW.toISOString(),
    });
    expect(report.title).toBe('Woran ich gescheitert bin');
    expect(report.totals).toMatchObject({
      turns: 5,
      affectedTurns: 4,
      affectedShare: 0.8,
      previousTurns: 4,
      previousAffectedTurns: 2,
      signals: 1,
    });
    const byReason = Object.fromEntries(report.reasons.map((row) => [row.reason, row]));
    expect(byReason['source:willi-mako:timeout']).toMatchObject({
      group: 'abort',
      count: 3,
      share: 0.6,
      previousCount: 1,
      previousShare: 0.25,
      trend: 'up',
      description: 'Eine Quelle war im Turn nicht nutzbar: Marktkommunikationswissen',
      example: {
        source: 'willi-mako',
        status: 'timeout',
        latencyMs: 1000,
        slowestPhase: { phase: 'answerMs', ms: 600 },
      },
    });
    expect(byReason['degraded:understanding_timeout']).toMatchObject({ count: 1, trend: 'new' });
    expect(byReason['answer:fallback'].example).toMatchObject({ latencyMs: 9000 });
    expect(byReason['partial:artifact:artifact_filtered']).toMatchObject({
      count: 0,
      previousCount: 1,
      trend: 'gone',
      example: null,
    });
    expect(byReason['rule:unanswered:understanding_timeout']).toMatchObject({
      group: 'check_rule',
      unit: 'turns',
      count: 1,
      share: 0.2,
      perTurn: 0.2,
    });
    expect(report.totals.baselineComplete).toBe(true);
    expect(report.reasons[0].reason).toBe('source:willi-mako:timeout');
  });

  const turnsFrom = (count, start, extra = () => ({})) =>
    Array.from({ length: count }, (_, index) =>
      turn(new Date(Date.parse(start) + index * 3600000).toISOString(), extra(index))
    );
  const timeouts = (count, at) =>
    Array.from({ length: count }, (_, index) => ({
      at,
      kind: 'source_timeout',
      turn: index + 1,
      sources: ['capability-read'],
    }));

  test('several signals of one turn count the turn once; signals without a turn get no share', () => {
    const report = diagnosis.buildReport({
      tenantId: 'tenant-a',
      period,
      turns: turnsFrom(4, period.from),
      signals: [
        { at: day(5), kind: 'source_timeout', turn: 1, sources: ['capability-read'] },
        { at: day(5), kind: 'source_timeout', turn: 1, sources: ['tenant-memory'] },
        { at: day(4), kind: 'source_timeout', turn: 2, sources: ['capability-read'] },
        ...Array.from({ length: 6 }, () => ({
          at: day(3),
          kind: 'user_correction',
          reason: 'reject',
        })),
      ],
    });
    const byReason = Object.fromEntries(report.reasons.map((row) => [row.reason, row]));
    expect(byReason['rule:source_timeout']).toMatchObject({
      unit: 'turns',
      count: 2,
      share: 0.5,
      perTurn: 0.75,
    });
    expect(byReason['rule:user_correction:reject']).toMatchObject({
      unit: 'signals',
      count: 6,
      share: null,
      perTurn: 1.5,
    });
    expect(report.totals.signalTurns).toBe(2);
    for (const row of report.reasons) {
      if (row.share !== null) expect(row.share).toBeLessThanOrEqual(1);
      if (row.previousShare !== null) expect(row.previousShare).toBeLessThanOrEqual(1);
    }
    expect(report.notes.join(' ')).toContain('perTurn');
    // A turn count from signals above the recorded turns gives no share either.
    const sparse = diagnosis.buildReport({
      tenantId: 'tenant-a',
      period,
      turns: turnsFrom(2, period.from),
      signals: timeouts(3, day(3)),
    });
    expect(sparse.reasons[0]).toMatchObject({ count: 3, share: null, perTurn: 1.5 });
  });

  test('a partly recorded previous week is no baseline', () => {
    // Oldest previous turn two days after the start of the previous week (transcripts expired).
    const late = diagnosis.buildReport({
      tenantId: 'tenant-a',
      period,
      turns: turnsFrom(20, period.from),
      previousTurns: turnsFrom(8, day(12)),
      signals: timeouts(9, day(3)),
      previousSignals: timeouts(3, day(11)),
    });
    expect(late.totals.baselineComplete).toBe(false);
    expect(late.reasons[0]).toMatchObject({
      reason: 'rule:source_timeout',
      count: 9,
      previousCount: 3,
      previousShare: null,
      previousPerTurn: null,
      trend: 'no_baseline',
    });
    expect(late.notes.join(' ')).toContain('baselineComplete');
    // Previous week recorded from its start, but its signals name more turns than were recorded.
    const short = diagnosis.buildReport({
      tenantId: 'tenant-a',
      period,
      turns: turnsFrom(20, period.from),
      previousTurns: turnsFrom(8, period.previousFrom),
      signals: timeouts(9, day(3)),
      previousSignals: timeouts(11, day(11)),
    });
    expect(short.totals).toMatchObject({ baselineComplete: false, previousSignalTurns: 11 });
    expect(short.reasons[0]).toMatchObject({ trend: 'no_baseline', previousShare: null });
    expect(diagnosis.proposalInput(short)).toMatchObject({
      baselineComplete: false,
      reasons: [{ reason: 'rule:source_timeout', share: 0.45, trend: 'no_baseline' }],
    });
  });

  test('with comparable recorded weeks a rising count is a rising trend', () => {
    const report = diagnosis.buildReport({
      tenantId: 'tenant-a',
      period,
      turns: turnsFrom(20, period.from, (index) => (index < 6 ? timeout : {})),
      previousTurns: turnsFrom(18, period.previousFrom, (index) => (index < 2 ? timeout : {})),
      signals: timeouts(8, day(3)),
      previousSignals: timeouts(2, day(10)),
    });
    expect(report.totals.baselineComplete).toBe(true);
    const byReason = Object.fromEntries(report.reasons.map((row) => [row.reason, row]));
    expect(byReason['rule:source_timeout']).toMatchObject({
      count: 8,
      previousCount: 2,
      share: 0.4,
      previousShare: 0.111,
      trend: 'up',
    });
    expect(byReason['source:willi-mako:timeout']).toMatchObject({ count: 6, trend: 'up' });
    // Very different turn counts: the trend follows the rate per turn, not the bare count.
    const grown = diagnosis.buildReport({
      tenantId: 'tenant-a',
      period,
      turns: turnsFrom(40, period.from),
      previousTurns: turnsFrom(10, period.previousFrom),
      signals: timeouts(8, day(3)),
      previousSignals: timeouts(5, day(10)),
    });
    expect(grown.reasons[0]).toMatchObject({ count: 8, previousCount: 5, trend: 'down' });
  });

  test('without a previous period the trend says so; expected degradation is no failure', () => {
    const report = diagnosis.buildReport({
      tenantId: 'tenant-a',
      period,
      turns: [turn(day(1), { degraded: { reason: 'tenant_quota_exceeded', phase: 'answer' } })],
      previousTurns: [],
      signals: null,
      previousSignals: null,
    });
    expect(report.reasons).toEqual([]);
    expect(report.totals.signals).toBeNull();
    expect(report.notes.join(' ')).toContain('nicht lesbar');
    const timed = diagnosis.buildReport({ tenantId: 't', period, turns: [turn(day(1), timeout)] });
    expect(timed.reasons[0].trend).toBe('no_baseline');
  });

  test('no identifier reaches the report, even when turns and signals carry some', () => {
    const p = { tenantId: 'tenant-a', actorId: 'max.muster@example.invalid', roles: ['ROLE_USER'] };
    const full = transcripts.transcriptOf({
      p,
      envelope: { conversationId: 'chat-syn-1', userRequest: 'Synthetische Frage zu F-123' },
      response: {
        cetCaseId: 'case-syn-1',
        responseText: 'Synthetische Antwort, 4711,00 EUR',
        answerStatus: 'error',
        latencyMs: 2000,
        sources: [{ name: 'F-123', status: 'timeout', ms: 4000 }],
        metadata: {
          sourceFaults: [
            { name: 'F-123', status: 'timeout' },
            { name: 'Max Mustermann', status: 'unavailable' },
          ],
          degraded: true,
          degradedReason: 'SYN-VG-8830',
          degradedPhase: 'max.muster@example.invalid',
          partial: { part: 'artifact', cause: 'Max Mustermann', dropped: 1 },
        },
      },
      build: 'b',
      at: day(1),
      id: 'tt:tenant-a:x',
      retentionDays: 14,
    });
    const report = diagnosis.buildReport({
      tenantId: 'tenant-a',
      period,
      // The full transcript is passed on purpose: only status fields may be read from it.
      turns: [full, transcripts.outcomeOf(full)],
      signals: [
        { kind: 'user_correction', reason: 'F-123', sources: ['max.muster@example.invalid'] },
        { kind: 'unanswered', reason: 'answer_rejected', sources: ['projectSkill'] },
      ],
    });
    const json = JSON.stringify(report);
    for (const value of [...SYNTHETIC, actorRefOf(p)]) expect(json).not.toContain(value);
    const byReason = Object.fromEntries(report.reasons.map((row) => [row.reason, row]));
    expect(byReason['source:withheld:timeout']).toMatchObject({ count: 2, example: null });
    expect(byReason['degraded:withheld']).toMatchObject({ count: 2, example: null });
    expect(byReason['answer:error'].example).toEqual({ answerStatus: 'error', latencyMs: 2000 });
    expect(byReason['partial:artifact:withheld'].example).toBeNull();
    expect(byReason['rule:user_correction:withheld'].example).toBeNull();
    expect(byReason['rule:unanswered:answer_rejected'].example).toEqual({
      kind: 'unanswered',
      reason: 'answer_rejected',
      sources: ['projectSkill'],
    });
    expect(diagnosis.safeCode('tenant-a-documents', ['tenant-a'])).toBe(false);
  });
});

function actorRefOf(p) {
  return transcripts.actorRef(p.tenantId, p.actorId);
}

describe('self-diagnosis proposal', () => {
  const report = diagnosis.buildReport({
    tenantId: 'tenant-a',
    period,
    turns: [turn(day(2), timeout), turn(day(1))],
  });
  beforeEach(() => llm.generateStructured.mockReset());

  test('the model sees only the anonymised aggregate, and code or patches are dropped', async () => {
    llm.generateStructured.mockResolvedValue({
      items: [
        {
          reason: 'source:willi-mako:timeout',
          change: 'Das Zeitbudget dieser Quelle an ihre gemessene Antwortzeit anpassen.',
          why: 'Drei von fünf Abbrüchen gehen auf diese Quelle zurück.',
          check: 'Im nächsten Bericht sinkt der Anteil dieses Grundes.',
        },
        {
          reason: 'source:willi-mako:timeout',
          change: '```js\nconst timeout = 9000;\n```',
          why: 'x',
          check: 'y',
        },
        {
          reason: 'answer:fallback',
          change: 'Grund, der im Bericht nicht vorkommt.',
          why: 'x',
          check: 'y',
        },
      ],
    });
    const result = await diagnosis.generateProposal(report);
    expect(result.state).toBe('proposed');
    expect(result.items).toHaveLength(1);
    const [schema, prompt, options] = llm.generateStructured.mock.calls[0];
    expect(options.phase).toBe('self_diagnosis');
    expect(schema.properties.items.items.properties.reason.enum).toEqual([
      'source:willi-mako:timeout',
    ]);
    expect(prompt).not.toContain('tenant-a');
    expect(prompt).not.toContain(period.to);

    llm.generateStructured.mockResolvedValue({
      items: [
        {
          reason: 'source:willi-mako:timeout',
          change: 'diff --git a/x b/x\n@@ -1 +1 @@',
          why: 'x',
          check: 'y',
        },
      ],
    });
    expect(await diagnosis.generateProposal(report)).toEqual({
      state: 'rejected_format',
      items: [],
    });
  });

  test('the switch is on by default', () => {
    expect(diagnosis.settings({}).enabled).toBe(true);
    expect(diagnosis.settings({ CET_SELF_DIAGNOSIS: 'off' }).enabled).toBe(false);
  });
});

describe('self-diagnosis service', () => {
  let broker;
  let dir;
  const meta = (roles, tenantId = 'tenant-a') => ({
    apiToken: { id: 'reader', tenantId, roles, sensitivityFlags: [] },
  });
  const signals = {
    'tenant-a': [{ at: day(2), kind: 'unanswered', reason: 'understanding_timeout' }],
  };

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-self-diagnosis-'));
    process.env.CET_TURN_TRANSCRIPT_DB_PATH = path.join(dir, 'tt');
    process.env.CET_SELF_DIAGNOSIS_DB_PATH = path.join(dir, 'sd');
    broker = new ServiceBroker({ logger: false, transporter: null });
    broker.createService(require('../services/turn-transcript.service'));
    broker.createService(require('../services/self-diagnosis.service'));
    broker.createService({
      name: 'failure-signals',
      actions: {
        window: {
          visibility: 'protected',
          handler: (ctx) =>
            (signals[ctx.params.tenantId] || []).filter(
              (row) => row.at >= ctx.params.from && row.at < ctx.params.to
            ),
        },
      },
    });
    await broker.start();
    const store = broker.getLocalService('turn-transcript').db;
    const put = (tenantId, at, extra) =>
      store.put({
        _id: `tt:${tenantId}:${at}:${Math.random().toString(16).slice(2, 8)}`,
        type: 'turn_transcript',
        tenantId,
        message: 'Synthetische Frage zu SYN-VG-8830',
        conversationId: 'chat-syn-1',
        ...turn(at, extra),
      });
    await put('tenant-a', day(3), timeout);
    await put('tenant-a', day(2));
    await put('tenant-a', day(9), timeout);
    await put('tenant-b', day(2), { faults: [{ name: 'object-store', status: 'unavailable' }] });
    await put('tenant-b', day(1), { answerStatus: 'error' });
  });
  afterAll(async () => {
    await broker.stop();
    delete process.env.CET_TURN_TRANSCRIPT_DB_PATH;
    delete process.env.CET_SELF_DIAGNOSIS_DB_PATH;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => llm.generateStructured.mockReset());

  test('the weekly run builds one report per tenant; a failed proposal leaves the report', async () => {
    llm.generateStructured.mockRejectedValue(new Error('synthetic model failure'));
    const service = broker.getLocalService('self-diagnosis');
    expect(await service.runDue(NOW)).toBe(2);
    expect(await service.runDue(NOW)).toBe(0); // a week has not passed
    const a = await broker.call('self-diagnosis.latest', {}, { meta: meta(['ROLE_TENANT_ADMIN']) });
    expect(a.proposal).toBeNull();
    expect(a.report).toMatchObject({
      tenantId: 'tenant-a',
      totals: { turns: 2, previousTurns: 1 },
    });
    expect(a.report.reasons.map((row) => row.reason)).toEqual([
      'source:willi-mako:timeout',
      'rule:unanswered:understanding_timeout',
    ]);
    // Tenant isolation: nothing of tenant B in tenant A's report, and the other way round.
    const json = JSON.stringify(a);
    for (const value of ['tenant-b', 'object-store', 'answer:error', 'SYN-VG-8830', 'chat-syn-1'])
      expect(json).not.toContain(value);
    const b = await broker.call(
      'self-diagnosis.latest',
      {},
      { meta: meta(['ROLE_SUPPORT_READONLY'], 'tenant-b') }
    );
    expect(b.report.reasons.map((row) => row.reason).sort((x, y) => x.localeCompare(y))).toEqual([
      'answer:error',
      'source:object-store:unavailable',
    ]);
    expect(JSON.stringify(b)).not.toContain('willi-mako');
  });

  test('a run stores the proposal separately and marks it as never applied', async () => {
    llm.generateStructured.mockResolvedValue({
      items: [
        {
          reason: 'source:object-store:unavailable',
          change: 'Die Erreichbarkeit der Ablage vor dem Turn prüfen und den Ausfall früh melden.',
          why: 'Die Hälfte der Turns scheiterte daran.',
          check: 'Der Anteil dieses Grundes sinkt im nächsten Bericht.',
        },
      ],
    });
    const result = await broker.call(
      'self-diagnosis.run',
      {},
      { meta: meta(['ROLE_TENANT_ADMIN'], 'tenant-b') }
    );
    expect(result.proposal).toMatchObject({
      type: 'self_diagnosis_proposal',
      status: 'proposal',
      applied: false,
      state: 'proposed',
      reportId: result.report._id,
    });
    const latest = await broker.call(
      'self-diagnosis.latest',
      {},
      { meta: meta(['ROLE_ADMIN'], 'tenant-b') }
    );
    expect(latest.proposal.items).toHaveLength(1);
    expect(JSON.stringify(latest.proposal)).not.toContain('```');
  });

  test('only support and administration read, only administration runs', async () => {
    await expect(
      broker.call('self-diagnosis.latest', {}, { meta: meta(['ROLE_USER']) })
    ).rejects.toMatchObject({ code: 403 });
    await expect(
      broker.call('self-diagnosis.run', {}, { meta: meta(['ROLE_SUPPORT_READONLY']) })
    ).rejects.toMatchObject({ code: 403 });
    await expect(
      broker.call('self-diagnosis.latest', { tenantId: 'tenant-b' }, { meta: meta(['ROLE_ADMIN']) })
    ).rejects.toMatchObject({ code: 403 });
    const empty = await broker.call(
      'self-diagnosis.latest',
      {},
      { meta: meta(['ROLE_TENANT_ADMIN'], 'tenant-c') }
    );
    expect(empty).toEqual({ tenantId: 'tenant-c', report: null, proposal: null });
  });

  test('the transcript store reads outcomes only, and names its tenants', async () => {
    expect(await broker.call('turn-transcript.tenants')).toEqual(['tenant-a', 'tenant-b']);
    const rows = await broker.call('turn-transcript.diagnostics', {
      tenantId: 'tenant-a',
      from: period.from,
      to: period.to,
    });
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain('Synthetische Frage');
    expect(JSON.stringify(rows)).not.toContain('chat-syn-1');
  });
});
