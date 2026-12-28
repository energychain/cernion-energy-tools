'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ServiceBroker } = require('moleculer');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cernion-companion-memory-'));
process.env.COMPANION_MEMORY_DB_PATH = path.join(root, 'db');
process.env.COMPANION_MEMORY_FILES_PATH = path.join(root, 'files');

const MemoryService = require('../../services/companion-memory.service');
const memory = require('../../src/companion/memory');

const CONN = 'rds.example.test / ||Abrechnung';
const authed = (tenantId = 'tenant-a', userId = 'user-1') => ({
  meta: { tenantId, authUser: { userId, tenantId, roles: [] } },
});
const shot = (extra = {}) => ({
  connectionKey: CONN,
  image: Buffer.from('jpeg-bytes').toString('base64'),
  mimeType: 'image/jpeg',
  screen: { width: 1280, height: 800 },
  ...extra,
});

describe('companion application memory', () => {
  const broker = new ServiceBroker({ logger: false });
  const service = broker.createService(MemoryService);
  const previous = { ...process.env };

  beforeAll(async () => {
    process.env.COMPANION_ENABLED = 'true';
    await broker.start();
  });
  afterAll(async () => {
    await broker.stop();
    process.env = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('an observation is stored per tenant and connection, with its actions', async () => {
    const { id } = await broker.call(
      'companion-memory.record',
      shot({
        actions: [
          { type: 'click', point: { x: 10.6, y: 20.2 }, button: 'left' },
          { type: 'type', text: '50412345678' },
          { type: 'key', key: 'Enter' },
        ],
        caseId: 'case-9',
      }),
      authed()
    );
    const listed = await broker.call('companion-memory.list', { connectionKey: CONN }, authed());
    expect(listed.count).toBe(1);
    expect(listed.recent[0]).toMatchObject({
      id,
      caseId: 'case-9',
      actions: [
        { type: 'click', point: { x: 11, y: 20 }, button: 'left' },
        { type: 'type', text: '50412345678' },
        { type: 'key', key: 'Enter' },
      ],
    });
    const dir = memory.connectionDir(process.env.COMPANION_MEMORY_FILES_PATH, 'tenant-a', CONN);
    expect(fs.readFileSync(path.join(dir, `${id}.jpg`)).toString()).toBe('jpeg-bytes');
    // Another tenant sees nothing of it.
    const other = await broker.call(
      'companion-memory.list',
      { connectionKey: CONN },
      authed('tenant-b')
    );
    expect(other.count).toBe(0);
  });

  test('forget removes the connection’s observations and images, only of the caller’s tenant', async () => {
    await broker.call('companion-memory.record', shot(), authed('tenant-b'));
    const before = await broker.call('companion-memory.list', { connectionKey: CONN }, authed());
    expect(before.count).toBeGreaterThan(0);
    const { deleted } = await broker.call(
      'companion-memory.forget',
      { connectionKey: CONN },
      authed()
    );
    expect(deleted).toBe(before.count);
    const dir = memory.connectionDir(process.env.COMPANION_MEMORY_FILES_PATH, 'tenant-a', CONN);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(
      (await broker.call('companion-memory.list', { connectionKey: CONN }, authed('tenant-b')))
        .count
    ).toBe(1);
  });

  test('observations past the retention period are swept', async () => {
    await broker.call('companion-memory.record', shot(), authed());
    const later = Date.now() + (memory.retentionDays() + 1) * 24 * 60 * 60 * 1000;
    expect(await service.sweepExpired(later)).toBe(2);
    expect(
      (await broker.call('companion-memory.list', { connectionKey: CONN }, authed())).count
    ).toBe(0);
  });

  test('without a token, or with the memory switched off, nothing is recorded', async () => {
    await expect(broker.call('companion-memory.record', shot(), {})).rejects.toMatchObject({
      code: 401,
    });
    process.env.COMPANION_MEMORY = 'false';
    await expect(broker.call('companion-memory.record', shot(), authed())).rejects.toMatchObject({
      type: 'MEMORY_DISABLED',
    });
    delete process.env.COMPANION_MEMORY;
  });
});
