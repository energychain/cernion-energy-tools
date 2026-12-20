'use strict';

const { createUsageJournal, periodKey } = require('../../src/connect/usage-journal');

const teamQuota = { calls: 3, window: 'calendar_month' };

function setup(at = '2027-02-10T09:00:00.000Z') {
  const clock = { now: at };
  const journal = createUsageJournal({ now: () => clock.now });
  return { journal, clock };
}

const call = (overrides = {}) => ({
  tenantId: 'testwerk-nord',
  orderId: 'cord-1',
  quota: teamQuota,
  connectionId: 'ccon-1',
  provider: 'chatgpt',
  tool: 'regulatory_evidence',
  operationId: `op-${Math.random()}`,
  ...overrides,
});

describe('Connect usage journal', () => {
  test('a successful call with a usable result counts once', async () => {
    const { journal } = setup();
    const r = await journal.reserve(call({ operationId: 'op-1' }));
    expect(r.status).toBe('reserved');
    await journal.commit(r.reservationId, { outcome: 'usable', latencyMs: 120 });
    expect(await journal.status('testwerk-nord', teamQuota)).toMatchObject({
      used: 1,
      reserved: 0,
      remaining: 2,
    });
  });

  test('a retry of the same operation does not raise the counter', async () => {
    const { journal } = setup();
    const first = await journal.reserve(call({ operationId: 'op-retry' }));
    await journal.commit(first.reservationId, { outcome: 'usable' });
    const again = await journal.reserve(call({ operationId: 'op-retry' }));
    expect(again).toMatchObject({ status: 'duplicate', counted: false });
    expect((await journal.status('testwerk-nord', teamQuota)).used).toBe(1);
  });

  test('the same operation id on another platform is a separate call', async () => {
    const { journal } = setup();
    const a = await journal.reserve(call({ operationId: 'op-x', provider: 'chatgpt' }));
    await journal.commit(a.reservationId, { outcome: 'usable' });
    const b = await journal.reserve(
      call({ operationId: 'op-x', provider: 'claude', connectionId: 'ccon-2' })
    );
    expect(b.status).toBe('reserved');
  });

  test('errors, empty results and denials release the reservation and do not count', async () => {
    const { journal } = setup();
    const failed = await journal.reserve(call());
    await journal.release(failed.reservationId, { reason: 'tool_error' });
    const empty = await journal.reserve(call());
    await journal.commit(empty.reservationId, { outcome: 'empty' });
    expect(await journal.status('testwerk-nord', teamQuota)).toMatchObject({
      used: 0,
      reserved: 0,
      remaining: 3,
    });
  });

  test('with one unit left, two parallel calls book at most one', async () => {
    const { journal } = setup();
    for (let i = 0; i < 2; i += 1) {
      const r = await journal.reserve(call());
      await journal.commit(r.reservationId, { outcome: 'usable' });
    }
    const [a, b] = await Promise.all([journal.reserve(call()), journal.reserve(call())]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual(['exhausted', 'reserved']);
    const winner = a.status === 'reserved' ? a : b;
    await journal.commit(winner.reservationId, { outcome: 'usable' });
    expect((await journal.status('testwerk-nord', teamQuota)).remaining).toBe(0);
  });

  test('exhaustion returns a neutral status with the next window, never an overage', async () => {
    const { journal } = setup('2027-02-28T22:30:00.000Z');
    for (let i = 0; i < 3; i += 1) {
      const r = await journal.reserve(call());
      await journal.commit(r.reservationId, { outcome: 'usable' });
    }
    const denied = await journal.reserve(call());
    expect(denied).toEqual({ status: 'exhausted', counted: false, nextWindowStart: '2027-03-01' });
  });

  test('the month boundary follows Europe/Berlin and starts a fresh quota', async () => {
    const { journal, clock } = setup('2027-02-28T22:30:00.000Z');
    // 23:30 in Berlin on 28 Feb still belongs to February
    expect(periodKey(teamQuota, '2027-02-28T22:30:00.000Z')).toBe('2027-02');
    expect(periodKey(teamQuota, '2027-02-28T23:30:00.000Z')).toBe('2027-03');
    for (let i = 0; i < 3; i += 1) {
      const r = await journal.reserve(call());
      await journal.commit(r.reservationId, { outcome: 'usable' });
    }
    clock.now = '2027-02-28T23:30:00.000Z';
    expect((await journal.reserve(call())).status).toBe('reserved');
  });

  test('a term quota (pilot) does not reset monthly', async () => {
    const pilot = { calls: 2, window: 'term' };
    const { journal, clock } = setup('2027-02-20T09:00:00.000Z');
    for (let i = 0; i < 2; i += 1) {
      const r = await journal.reserve(call({ quota: pilot }));
      await journal.commit(r.reservationId, { outcome: 'usable' });
    }
    clock.now = '2027-03-05T09:00:00.000Z';
    expect(await journal.reserve(call({ quota: pilot }))).toMatchObject({
      status: 'exhausted',
      nextWindowStart: null,
    });
  });

  test('quota is shared per tenant across platforms and never across tenants', async () => {
    const { journal } = setup();
    for (const provider of ['chatgpt', 'claude', 'chatgpt']) {
      const r = await journal.reserve(call({ provider }));
      await journal.commit(r.reservationId, { outcome: 'usable' });
    }
    expect((await journal.reserve(call({ provider: 'claude' }))).status).toBe('exhausted');
    expect(
      (await journal.reserve(call({ tenantId: 'testwerk-sued', orderId: 'cord-2' }))).status
    ).toBe('reserved');
  });

  test('orphaned reservations are released by reconciliation', async () => {
    const { journal, clock } = setup();
    await journal.reserve(call());
    clock.now = '2027-02-10T09:20:00.000Z';
    expect(await journal.reconcile({ maxAgeMs: 10 * 60 * 1000 })).toEqual({ released: 1 });
    expect((await journal.status('testwerk-nord', teamQuota)).reserved).toBe(0);
  });

  test('a call without a stable operation id counts but is flagged for clarification', async () => {
    const { journal } = setup();
    const r = await journal.reserve(call({ operationId: undefined }));
    await journal.commit(r.reservationId, { outcome: 'usable' });
    const [entry] = await journal.entries('testwerk-nord');
    expect(entry).toMatchObject({ state: 'committed', dedup: 'unavailable' });
  });

  test('warns at 80 percent', async () => {
    const { journal } = setup();
    const quota = { calls: 5, window: 'calendar_month' };
    for (let i = 0; i < 4; i += 1) {
      const r = await journal.reserve(call({ quota }));
      await journal.commit(r.reservationId, { outcome: 'usable' });
    }
    expect(await journal.status('testwerk-nord', quota)).toMatchObject({ used: 4, warn: true });
  });

  test('journal entries never carry prompt or result content', async () => {
    const { journal } = setup();
    const r = await journal.reserve(call({ prompt: 'secret question', arguments: { q: 'x' } }));
    await journal.commit(r.reservationId, { outcome: 'usable', result: { text: 'answer' } });
    const [entry] = await journal.entries('testwerk-nord');
    const text = JSON.stringify(entry);
    expect(text).not.toMatch(/secret question|answer|"q"/);
    expect(Object.keys(entry).sort()).toEqual(
      [
        'committedAt',
        'connectionId',
        'dedup',
        'id',
        'latencyMs',
        'operationId',
        'orderId',
        'outcome',
        'period',
        'provider',
        'reservedAt',
        'state',
        'tenantId',
        'tool',
      ].sort()
    );
  });
});

describe('Connect usage summary (billing basis, CC-04)', () => {
  test('counts per tool and platform, lists releases, and is final only after the month', async () => {
    const { journal, clock } = setup('2027-02-10T09:00:00.000Z');
    const a = await journal.reserve(call({ provider: 'chatgpt' }));
    await journal.commit(a.reservationId, { outcome: 'usable' });
    const b = await journal.reserve(call({ provider: 'claude', tool: 'my_context' }));
    await journal.commit(b.reservationId, { outcome: 'usable' });
    const c = await journal.reserve(call());
    await journal.commit(c.reservationId, { outcome: 'empty' });
    const open = await journal.reserve(call({ tenantId: 'testwerk-nord' }));

    const during = await journal.summary('testwerk-nord', '2027-02');
    expect(during).toMatchObject({
      counted: 2,
      byOrder: { 'cord-1': 2 },
      byTool: { regulatory_evidence: 1, my_context: 1 },
      byProvider: { chatgpt: 1, claude: 1 },
      released: { empty: 1 },
      openReservations: 1,
      final: false,
    });

    clock.now = '2027-03-01T08:00:00.000Z';
    expect((await journal.summary('testwerk-nord', '2027-02')).final).toBe(false);
    await journal.release(open.reservationId, { reason: 'orphaned' });
    const after = await journal.summary('testwerk-nord', '2027-02');
    expect(after.final).toBe(true);
    expect(after.digest).toBe(during.digest);
    expect(JSON.stringify(after)).not.toMatch(/ccon-|op-/);
  });

  test('the Berlin month boundary decides the period, and other tenants never mix in', async () => {
    const { journal } = setup('2027-02-28T23:30:00.000Z'); // 00:30 on 1 March in Berlin
    const r = await journal.reserve(call());
    await journal.commit(r.reservationId, { outcome: 'usable' });
    const s = await journal.reserve(call({ tenantId: 'testwerk-sued' }));
    await journal.commit(s.reservationId, { outcome: 'usable' });
    expect((await journal.summary('testwerk-nord', '2027-02')).counted).toBe(0);
    expect((await journal.summary('testwerk-nord', '2027-03')).counted).toBe(1);
  });

  test('a changed counted basis changes the digest', async () => {
    const { journal } = setup();
    const empty = await journal.summary('testwerk-nord', '2027-02');
    const r = await journal.reserve(call());
    await journal.commit(r.reservationId, { outcome: 'usable' });
    expect((await journal.summary('testwerk-nord', '2027-02')).digest).not.toBe(empty.digest);
  });
});
