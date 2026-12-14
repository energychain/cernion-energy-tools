'use strict';

jest.mock('../src/llm-client', () => ({ generateStructured: jest.fn(), generateText: jest.fn() }));
const { williSources } = require('../src/micro-agents/packs/marktkommunikation.expanders');

describe('micro-agent Willi-Mako searches are limited and shared (prod 2026-12-14)', () => {
  test('at most two run at once; an identical running search is shared', async () => {
    let running = 0;
    let peak = 0;
    const ctx = {
      meta: { tenantId: 't' },
      call: jest.fn(async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 40));
        running -= 1;
        return { data: { results: [] } };
      }),
    };
    const queries = ['A35 Code', 'Z12 Code', 'A50 Code', 'Z35 Code', 'A35 Code'];
    const results = await Promise.all(queries.map((query) => williSources(ctx, query)));
    expect(peak).toBeLessThanOrEqual(2);
    expect(ctx.call).toHaveBeenCalledTimes(4);
    expect(results.every((row) => row.negative?.result === 'no_hit')).toBe(true);
  });

  test('a search that cannot start within its budget is a source timeout', async () => {
    const ctx = {
      meta: { tenantId: 't' },
      call: jest.fn(
        () => new Promise((resolve) => setTimeout(() => resolve({ data: { results: [] } }), 200))
      ),
    };
    const results = await Promise.all(
      ['q1', 'q2', 'q3'].map((query) => williSources(ctx, query, { timeoutMs: 50 }))
    );
    expect(results.filter((row) => row.negative?.result === 'source_timeout')).toHaveLength(1);
    expect(ctx.call).toHaveBeenCalledTimes(2);
  });
});
