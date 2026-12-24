'use strict';

/**
 * Cernion Connect usage journal (CC-03/CC-04).
 *
 * One unit is one successfully completed external specialist tool call with
 * a usable result. Reserve before running the tool, commit once on success,
 * release on error, empty result or denial. The quota is shared per tenant
 * across both platforms and never carried over. Retries of the same logical
 * operation (same provider + operation id) count once; a call without a
 * stable operation id counts but is flagged `dedup: 'unavailable'` for
 * clarification instead of being silently deduplicated by its text.
 *
 * Entries hold metadata only: no prompt, argument or result content.
 *
 * The default store is in memory. `store` can be swapped for a persistent one
 * with the same three async methods (get, put, list).
 */

const crypto = require('node:crypto');

const TIME_ZONE = 'Europe/Berlin';
const WARN_SHARE = 0.8;

const berlinMonth = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
});

function periodKey(quota, at) {
  if (quota.window === 'term') return 'term';
  const parts = Object.fromEntries(
    berlinMonth.formatToParts(new Date(at)).map((p) => [p.type, p.value])
  );
  return `${parts.year}-${parts.month}`;
}

function nextWindowStart(quota, period) {
  if (quota.window === 'term') return null;
  const [year, month] = period.split('-').map(Number);
  const next = month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, '0')}`;
  return `${next}-01`;
}

function createMemoryStore() {
  const rows = new Map();
  return {
    async get(id) {
      return rows.has(id) ? { ...rows.get(id) } : null;
    },
    async put(row) {
      rows.set(row.id, { ...row });
    },
    async list(filter) {
      return [...rows.values()].filter((row) => filter(row)).map((row) => ({ ...row }));
    },
  };
}

function createUsageJournal({
  now = () => new Date().toISOString(),
  store = createMemoryStore(),
} = {}) {
  // Serialises reserve/commit/release per tenant so the check-then-write on
  // the quota is atomic within this process.
  const locks = new Map();
  function withTenantLock(tenantId, fn) {
    const previous = locks.get(tenantId) || Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.catch(() => {});
    locks.set(tenantId, tail);
    tail.then(() => {
      if (locks.get(tenantId) === tail) locks.delete(tenantId);
    });
    return run;
  }

  const live = (row) => row.state === 'reserved' || row.state === 'committed';

  async function periodRows(tenantId, orderId, period) {
    return store.list(
      (row) => row.tenantId === tenantId && row.orderId === orderId && row.period === period
    );
  }

  function reserve({ tenantId, orderId, quota, connectionId, provider, tool, operationId }) {
    return withTenantLock(tenantId, async () => {
      const at = now();
      const period = periodKey(quota, at);
      const rows = await periodRows(tenantId, orderId, period);
      if (operationId) {
        const same = rows.find(
          (r) => live(r) && r.provider === provider && r.operationId === operationId
        );
        if (same?.state === 'committed') return { status: 'duplicate', counted: false };
        if (same) return { status: 'in_progress', counted: false };
      }
      if (rows.filter((row) => live(row)).length >= quota.calls) {
        return {
          status: 'exhausted',
          counted: false,
          nextWindowStart: nextWindowStart(quota, period),
        };
      }
      const row = {
        id: `cuse-${crypto.randomUUID()}`,
        tenantId,
        orderId,
        period,
        connectionId,
        provider,
        tool,
        operationId: operationId || null,
        dedup: operationId ? 'operation_id' : 'unavailable',
        state: 'reserved',
        outcome: null,
        latencyMs: null,
        reservedAt: at,
        committedAt: null,
      };
      await store.put(row);
      return { status: 'reserved', reservationId: row.id };
    });
  }

  async function settle(reservationId, patch) {
    const row = await store.get(reservationId);
    if (!row) throw new Error('reservation_not_found');
    return withTenantLock(row.tenantId, async () => {
      const current = await store.get(reservationId);
      if (current.state !== 'reserved') return { state: current.state, changed: false };
      const next = { ...current, ...patch };
      await store.put(next);
      return { state: next.state, changed: true };
    });
  }

  function commit(reservationId, { outcome, latencyMs = null } = {}) {
    if (outcome !== 'usable') {
      return settle(reservationId, { state: 'released', outcome: outcome || 'unknown', latencyMs });
    }
    return settle(reservationId, { state: 'committed', outcome, latencyMs, committedAt: now() });
  }

  function release(reservationId, { reason = 'released' } = {}) {
    return settle(reservationId, { state: 'released', outcome: reason });
  }

  async function reconcile({ maxAgeMs }) {
    const cutoff = Date.parse(now()) - maxAgeMs;
    const stale = await store.list(
      (row) => row.state === 'reserved' && Date.parse(row.reservedAt) < cutoff
    );
    for (const row of stale) await release(row.id, { reason: 'orphaned' });
    return { released: stale.length };
  }

  async function status(tenantId, quota) {
    const period = periodKey(quota, now());
    const rows = await store.list((row) => row.tenantId === tenantId && row.period === period);
    const used = rows.filter((r) => r.state === 'committed').length;
    const reserved = rows.filter((r) => r.state === 'reserved').length;
    return {
      period,
      calls: quota.calls,
      used,
      reserved,
      remaining: Math.max(0, quota.calls - used - reserved),
      warn: used >= quota.calls * WARN_SHARE,
    };
  }

  /**
   * Billing summary of one tenant and period (CC-04): counted calls per order,
   * tool and platform, released calls by reason, open reservations. A month is
   * final once it has ended and holds no open reservation; only then may a
   * billing export use it. The digest covers the counted rows, so an export can
   * be repeated idempotently and a changed basis is visible.
   */
  async function summary(tenantId, period) {
    const rows = await store.list((row) => row.tenantId === tenantId && row.period === period);
    const committed = rows.filter((r) => r.state === 'committed');
    const tally = (list, key) =>
      list.reduce((acc, row) => ({ ...acc, [row[key]]: (acc[row[key]] || 0) + 1 }), {});
    const open = rows.filter((r) => r.state === 'reserved').length;
    const current = periodKey({ window: 'calendar_month' }, now());
    const ended = period !== 'term' && period < current;
    const digest = crypto
      .createHash('sha256')
      .update(
        committed
          .map((r) => r.id)
          .sort((a, b) => a.localeCompare(b))
          .join('\n')
      )
      .digest('hex');
    return {
      tenantId,
      period,
      counted: committed.length,
      byOrder: tally(committed, 'orderId'),
      byTool: tally(committed, 'tool'),
      byProvider: tally(committed, 'provider'),
      released: tally(
        rows.filter((r) => r.state === 'released'),
        'outcome'
      ),
      openReservations: open,
      withoutOperationId: committed.filter((r) => r.dedup === 'unavailable').length,
      final: ended && open === 0,
      digest,
      generatedAt: now(),
    };
  }

  async function entries(tenantId) {
    return store.list((row) => row.tenantId === tenantId);
  }

  return { reserve, commit, release, reconcile, status, summary, entries };
}

module.exports = { createUsageJournal, createMemoryStore, periodKey };
