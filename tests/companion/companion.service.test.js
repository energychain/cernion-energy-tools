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
    await expect(broker.call('companion.listRoutines', {}, authed())).rejects.toMatchObject({
      code: 404,
      type: 'COMPANION_DISABLED',
    });
  });

  test('requires an authenticated caller', async () => {
    await expect(broker.call('companion.listRoutines', {}, { meta: {} })).rejects.toMatchObject({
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

  test('routines are stored per tenant with variables and normalized keys', async () => {
    const created = await broker.call(
      'companion.createRoutine',
      {
        name: 'Vertragssuche öffnen',
        steps: [
          { action: { type: 'click' }, target: "Menü 'Vertrag' in der Menüleiste" },
          {
            action: { type: 'click' },
            target: 'Eintrag Suche im Menü Vertrag',
            hint: { x: 168, y: 65, width: 1280, height: 800 },
          },
          { action: { type: 'type', variable: 'zaehlpunkt' }, target: 'Feld Zählpunkt' },
          { action: { type: 'key', key: 'enter' } },
        ],
      },
      authed()
    );
    expect(created.variables).toEqual(['zaehlpunkt']);
    expect(created.steps[3].action.key).toBe('Enter');
    expect(created.steps[1].hint).toEqual({ x: 168, y: 65, width: 1280, height: 800 });

    const own = await broker.call('companion.listRoutines', {}, authed());
    expect(own.routines.map((r) => r.id)).toContain(created.id);
    const other = await broker.call('companion.listRoutines', {}, authed('tenant-b'));
    expect(other.routines).toEqual([]);
    await expect(
      broker.call('companion.getRoutine', { id: created.id }, authed('tenant-b'))
    ).rejects.toMatchObject({ code: 404 });

    await broker.call('companion.deleteRoutine', { id: created.id }, authed());
    await expect(
      broker.call('companion.getRoutine', { id: created.id }, authed())
    ).rejects.toMatchObject({ code: 404 });
  });

  test('routines refuse clicks without target, bad keys and ambiguous typing', async () => {
    const bad = [
      [{ action: { type: 'click' } }],
      [{ action: { type: 'key', key: 'Win+R' } }],
      [{ action: { type: 'type', text: 'a', variable: 'b' } }],
      [{ action: { type: 'type' } }],
    ];
    for (const steps of bad) {
      await expect(
        broker.call('companion.createRoutine', { name: 'x', steps }, authed())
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
