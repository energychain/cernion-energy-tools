'use strict';

const compare = require('../../src/companion/compare');

const click = (target, x, y) => ({
  action: { type: 'click' },
  target,
  ...(x != null ? { hint: { x, y, width: 1000, height: 800 } } : {}),
});

describe('companion block comparison', () => {
  test('aligns same actions by position and reports missing and added steps', () => {
    const base = [click('Menü Vertrag', 100, 30), click('Eintrag Suche', 120, 60)];
    const candidate = [
      click('Chrome in der Taskleiste', 500, 790),
      click('Menü Vertrag', 102, 31),
      { action: { type: 'type', text: 'nnstnv' } },
      click('Treffer Suche', 121, 62),
    ];
    const rows = compare.alignSteps(base, candidate);
    expect(rows).toEqual([
      { base: null, candidate: 0 },
      { base: 0, candidate: 1 },
      { base: null, candidate: 2 },
      { base: 1, candidate: 3 },
    ]);
    const pairs = compare.pairsToJudge(rows, base, candidate);
    expect(pairs).toEqual([{ index: 3, old: 'Eintrag Suche', new: 'Treffer Suche' }]);
    const judgements = compare.readJudgements(
      {
        pairs: [
          { id: 3, sameElement: 'same', clearer: 'equal' },
          { id: 9, sameElement: 'same' },
        ],
      },
      pairs
    );
    expect([...judgements.keys()]).toEqual([3]);
    const steps = compare.compareSteps(base, candidate, rows, judgements);
    expect(steps.map((row) => row.verdict)).toEqual(['added', 'stable', 'added', 'stable']);
    expect(compare.summarize(steps)).toEqual({ stable: 2, unsharp: 0, missing: 0, added: 2 });
  });

  test('a moved target, another typed value or another key makes a step unsharp', () => {
    const base = [
      click('Schaltfläche Anmelden', 900, 700),
      { action: { type: 'type', text: 'nnstnv' } },
      { action: { type: 'key', key: 'Enter' } },
    ];
    const candidate = [
      click('Schaltfläche Anmelden', 300, 200),
      { action: { type: 'type', variable: 'code' } },
      { action: { type: 'key', key: 'Tab' } },
    ];
    const steps = compare.compareSteps(base, candidate, compare.alignSteps(base, candidate));
    expect(steps.map((row) => [row.verdict, row.reasons])).toEqual([
      ['unsharp', ['position']],
      ['unsharp', ['typed']],
      ['unsharp', ['key']],
    ]);
    expect(steps[1].new).toEqual({ type: 'type', variable: 'code' });
  });

  test('differing descriptions without a judgement count as unclear', () => {
    const base = [click('Button unten rechts')];
    const candidate = [click("Schaltfläche 'Anmelden'")];
    const [row] = compare.compareSteps(base, candidate, compare.alignSteps(base, candidate));
    expect(row).toMatchObject({ verdict: 'unsharp', reasons: ['description'] });
    expect(row.judgement.sameElement).toBe('unclear');
    expect(compare.buildJudgePrompt([{ index: 0, old: 'a', new: 'b' }])).toMatch(
      /id 0: alt „a“ \| neu „b“/
    );
  });
});
