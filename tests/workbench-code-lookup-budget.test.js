'use strict';

const { resolveReferencedCodes } = require('../src/workbench-code-sources');

const references = Array.from({ length: 12 }, (_, index) => ({
  value: `Z${String(index).padStart(2, '0')}`,
  family: 'Prüfcode',
}));

describe('code lookups are bounded and end with the deadline (prod 2026-12-13)', () => {
  test('at most eight codes, three at a time, all three sources of a code at once', async () => {
    let running = 0;
    let peak = 0;
    const ctx = {
      meta: {},
      call: jest.fn(async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 30));
        running -= 1;
        return { data: { sources: [] }, results: [] };
      }),
    };
    const results = await resolveReferencedCodes(ctx, references, {});
    expect(results).toHaveLength(12);
    expect(results.every((row) => row.status === 'unresolved')).toBe(true);
    expect(ctx.call).toHaveBeenCalledTimes(8 * 3);
    expect(peak).toBeLessThanOrEqual(9);
    expect(peak).toBeGreaterThan(3);
    expect(results[10].trace).toEqual([]);
  });

  test('Willi-Mako gets its catalog budget, not 800 ms', async () => {
    const ctx = { meta: {}, call: jest.fn(async () => ({ data: { sources: [] } })) };
    await resolveReferencedCodes(ctx, references.slice(0, 1), {
      'knowledge-rag': false,
      'knowledge-rag-federated': false,
    });
    const [, , options] = ctx.call.mock.calls[0];
    expect(options.timeout).toBeGreaterThan(5000);
  });

  test('no lookup starts after the deadline', async () => {
    const ctx = { meta: {}, call: jest.fn() };
    const results = await resolveReferencedCodes(
      ctx,
      references.slice(0, 2),
      {},
      {
        deadline: performance.now() - 1,
      }
    );
    expect(ctx.call).not.toHaveBeenCalled();
    expect(results[0].trace.map((row) => row.status)).toEqual(['not_started', 'not_started']);
  });
});
