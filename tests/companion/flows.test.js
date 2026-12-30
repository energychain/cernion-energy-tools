'use strict';

const flows = require('../../src/companion/flows');

const doc = (name, start, end, extra = {}) => ({
  _id: `cb:${name}`,
  name,
  startStateId: start,
  endStateId: end,
  steps: [{ action: { type: 'click' }, target: name }],
  ...extra,
});
const resolve = (flow, docs) =>
  flows.resolveFlow(flow, docs, {
    sameName: (a, b) => a.toLowerCase() === b.toLowerCase(),
    stateName: (id) => id,
    prefix: 'cb:',
  });

describe('companion flows: origin and skipped blocks', () => {
  const docs = [
    doc('Chrome starten', 'desktop', 'login'),
    doc('Anmelden', 'login', 'main'),
    doc('Akte holen', 'main', 'akte'),
    doc('Zur Hauptseite', 'any', 'main', { fromAnywhere: true }),
  ];

  test('a finish return path runs after the last block and is reported', () => {
    const view = resolve(
      { blocks: ['Chrome starten', 'Anmelden', 'Akte holen'], finish: 'zur hauptseite' },
      docs
    );
    expect(view.blocks.map((b) => [b.name, Boolean(b.finish)])).toEqual([
      ['Chrome starten', false],
      ['Anmelden', false],
      ['Akte holen', false],
      ['Zur Hauptseite', true],
    ]);
    expect(view.finish).toEqual({
      name: 'Zur Hauptseite',
      missing: false,
      returnPath: true,
      end: { id: 'main', name: 'main' },
    });
    expect(view.gaps).toEqual([]);
    const gone = resolve({ blocks: ['Anmelden'], finish: 'Weg' }, docs);
    expect(gone.finish).toMatchObject({ missing: true });
    expect(gone.missing).toEqual(['Weg']);
  });

  test('only blocks skipped at the start count as done', () => {
    expect(flows.approvableResults(['ok', 'ok'])).toBe(true);
    expect(flows.approvableResults(['skipped', 'skipped', 'ok', 'ok'])).toBe(true);
    expect(flows.approvableResults(['ok', 'skipped', 'ok'])).toBe(false);
    expect(flows.approvableResults(['skipped', 'skipped'])).toBe(false);
    expect(flows.approvableResults(['skipped', 'failed'])).toBe(false);
    expect(flows.BLOCK_RESULTS).toContain('skipped');
  });

  test('skipped blocks keep the pauses of the previous approval of the same version', () => {
    const runBlocks = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const previous = { blockIds: ['a', 'b', 'c'], pauses: [[1200], [3000, 400], [900]] };
    expect(
      flows.mergeSkippedPauses(
        [[0], [0, 0], [800]],
        ['skipped', 'skipped', 'ok'],
        previous,
        runBlocks
      )
    ).toEqual([[1200], [3000, 400], [800]]);
    // Another version at that position: the pause stays 0 (confirmed by hand when needed).
    expect(
      flows.mergeSkippedPauses(
        [[0], [0, 0], [800]],
        ['skipped', 'skipped', 'ok'],
        { ...previous, blockIds: ['x', 'b', 'c'] },
        runBlocks
      )
    ).toEqual([[0], [3000, 400], [800]]);
    expect(flows.mergeSkippedPauses(null, [], previous, runBlocks)).toBeNull();
    expect(flows.mergeSkippedPauses([[5]], ['ok'], null, runBlocks)).toEqual([[5]]);
  });
});

describe('companion flows: marked as only reading', () => {
  const step = (action) => ({ action, target: 'irgendwo' });
  const docs = [
    doc('Suchen', 'main', 'liste', {
      steps: [
        step({ type: 'click' }),
        step({ type: 'type', text: 'x' }),
        step({ type: 'key', key: 'Tab' }),
      ],
    }),
    doc('Bestätigen', 'liste', 'fertig', {
      steps: [step({ type: 'key', key: 'ctrl+Enter' }), step({ type: 'key', key: 'Delete' })],
    }),
  ];

  test('read-only holds for the marked block versions and only without blockers', () => {
    const plain = resolve({ blocks: ['Suchen'] }, docs);
    expect(plain).toMatchObject({ readOnly: false, readOnlyBlockers: [] });
    const mark = flows.readOnlyMark(plain, { by: 'u', at: 't' });
    expect(mark).toEqual({ blockIds: ['Suchen'], by: 'u', at: 't' });
    expect(resolve({ blocks: ['Suchen'], readOnly: mark }, docs).readOnly).toBe(true);
    // Another list of blocks (or another version) is not what was marked.
    expect(resolve({ blocks: ['Suchen', 'Bestätigen'], readOnly: mark }, docs).readOnly).toBe(
      false
    );
  });

  test('Enter, Delete and double clicks rule it out, whatever was marked', () => {
    const view = resolve({ blocks: ['Suchen', 'Bestätigen'] }, docs);
    expect(view.readOnlyBlockers).toEqual([
      { block: 'Bestätigen', step: 1, reason: 'key' },
      { block: 'Bestätigen', step: 2, reason: 'key' },
    ]);
    expect(flows.readOnlyMark(view, { by: 'u', at: 't' })).toBeNull();
    const forged = { blockIds: ['Suchen', 'Bestätigen'], by: 'u', at: 't' };
    expect(resolve({ blocks: ['Suchen', 'Bestätigen'], readOnly: forged }, docs).readOnly).toBe(
      false
    );
  });
});

describe('companion flows: learning by three clean runs', () => {
  const ids = ['a1', 'b1'];
  const clean = (learning, runId, pauses = [[1], [2]]) =>
    flows.learningAfter(learning, ids, { runId, clean: true, pauses });

  test('three clean runs in a row make the flow ready; a deviation starts again', () => {
    let learning = clean(null, 'r1');
    learning = clean(learning, 'r2');
    expect(flows.learningView(learning, ids)).toMatchObject({ cleanRuns: 2, ready: false });
    // A run with a correction or a block that did not go through resets the count.
    learning = flows.learningAfter(learning, ids, { runId: 'r3', clean: false, pauses: null });
    expect(flows.learningView(learning, ids)).toMatchObject({ cleanRuns: 0, runIds: [] });
    learning = clean(clean(clean(learning, 'r4'), 'r5'), 'r6', [[3], [4]]);
    expect(flows.learningView(learning, ids)).toEqual({
      cleanRuns: 3,
      needed: flows.LEARN_RUNS,
      ready: true,
      runIds: ['r4', 'r5', 'r6'],
    });
    expect(learning.pauses).toEqual([[3], [4]]);
    // Only the latest three count.
    expect(flows.learningView(clean(learning, 'r7'), ids).runIds).toEqual(['r5', 'r6', 'r7']);
  });

  test('another block version starts the count at zero', () => {
    const learning = clean(clean(clean(null, 'r1'), 'r2'), 'r3');
    expect(flows.learningView(learning, ['a1', 'b2'])).toMatchObject({
      cleanRuns: 0,
      ready: false,
    });
    expect(clean(learning, 'r4').runIds).toEqual(['r2', 'r3', 'r4']);
    expect(
      flows.learningAfter(learning, ['a1', 'b2'], { runId: 'r4', clean: true, pauses: [] }).runIds
    ).toEqual(['r4']);
  });

  test('an approved flow shows no learning; a flow approved after one run keeps its approval', () => {
    const docs = [doc('Suchen', 'Start', 'Suche')];
    const legacy = { blocks: ['Suchen'], approval: { runId: 'old', blockIds: ['Suchen'] } };
    expect(resolve(legacy, docs)).toMatchObject({ automatable: true, learning: null });
    const fresh = resolve({ blocks: ['Suchen'] }, docs);
    expect(fresh).toMatchObject({ automatable: false, learning: { cleanRuns: 0, needed: 3 } });
  });
});
