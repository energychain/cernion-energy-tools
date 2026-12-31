'use strict';

const path = require('path');
const os = require('os');
const { ServiceBroker } = require('moleculer');

process.env.COMPANION_DB_PATH = path.join(os.tmpdir(), `cernion-companion-test-${Date.now()}`);

const llm = require('../../src/llm-client');
const CompanionService = require('../../services/companion.service');

function png(width, height) {
  const header = Buffer.alloc(32);
  header.writeUInt32BE(0x89504e47, 0);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header.toString('base64');
}

const authed = (tenantId = 'tenant-a', userId = 'user-1') => ({
  meta: { tenantId, authUser: { userId, tenantId, roles: [] } },
});

describe('companion service', () => {
  const broker = new ServiceBroker({ logger: false });
  broker.createService(CompanionService);
  const previous = process.env.COMPANION_ENABLED;

  beforeAll(() => broker.start());
  afterAll(async () => {
    await broker.stop();
    process.env.COMPANION_ENABLED = previous;
  });
  beforeEach(() => {
    process.env.COMPANION_ENABLED = 'true';
    jest.restoreAllMocks();
  });

  const analyzeParams = (extra = {}) => ({
    task: 'next_step',
    image: png(1280, 800),
    mimeType: 'image/png',
    screen: { width: 1280, height: 800 },
    goal: 'Menü Vertrag öffnen',
    ...extra,
  });

  test('is off unless enabled', async () => {
    process.env.COMPANION_ENABLED = 'false';
    await expect(broker.call('companion.listBlocks', {}, authed())).rejects.toMatchObject({
      code: 404,
      type: 'COMPANION_DISABLED',
    });
  });

  test('requires an authenticated caller', async () => {
    await expect(broker.call('companion.listBlocks', {}, { meta: {} })).rejects.toMatchObject({
      code: 401,
    });
  });

  test('analyze proposes one step and never executes it', async () => {
    const spy = jest
      .spyOn(llm, 'describeImage')
      .mockResolvedValue(
        '{"observation":"Menüleiste","done":false,"action":{"type":"click","target":"Menü Vertrag","point":[205,33]},"effect":"navigation"}'
      );
    const result = await broker.call('companion.analyze', analyzeParams(), authed());
    expect(result).toMatchObject({
      task: 'next_step',
      action: { type: 'click', point: { x: 205, y: 33 } },
      requiresConfirmation: true,
    });
    const [image, prompt, options] = spy.mock.calls[0];
    expect(image.mimeType).toBe('image/png');
    expect(prompt).toMatch(/Menü Vertrag öffnen/);
    expect(options.tenantId).toBe('tenant-a');
  });

  test('analyze reads the values of a view with the fields asked for', async () => {
    const spy = jest
      .spyOn(llm, 'describeImage')
      .mockResolvedValue(
        '{"title":"Verträge","fields":[{"label":"Kennung","value":"10000000001"}],"table":null,"buttons":[{"label":"Suchen","colour":"blue"}]}'
      );
    const result = await broker.call(
      'companion.analyze',
      analyzeParams({ task: 'read_values', goal: undefined, wanted: ['Kennung'] }),
      authed()
    );
    expect(result).toMatchObject({
      task: 'read_values',
      title: 'Verträge',
      fields: [{ label: 'Kennung', value: '10000000001' }],
      table: null,
      buttons: [{ label: 'Suchen', colour: 'blue', enabled: true }],
    });
    expect(spy.mock.calls[0][1]).toMatch(
      /Besonders gefragt sind diese Felder bzw\. Spalten: Kennung\./u
    );
  });

  test('analyze rejects a screen size that differs from the PNG', async () => {
    jest.spyOn(llm, 'describeImage').mockResolvedValue('{}');
    await expect(
      broker.call(
        'companion.analyze',
        analyzeParams({ screen: { width: 1024, height: 768 } }),
        authed()
      )
    ).rejects.toMatchObject({ type: 'SCREEN_SIZE_MISMATCH' });
  });

  test('analyze reports unreadable model output as 502', async () => {
    jest.spyOn(llm, 'describeImage').mockResolvedValue('keine Ahnung');
    await expect(broker.call('companion.analyze', analyzeParams(), authed())).rejects.toMatchObject(
      { code: 502, type: 'model_output_unreadable' }
    );
  });

  test('a vision call that runs out of time is a 504, tried once, below the proxy minute', async () => {
    const spy = jest
      .spyOn(llm, 'describeImage')
      .mockRejectedValue(new Error('LLM timeout after 55000ms'));
    await expect(broker.call('companion.analyze', analyzeParams(), authed())).rejects.toMatchObject(
      { code: 504, type: 'VISION_TIMEOUT' }
    );
    const options = spy.mock.calls[0][2];
    expect(options.timeoutMs).toBeLessThan(60000);
    expect(options.maxRetries).toBe(1);
  });

  test('task-specific inputs are required', async () => {
    await expect(
      broker.call('companion.analyze', analyzeParams({ task: 'locate' }), authed())
    ).rejects.toMatchObject({ type: 'TARGET_REQUIRED' });
    await expect(
      broker.call(
        'companion.analyze',
        analyzeParams({ task: 'describe_point', point: { x: 2000, y: 1 } }),
        authed()
      )
    ).rejects.toMatchObject({ type: 'POINT_REQUIRED' });
    await expect(
      broker.call('companion.analyze', analyzeParams({ task: 'instruct' }), authed())
    ).rejects.toMatchObject({ type: 'INSTRUCTION_REQUIRED' });
    await expect(
      broker.call('companion.analyze', analyzeParams({ task: 'verify' }), authed())
    ).rejects.toMatchObject({ type: 'EXPECTATION_REQUIRED' });
    await expect(
      broker.call('companion.analyze', analyzeParams({ task: 'fill_fields' }), authed())
    ).rejects.toMatchObject({ type: 'VALUES_REQUIRED' });
  });

  const CONN = 'rds.example.test / ||Abrechnung';
  const START = { name: 'Abrechnung: Startseite', features: ['Menüleiste mit Vertrag'] };
  const SEARCH = { name: 'Abrechnung: Vertragssuche', features: ['Dialog Vertragssuche'] };
  const block = (extra = {}) => ({
    connectionKey: CONN,
    name: 'Vertragssuche öffnen',
    description: 'Öffnet die Suche über das Menü.',
    start: START,
    end: SEARCH,
    steps: [
      { action: { type: 'click' }, target: "Menü 'Vertrag' in der Menüleiste" },
      {
        action: { type: 'click' },
        target: 'Eintrag Suche im Menü Vertrag',
        hint: { x: 168, y: 65, width: 1280, height: 800 },
      },
      { action: { type: 'type', variable: 'zaehlpunkt', replace: true }, target: 'Feld Zählpunkt' },
      { action: { type: 'key', key: 'enter' } },
    ],
    ...extra,
  });

  test("a step keeps its button's colour; an unknown colour is refused", async () => {
    const steps = [{ action: { type: 'click' }, target: 'Schaltfläche Suchen', colour: 'blue' }];
    const created = await broker.call(
      'companion.createBlock',
      block({ connectionKey: 'colour-test', steps }),
      authed()
    );
    expect(created.steps[0].colour).toBe('blue');
    await expect(
      broker.call(
        'companion.createBlock',
        block({ connectionKey: 'colour-test', steps: [{ ...steps[0], colour: 'purple' }] }),
        authed()
      )
    ).rejects.toMatchObject({ code: 422 });
  });

  test('blocks are stored per tenant with their start and end state', async () => {
    const created = await broker.call('companion.createBlock', block(), authed());
    expect(created.variables).toEqual(['zaehlpunkt']);
    expect(created.steps[3].action.key).toBe('Enter');
    expect(created.steps[1].hint).toEqual({ x: 168, y: 65, width: 1280, height: 800 });
    expect(created.steps[2].action.replace).toBe(true);
    expect(created.start).toMatchObject({ name: START.name, features: START.features });
    expect(created.end.name).toBe(SEARCH.name);

    const own = await broker.call('companion.listBlocks', { connectionKey: CONN }, authed());
    expect(own.blocks.map((b) => b.id)).toContain(created.id);
    expect(own.blocks[0].start.name).toBe(START.name);
    const otherConnection = await broker.call(
      'companion.listBlocks',
      { connectionKey: 'other-host' },
      authed()
    );
    expect(otherConnection.blocks).toEqual([]);
    const otherTenant = await broker.call('companion.listBlocks', {}, authed('tenant-b'));
    expect(otherTenant.blocks).toEqual([]);
    await expect(
      broker.call('companion.getBlock', { id: created.id }, authed('tenant-b'))
    ).rejects.toMatchObject({ code: 404 });

    await broker.call('companion.deleteBlock', { id: created.id }, authed());
    await expect(
      broker.call('companion.getBlock', { id: created.id }, authed())
    ).rejects.toMatchObject({ code: 404 });
    const states = await broker.call('companion.listStates', { connectionKey: CONN }, authed());
    expect(states.states.map((state) => state.name)).toEqual([START.name, SEARCH.name]);
  });

  test('a state can only be deleted once no block uses it', async () => {
    const created = await broker.call(
      'companion.createBlock',
      block({ connectionKey: 'delete-test', start: { name: 'A' }, end: { name: 'B' } }),
      authed()
    );
    await expect(
      broker.call('companion.deleteState', { id: created.start.id }, authed())
    ).rejects.toMatchObject({ code: 409, type: 'STATE_IN_USE' });
    await broker.call('companion.deleteBlock', { id: created.id }, authed());
    await broker.call('companion.deleteState', { id: created.start.id }, authed());
    const left = await broker.call(
      'companion.listStates',
      { connectionKey: 'delete-test' },
      authed()
    );
    expect(left.states.map((state) => state.name)).toEqual(['B']);
  });

  test('blocks fit together through shared states of the same connection', async () => {
    const first = await broker.call('companion.createBlock', block(), authed());
    // Same state names, other spelling: the states are reused, not duplicated.
    const second = await broker.call(
      'companion.createBlock',
      block({
        name: 'Suche starten',
        start: { name: 'abrechnung: vertragssuche' },
        end: { id: first.end.id },
        steps: [{ action: { type: 'click' }, target: 'Schaltfläche Suche starten' }],
      }),
      authed()
    );
    expect(second.start.id).toBe(first.end.id);
    expect(second.end.id).toBe(first.end.id);
    const states = await broker.call('companion.listStates', { connectionKey: CONN }, authed());
    expect(states.states).toHaveLength(2);
    // A state id of another connection or tenant does not fit.
    await expect(
      broker.call(
        'companion.createBlock',
        block({ connectionKey: 'other-host', start: { id: first.start.id } }),
        authed()
      )
    ).rejects.toMatchObject({ type: 'STATE_CONNECTION_MISMATCH' });
    await expect(
      broker.call(
        'companion.createBlock',
        block({ start: { id: first.start.id } }),
        authed('tenant-b')
      )
    ).rejects.toMatchObject({ code: 404 });
    await expect(
      broker.call('companion.createBlock', block({ start: { features: ['x'] } }), authed())
    ).rejects.toMatchObject({ type: 'STATE_REQUIRED' });
  });

  test('recording a block again adds a version that becomes active only when chosen', async () => {
    const conn = 'version-test';
    const v1 = await broker.call('companion.createBlock', block({ connectionKey: conn }), authed());
    expect(v1).toMatchObject({ version: 1, active: true, previousId: null });
    const steps = block().steps.map((step, index) =>
      index === 0 ? { ...step, target: 'Eintrag in der Liste oben links' } : step
    );
    const v2 = await broker.call(
      'companion.createBlock',
      block({ connectionKey: conn, name: 'vertragssuche ÖFFNEN', steps }),
      authed()
    );
    expect(v2).toMatchObject({ version: 2, active: false, previousId: v1.id });

    const judge = jest.spyOn(llm, 'generateStructured').mockResolvedValue({
      pairs: [{ id: 0, sameElement: 'unclear', clearer: 'old', reason: 'neu ohne Beschriftung' }],
    });
    const result = await broker.call(
      'companion.compareBlocks',
      { baseId: v1.id, candidateId: v2.id },
      authed()
    );
    // Only the pair whose descriptions differ goes to the model.
    expect(judge).toHaveBeenCalledTimes(1);
    expect(judge.mock.calls[0][1]).toMatch(/id 0: alt „Menü 'Vertrag' in der Menüleiste“/);
    expect(result.start.same).toBe(true);
    expect(result.end.same).toBe(true);
    expect(result.steps[0]).toMatchObject({ verdict: 'unsharp', reasons: ['description'] });
    expect(result.steps[0].judgement.clearer).toBe('old');
    expect(result.summary).toEqual({ stable: 3, unsharp: 1, missing: 0, added: 0 });
    expect(result.judged).toBe(true);

    await broker.call('companion.activateBlock', { id: v2.id }, authed());
    let listed = (await broker.call('companion.listBlocks', { connectionKey: conn }, authed()))
      .blocks;
    expect(listed.map((b) => [b.version, b.active, b.versions])).toEqual([
      [2, true, 2],
      [1, false, 2],
    ]);
    // Deleting the active version makes the newest remaining one active.
    const removed = await broker.call('companion.deleteBlock', { id: v2.id }, authed());
    expect(removed.activated).toBe(v1.id);
    listed = (await broker.call('companion.listBlocks', { connectionKey: conn }, authed())).blocks;
    expect(listed.map((b) => [b.version, b.active])).toEqual([[1, true]]);
  });

  test('a comparison without a model answer marks differing descriptions as unclear', async () => {
    const conn = 'compare-fallback';
    const a = await broker.call('companion.createBlock', block({ connectionKey: conn }), authed());
    const b = await broker.call(
      'companion.createBlock',
      block({
        connectionKey: conn,
        end: { name: 'Abrechnung: Startseite' },
        steps: [{ action: { type: 'click' }, target: 'Menü Vertrag' }],
      }),
      authed()
    );
    jest.spyOn(llm, 'generateStructured').mockRejectedValue(new Error('down'));
    const result = await broker.call(
      'companion.compareBlocks',
      { baseId: a.id, candidateId: b.id },
      authed()
    );
    expect(result.judged).toBe(false);
    expect(result.end).toMatchObject({ same: false });
    expect(result.steps.map((row) => row.verdict)).toEqual([
      'unsharp',
      'missing',
      'missing',
      'missing',
    ]);
    await expect(
      broker.call('companion.compareBlocks', { baseId: a.id, candidateId: b.id }, authed('t-x'))
    ).rejects.toMatchObject({ code: 404 });
  });

  test('state names differing only in quote marks or punctuation are the same state', async () => {
    const conn = 'quote-test';
    const a = await broker.call(
      'companion.createBlock',
      block({
        connectionKey: conn,
        start: { name: 'Desktop' },
        end: { name: 'Schleupen "Willkommen" Seite' },
      }),
      authed()
    );
    const b = await broker.call(
      'companion.createBlock',
      block({
        connectionKey: conn,
        name: 'Mandant wählen',
        start: { name: 'schleupen „Willkommen“  Seite“' },
        end: { name: 'Hauptseite' },
      }),
      authed()
    );
    expect(b.start.id).toBe(a.end.id);
  });

  test('a duplicate state is merged into another: blocks point to it, the duplicate is gone', async () => {
    const conn = 'merge-test';
    const a = await broker.call(
      'companion.createBlock',
      block({ connectionKey: conn, start: { name: 'Desktop' }, end: { name: 'Login' } }),
      authed()
    );
    const b = await broker.call(
      'companion.createBlock',
      block({
        connectionKey: conn,
        name: 'B',
        start: { name: 'Anmeldemaske' },
        end: { name: 'Start' },
      }),
      authed()
    );
    expect(b.start.id).not.toBe(a.end.id);
    await expect(
      broker.call('companion.mergeState', { id: b.start.id, into: a.end.id }, authed('tenant-b'))
    ).rejects.toMatchObject({ code: 404 });
    const merged = await broker.call(
      'companion.mergeState',
      { id: b.start.id, into: a.end.id },
      authed()
    );
    expect(merged).toMatchObject({ into: a.end.id, name: 'Login', blocks: 1 });
    const again = await broker.call('companion.getBlock', { id: b.id }, authed());
    expect(again.start).toMatchObject({ id: a.end.id, name: 'Login' });
    expect(again.steps).toEqual(b.steps);
    const states = await broker.call('companion.listStates', { connectionKey: conn }, authed());
    expect(states.states.map((st) => st.name).sort()).toEqual(['Desktop', 'Login', 'Start']);
    await expect(
      broker.call('companion.mergeState', { id: a.end.id, into: a.end.id }, authed())
    ).rejects.toMatchObject({ code: 422, type: 'SAME_STATE' });
  });

  test('a state confirmed by the user keeps further views as variants, also from a merge', async () => {
    const conn = 'variant-test';
    const a = await broker.call(
      'companion.createBlock',
      block({
        connectionKey: conn,
        start: { name: 'Desktop', features: ['Symbol Netz'] },
        end: { name: 'Hauptseite', features: ['Aufgabenliste', 'Menü Vertrag'] },
      }),
      authed()
    );
    const id = a.end.id;
    const add = (features, who = authed()) =>
      broker.call('companion.addStateVariant', { id, features }, who);
    await expect(add(['x'], authed('tenant-b'))).rejects.toMatchObject({ code: 404 });
    await expect(add(['  '])).rejects.toMatchObject({ code: 422 });
    // Its own features, in another order or case, are no new view.
    expect(await add(['menü vertrag', 'Aufgabenliste'])).toMatchObject({ added: false });
    const first = await add([' Kopfzeile Hauptseite ', 'Reiter Start']);
    expect(first).toMatchObject({ added: true });
    expect(first.state.variants).toEqual([['Kopfzeile Hauptseite', 'Reiter Start']]);
    expect(await add(['Reiter Start', 'kopfzeile hauptseite'])).toMatchObject({ added: false });
    for (const n of [2, 3, 4]) await add([`Ansicht ${n}`]);
    const listed = await broker.call('companion.listStates', { connectionKey: conn }, authed());
    // The newest three are kept.
    expect(listed.states.find((st) => st.id === id).variants).toEqual([
      ['Ansicht 2'],
      ['Ansicht 3'],
      ['Ansicht 4'],
    ]);
    const block2 = await broker.call('companion.getBlock', { id: a.id }, authed());
    expect(block2.end.variants).toHaveLength(3);
    const forgot = await broker.call(
      'companion.forgetVariants',
      { id, features: ['ansicht 3'] },
      authed()
    );
    expect(forgot).toMatchObject({ forgotten: 1 });
    expect(forgot.state.variants).toEqual([['Ansicht 2'], ['Ansicht 4']]);
    expect(await broker.call('companion.forgetVariants', { id }, authed())).toMatchObject({
      forgotten: 2,
      state: { variants: [] },
    });

    // A merged duplicate described the same screen: its features become a variant.
    const b = await broker.call(
      'companion.createBlock',
      block({
        connectionKey: conn,
        name: 'B',
        start: { name: 'Startseite', features: ['Reiter Start', 'Kopfzeile'] },
        end: { name: 'Suche' },
      }),
      authed()
    );
    await broker.call('companion.mergeState', { id: b.start.id, into: id }, authed());
    const merged = await broker.call('companion.listStates', { connectionKey: conn }, authed());
    expect(merged.states.find((st) => st.id === id)).toMatchObject({
      features: ['Aufgabenliste', 'Menü Vertrag'],
      variants: [['Reiter Start', 'Kopfzeile']],
    });
  });

  test('blocks refuse clicks without target, bad keys and ambiguous typing', async () => {
    const bad = [
      [{ action: { type: 'click' } }],
      [{ action: { type: 'key', key: 'Win+R' } }],
      [{ action: { type: 'type', text: 'a', variable: 'b' } }],
      [{ action: { type: 'type' } }],
    ];
    for (const steps of bad) {
      await expect(
        broker.call('companion.createBlock', block({ steps }), authed())
      ).rejects.toMatchObject({ code: 422 });
    }
  });

  test('journal steps of the same millisecond keep their order', async () => {
    const sessionId = 'sess_order_1';
    const kinds = ['proposed', 'confirmed', 'executed', 'proposed', 'rejected', 'user_took_over'];
    for (const kind of kinds) {
      await broker.call('companion.recordStep', { sessionId, kind, target: 'Menü' }, authed());
    }
    const { steps } = await broker.call('companion.listSteps', { sessionId }, authed());
    expect(steps.map((s) => s.kind)).toEqual(kinds);
    expect(steps[0].seq).toBeUndefined();
  });

  test('journal keeps steps per tenant and session without typed text', async () => {
    const sessionId = 'sess_12345678';
    await broker.call(
      'companion.recordStep',
      { sessionId, kind: 'proposed', action: { type: 'click' }, target: 'Menü Vertrag' },
      authed()
    );
    await broker.call(
      'companion.recordStep',
      { sessionId, kind: 'confirmed', action: { type: 'click' }, target: 'Menü Vertrag' },
      authed()
    );
    const { steps } = await broker.call('companion.listSteps', { sessionId }, authed());
    expect(steps.map((s) => s.kind)).toEqual(['proposed', 'confirmed']);
    expect(steps[0]).toMatchObject({ userId: 'user-1', target: 'Menü Vertrag' });
    expect(steps[0].action.text).toBeUndefined();
    const other = await broker.call('companion.listSteps', { sessionId }, authed('tenant-b'));
    expect(other.steps).toEqual([]);
  });

  test('lists more than the 25 documents PouchDB returns by default', async () => {
    const conn = 'many-test';
    for (let i = 0; i < 27; i += 1) {
      await broker.call(
        'companion.createBlock',
        block({
          connectionKey: conn,
          name: `Block ${i}`,
          start: { name: `Zustand ${i}` },
          end: { name: `Zustand ${i + 1}` },
          steps: [{ action: { type: 'key', key: 'enter' } }],
        }),
        authed()
      );
    }
    const { blocks } = await broker.call('companion.listBlocks', { connectionKey: conn }, authed());
    expect(blocks).toHaveLength(27);
    const { states } = await broker.call('companion.listStates', { connectionKey: conn }, authed());
    expect(states).toHaveLength(28);
    const sessionId = 'sess_many_steps';
    for (let i = 0; i < 27; i += 1) {
      await broker.call('companion.recordStep', { sessionId, kind: 'note' }, authed());
    }
    const { steps } = await broker.call('companion.listSteps', { sessionId }, authed());
    expect(steps).toHaveLength(27);
  });

  describe('flows', () => {
    const conn = 'flow-test';
    const make = (name, start, end, steps) =>
      broker.call(
        'companion.createBlock',
        block({ connectionKey: conn, name, start: { name: start }, end: { name: end }, steps }),
        authed()
      );
    const click = (target) => ({ action: { type: 'click' }, target });

    beforeAll(async () => {
      process.env.COMPANION_ENABLED = 'true';
      await make('A öffnen', 'Desktop', 'Start', [click('Symbol A')]);
      await make('Suche öffnen', 'Start', 'Suche', [click('Menü Suche'), click('Eintrag Suche')]);
      await make('Nach MaLo suchen', 'Suche', 'Suche', [
        { action: { type: 'type', variable: 'MaLo', replace: true }, target: 'Feld MaLo' },
        { action: { type: 'key', key: 'enter' } },
      ]);
    });

    const save = (blocks, extra = {}) =>
      broker.call(
        'companion.createFlow',
        { connectionKey: conn, name: 'Fallakte', blocks, ...extra },
        authed()
      );
    // One manual run in which every step was confirmed.
    const cleanRun = async (id, results, pauses, extra = {}) => {
      const run = await broker.call('companion.startFlowRun', { id, mode: 'manual' }, authed());
      return broker.call(
        'companion.finishFlowRun',
        {
          id,
          runId: run.runId,
          status: 'completed',
          results,
          pauses,
          allConfirmed: true,
          ...extra,
        },
        authed()
      );
    };
    // Three clean manual runs, then the person lets the flow run by itself.
    const learn = async (id, results, pauses) => {
      for (let round = 0; round < 3; round += 1) await cleanRun(id, results, pauses);
      return broker.call('companion.approveFlow', { id }, authed());
    };

    test('a flow resolves its blocks, lists inputs and gaps, and refuses unknown blocks', async () => {
      const flow = await save(['a öffnen', 'Suche öffnen', 'Nach MaLo suchen']);
      expect(flow.blocks.map((b) => b.name)).toEqual([
        'A öffnen',
        'Suche öffnen',
        'Nach MaLo suchen',
      ]);
      expect(flow.gaps).toEqual([]);
      expect(flow.inputs).toEqual(['MaLo']);
      expect(flow.automatable).toBe(false);
      const gappy = await save(['A öffnen', 'Nach MaLo suchen'], { name: 'Lücke' });
      expect(gappy.gaps).toEqual([
        expect.objectContaining({ after: 1, end: expect.objectContaining({ name: 'Start' }) }),
      ]);
      await expect(save(['A öffnen', 'Gibt es nicht'])).rejects.toMatchObject({
        code: 422,
        type: 'UNKNOWN_BLOCK',
      });
      const list = await broker.call('companion.listFlows', { connectionKey: conn }, authed());
      expect(list.flows.map((f) => f.name)).toEqual(['Fallakte', 'Lücke']);
      expect(list.flows[0].blocks[1]).toMatchObject({ stepCount: 2 });
      expect(list.flows[0].blocks[1].steps).toBeUndefined();
    });

    test('automatic runs need three clean manual runs of the same block versions and the person', async () => {
      const flow = await save(['A öffnen', 'Suche öffnen', 'Nach MaLo suchen']);
      await expect(
        broker.call('companion.startFlowRun', { id: flow.id, mode: 'auto' }, authed())
      ).rejects.toMatchObject({ code: 409, type: 'FLOW_NOT_APPROVED' });

      // A manual run with a step taken over by the user does not count.
      const taken = await broker.call(
        'companion.startFlowRun',
        { id: flow.id, mode: 'manual' },
        authed()
      );
      const notApproved = await broker.call(
        'companion.finishFlowRun',
        {
          id: flow.id,
          runId: taken.runId,
          status: 'completed',
          results: ['ok', 'ok', 'ok'],
          pauses: [[1000], [2000, 500], [800, 700]],
          allConfirmed: false,
        },
        authed()
      );
      expect(notApproved).toMatchObject({
        approved: false,
        automatable: false,
        learning: { cleanRuns: 0, needed: 3, ready: false },
      });

      const manual = await broker.call(
        'companion.startFlowRun',
        { id: flow.id, mode: 'manual' },
        authed()
      );
      expect(manual.flow.blocks[2].steps).toHaveLength(2);
      expect(manual.pauses).toBeUndefined();
      // Pauses must fit the steps.
      await expect(
        broker.call(
          'companion.finishFlowRun',
          {
            id: flow.id,
            runId: manual.runId,
            status: 'completed',
            results: ['ok', 'ok', 'ok'],
            pauses: [[1000], [2000], [800, 700]],
            allConfirmed: true,
          },
          authed()
        )
      ).rejects.toMatchObject({ type: 'INVALID_PAUSES' });
      const done = await broker.call(
        'companion.finishFlowRun',
        {
          id: flow.id,
          runId: manual.runId,
          status: 'completed',
          results: ['ok', 'ok', 'ok'],
          pauses: [[1000], [45000, 500], [800, 9999999]],
          allConfirmed: true,
          // Vision answers of the run; unknown fields are dropped.
          vision: { calls: 12, failures: 1, p50Ms: 1900, p95Ms: 7400, maxMs: 9800, image: 'x' },
        },
        authed()
      );
      expect(done).toMatchObject({
        approved: false,
        automatable: false,
        learning: { cleanRuns: 1, needed: 3, ready: false },
      });
      await expect(
        broker.call(
          'companion.finishFlowRun',
          { id: flow.id, runId: manual.runId, status: 'completed', results: [] },
          authed()
        )
      ).rejects.toMatchObject({ code: 409, type: 'RUN_FINISHED' });
      // Not learned yet: the person cannot approve it, nothing runs by itself.
      await expect(
        broker.call('companion.approveFlow', { id: flow.id }, authed())
      ).rejects.toMatchObject({ code: 409, type: 'NOT_LEARNED' });
      const second = await cleanRun(flow.id, ['ok', 'ok', 'ok'], [[1000], [44000, 500], [800, 1]]);
      expect(second.learning).toMatchObject({ cleanRuns: 2 });
      const third = await cleanRun(
        flow.id,
        ['ok', 'ok', 'ok'],
        [[1000], [45000, 500], [800, 9999999]]
      );
      expect(third).toMatchObject({
        approved: false,
        automatable: false,
        learning: { cleanRuns: 3, ready: true },
      });
      const learned = await broker.call('companion.getFlow', { id: flow.id }, authed());
      expect(learned).toMatchObject({ automatable: false, learning: { ready: true } });
      const approvedView = await broker.call('companion.approveFlow', { id: flow.id }, authed());
      expect(approvedView).toMatchObject({ automatable: true, learning: null });
      expect(approvedView.approval.runId).toBe(third.runId);
      expect(approvedView.approval.learnedFrom).toEqual([manual.runId, second.runId, third.runId]);
      // Approving again changes nothing.
      expect(
        (await broker.call('companion.approveFlow', { id: flow.id }, authed())).approval.at
      ).toBe(approvedView.approval.at);

      const auto = await broker.call(
        'companion.startFlowRun',
        { id: flow.id, mode: 'auto' },
        authed()
      );
      // The user's long look at the second block is kept; pauses are capped at 10 minutes.
      expect(auto.pauses).toEqual([[1000], [45000, 500], [800, 600000]]);

      // Saving the flow again unchanged keeps the approval; another order resets it.
      expect((await save(['A öffnen', 'Suche öffnen', 'Nach MaLo suchen'])).automatable).toBe(true);

      // A new active version of a block needs the manual run again.
      const v2 = await make('Suche öffnen', 'Start', 'Suche', [click('Menü Suche')]);
      expect((await broker.call('companion.getFlow', { id: flow.id }, authed())).automatable).toBe(
        true
      );
      await broker.call('companion.activateBlock', { id: v2.id }, authed());
      const after = await broker.call('companion.getFlow', { id: flow.id }, authed());
      expect(after.automatable).toBe(false);
      expect(after.approval).toMatchObject({ runId: third.runId });
      // The count starts again for the new version.
      expect(after.learning).toMatchObject({ cleanRuns: 0, ready: false });
      await expect(
        broker.call('companion.startFlowRun', { id: flow.id, mode: 'auto' }, authed())
      ).rejects.toMatchObject({ type: 'FLOW_NOT_APPROVED' });

      const { runs } = await broker.call('companion.listFlowRuns', { id: flow.id }, authed());
      expect(
        runs.map((r) => [r.mode, r.status, r.approved, r.learning?.cleanRuns ?? null])
      ).toEqual([
        ['auto', 'running', false, null],
        ['manual', 'completed', false, 3],
        ['manual', 'completed', false, 2],
        ['manual', 'completed', false, 1],
        ['manual', 'completed', false, 0],
      ]);
      // The run log names blocks and results, never the values typed.
      expect(JSON.stringify(runs)).not.toMatch(/pauses|values/);
      expect(runs[3].blocks[0]).toMatchObject({ name: 'A öffnen', result: 'ok' });
      expect(runs[3].vision).toEqual({
        calls: 12,
        failures: 1,
        p50Ms: 1900,
        p95Ms: 7400,
        maxMs: 9800,
      });
      expect(runs[4].vision).toBeNull();
    });

    test('a return path bridges a gap to its end state and is part of the approval', async () => {
      const conn2 = 'return-test';
      const mk = (name, start, end, extra = {}) =>
        broker.call(
          'companion.createBlock',
          block({
            connectionKey: conn2,
            name,
            start: { name: start },
            end: { name: end },
            steps: [click(`Ziel ${name}`)],
            ...extra,
          }),
          authed()
        );
      await mk('Hauptseite öffnen', 'Desktop', 'Hauptseite');
      await mk('Verträge öffnen', 'Hauptseite', 'Verträge');
      await mk('Meldungen öffnen', 'Hauptseite', 'Meldungen');
      const back = await mk('Zurück zur Hauptseite', 'Verträge', 'Hauptseite');
      expect(back.fromAnywhere).toBe(false);
      const flowOf = () =>
        broker.call(
          'companion.createFlow',
          {
            connectionKey: conn2,
            name: 'Akte',
            blocks: ['Hauptseite öffnen', 'Verträge öffnen', 'Meldungen öffnen'],
          },
          authed()
        );
      // Without a return path the gap stays open.
      const open = await flowOf();
      expect(open.gaps).toEqual([
        expect.objectContaining({ from: 'Verträge öffnen', to: 'Meldungen öffnen', bridge: null }),
      ]);
      expect(open.blocks).toHaveLength(3);

      const marked = await broker.call(
        'companion.markReturnPath',
        { id: back.id, enabled: true },
        authed()
      );
      expect(marked).toMatchObject({ fromAnywhere: true, versions: 1 });
      const bridged = await flowOf();
      expect(bridged.gaps[0].bridge).toMatchObject({ id: back.id, name: 'Zurück zur Hauptseite' });
      expect(bridged.blocks.map((b) => [b.name, Boolean(b.bridge)])).toEqual([
        ['Hauptseite öffnen', false],
        ['Verträge öffnen', false],
        ['Zurück zur Hauptseite', true],
        ['Meldungen öffnen', false],
      ]);
      expect(bridged.blocks[2].fromAnywhere).toBe(true);

      // The bridge is run, timed and approved like any other block.
      const run = await broker.call(
        'companion.startFlowRun',
        { id: bridged.id, mode: 'manual' },
        authed()
      );
      expect(run.flow.blocks).toHaveLength(4);
      const done = await learn(bridged.id, ['ok', 'ok', 'ok', 'ok'], [[100], [200], [3000], [400]]);
      expect(done.automatable).toBe(true);

      // A new recording keeps the mark; unmarking removes the bridge and the approval.
      const v2 = await mk('Zurück zur Hauptseite', 'Meldungen', 'Hauptseite');
      expect(v2.fromAnywhere).toBe(true);
      await broker.call('companion.markReturnPath', { id: back.id, enabled: false }, authed());
      const { blocks } = await broker.call(
        'companion.listBlocks',
        { connectionKey: conn2 },
        authed()
      );
      expect(
        blocks.filter((b) => b.name === 'Zurück zur Hauptseite').map((b) => b.fromAnywhere)
      ).toEqual([false, false]);
      const after = await broker.call('companion.getFlow', { id: bridged.id }, authed());
      expect(after.gaps[0].bridge).toBeNull();
      expect(after.automatable).toBe(false);
    });

    test('a preparation runs first, brings any screen to the first start and is approved with the flow', async () => {
      const conn3 = 'prepare-test';
      const mk = (name, start, end, extra = {}) =>
        broker.call(
          'companion.createBlock',
          block({
            connectionKey: conn3,
            name,
            start: { name: start },
            end: { name: end },
            steps: [click(`Ziel ${name}`)],
            ...extra,
          }),
          authed()
        );
      await mk('Anwendung öffnen', 'Desktop', 'Startseite');
      await mk('Fenster schließen', 'Startseite', 'Startseite');
      const toDesktop = await mk('Zum Desktop', 'Startseite', 'Desktop', { fromAnywhere: true });
      const save = (prepare) =>
        broker.call(
          'companion.createFlow',
          { connectionKey: conn3, name: 'Mit Start', blocks: ['Anwendung öffnen'], prepare },
          authed()
        );
      // Only a return path can prepare.
      await expect(save('Fenster schließen')).rejects.toMatchObject({
        code: 422,
        type: 'PREPARE_NOT_RETURN_PATH',
      });
      const flow = await save('zum desktop');
      expect(flow.prepare).toEqual({
        name: 'Zum Desktop',
        missing: false,
        returnPath: true,
        leadsToStart: true,
      });
      expect(flow.blocks.map((b) => [b.name, Boolean(b.prepare)])).toEqual([
        ['Zum Desktop', true],
        ['Anwendung öffnen', false],
      ]);
      expect(flow.gaps).toEqual([]);
      const run = await broker.call(
        'companion.startFlowRun',
        { id: flow.id, mode: 'manual' },
        authed()
      );
      expect(run.flow.blocks).toHaveLength(2);
      // The preparation was not needed in these runs (already on the desktop): pause 0.
      const done = await learn(flow.id, ['ok', 'ok'], [[0], [1500]]);
      expect(done.automatable).toBe(true);
      const auto = await broker.call(
        'companion.startFlowRun',
        { id: flow.id, mode: 'auto' },
        authed()
      );
      expect(auto.pauses).toEqual([[0], [1500]]);
      // Saved again without a preparation: another flow, the manual run is needed again.
      const without = await save(undefined);
      expect(without.prepare).toBeNull();
      expect(without.automatable).toBe(false);
      // A preparation that leads elsewhere shows as gap.
      await broker.call('companion.markReturnPath', { id: toDesktop.id, enabled: true }, authed());
      const elsewhere = await mk('Zur Startseite', 'Desktop', 'Startseite', { fromAnywhere: true });
      expect(elsewhere.fromAnywhere).toBe(true);
      const odd = await save('Zur Startseite');
      expect(odd.prepare.leadsToStart).toBe(false);
      expect(odd.gaps[0]).toMatchObject({
        after: 0,
        from: 'Zur Startseite',
        to: 'Anwendung öffnen',
      });
    });

    test('flows belong to their tenant and are deleted with their runs', async () => {
      const flow = await save(['A öffnen'], { name: 'Kurz' });
      await expect(
        broker.call('companion.getFlow', { id: flow.id }, authed('tenant-b'))
      ).rejects.toMatchObject({ code: 404 });
      await broker.call('companion.startFlowRun', { id: flow.id, mode: 'manual' }, authed());
      const gone = await broker.call('companion.deleteFlow', { id: flow.id }, authed());
      expect(gone).toMatchObject({ deleted: true, runs: 1 });
      await expect(
        broker.call('companion.getFlow', { id: flow.id }, authed())
      ).rejects.toMatchObject({ code: 404 });
    });
  });
});
