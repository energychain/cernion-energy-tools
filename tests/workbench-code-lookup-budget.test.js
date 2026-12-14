'use strict';

const { resolveReferencedCodes } = require('../src/workbench-code-sources');

const references = Array.from({ length: 12 }, (_, index) => ({
  value: `Z${String(index).padStart(2, '0')}`,
  family: 'Prüfcode',
}));

describe('code lookups are bounded and end with the deadline (prod 2026-12-13)', () => {
  test('one search per source for up to eight codes, each hit assigned by exact code', async () => {
    const ctx = {
      meta: {},
      call: jest.fn(async (action) =>
        action === 'willi-mako.resolveStructure'
          ? {
              data: {
                sources: [
                  {
                    title: 'Codeliste',
                    sectionId: 's1',
                    excerpt: 'Prüfcode Z03 bedeutet Beispiel.',
                  },
                ],
              },
            }
          : { results: [] }
      ),
    };
    const results = await resolveReferencedCodes(ctx, references, {});
    expect(results).toHaveLength(12);
    expect(ctx.call).toHaveBeenCalledTimes(3);
    const willi = ctx.call.mock.calls.find(([action]) => action === 'willi-mako.resolveStructure');
    expect(willi[1].query).toContain('Z00');
    expect(willi[1].query).toContain('Z07');
    expect(willi[1].query).not.toContain('Z08');
    expect(results[3]).toMatchObject({ value: 'Z03', status: 'resolved' });
    expect(results[3].sources[0]).toMatchObject({ source: 'willi-mako', sectionId: 's1' });
    expect(results[2].status).toBe('unresolved');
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
