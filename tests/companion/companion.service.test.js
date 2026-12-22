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
});
