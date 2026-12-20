'use strict';
// Mitdenken E1: CET delivers messages into a person's own Open WebUI chat. Synthetic tenants,
// organisations and people only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ServiceBroker } = require('moleculer');
const Deliveries = require('../services/chat-deliveries.service');
const { isChatDeliveryRequest } = require('../src/gateway-request-classifiers');
const caseState = require('../src/chat-delivery');

const gateway = (tenantId = 'tenant-a', externalOrgId = 'org-a') => ({
  meta: { apiToken: { type: 'gateway', client: 'open-webui', tenantId, externalOrgId } },
});

const addendum = (overrides = {}) => ({
  tenantId: 'tenant-a',
  actorId: 'actor-alice',
  externalOrgId: 'org-a',
  externalUserId: 'owui-alice',
  conversationId: 'chat-1',
  kind: 'reflection_addendum',
  text: 'Ergänzung zu meiner letzten Antwort: Die Frist beginnt erst mit dem Eingang.',
  dedupKey: 'addendum:tenant-a:actor-alice:open-webui:chat-1:3',
  ...overrides,
});

describe('chat deliveries (Mitdenken E1)', () => {
  let broker, dir, preference, cleared;
  const call = (action, params, opts) => broker.call(`chat-deliveries.${action}`, params, opts);

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-chat-deliveries-'));
    preference = 'all';
    cleared = [];
    broker = new ServiceBroker({ logger: false, transporter: null });
    broker.createService({
      ...Deliveries,
      settings: { ...Deliveries.settings, dbPath: path.join(dir, 'deliveries') },
    });
    broker.createService({
      name: 'notices',
      actions: { preferenceOf: () => ({ preference }) },
    });
    broker.createService({
      name: 'workbench',
      actions: {
        addendumDelivered(ctx) {
          cleared.push(ctx.params);
          return { cleared: true };
        },
      },
    });
    await broker.start();
  });
  afterEach(async () => {
    await broker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a queued message is claimed once by its organisation and delivered', async () => {
    const { queued, deliveryId } = await call('enqueue', addendum());
    expect(queued).toBe(true);
    const claim = await call('claim', {}, gateway());
    expect(claim.items).toEqual([
      expect.objectContaining({
        deliveryId,
        conversationId: 'chat-1',
        externalUserId: 'owui-alice',
        kind: 'reflection_addendum',
      }),
    ]);
    // Leased: a second writer (another Open WebUI worker) gets nothing meanwhile.
    expect((await call('claim', {}, gateway())).items).toEqual([]);
    const ack = await call(
      'ack',
      { deliveryId, outcome: 'delivered', messageId: 'm-1' },
      gateway()
    );
    expect(ack.status).toBe('delivered');
    expect(cleared).toEqual([
      expect.objectContaining({
        tenantId: 'tenant-a',
        actorId: 'actor-alice',
        conversationId: 'chat-1',
      }),
    ]);
    // Delivered stays delivered.
    const again = await call('ack', { deliveryId, outcome: 'rejected' }, gateway());
    expect(again.status).toBe('delivered');
  });

  test('another organisation or tenant neither sees nor acknowledges the message', async () => {
    const { deliveryId } = await call('enqueue', addendum());
    expect((await call('claim', {}, gateway('tenant-a', 'org-b'))).items).toEqual([]);
    expect((await call('claim', {}, gateway('tenant-b', 'org-a'))).items).toEqual([]);
    await expect(
      call('ack', { deliveryId, outcome: 'delivered' }, gateway('tenant-a', 'org-b'))
    ).rejects.toMatchObject({ code: 404 });
    await expect(
      call('ack', { deliveryId, outcome: 'delivered' }, gateway('tenant-b', 'org-a'))
    ).rejects.toMatchObject({ code: 404 });
    expect((await call('claim', {}, gateway())).items).toHaveLength(1);
  });

  test('only an Open WebUI gateway token claims or acknowledges', async () => {
    await call('enqueue', addendum());
    for (const meta of [
      {},
      { apiToken: { type: 'personal', tenantId: 'tenant-a' } },
      { apiToken: { type: 'gateway', client: 'open-webui', tenantId: 'tenant-a' } },
      {
        apiToken: {
          type: 'gateway',
          client: 'other',
          tenantId: 'tenant-a',
          externalOrgId: 'org-a',
        },
      },
    ])
      await expect(call('claim', {}, { meta })).rejects.toMatchObject({ code: 403 });
  });

  test('a rejected chat is not retried; a busy chat is released for the next claim', async () => {
    const first = await call('enqueue', addendum());
    const second = await call('enqueue', addendum({ dedupKey: 'other', conversationId: 'chat-2' }));
    await call('claim', {}, gateway());
    const rejected = await call(
      'ack',
      { deliveryId: first.deliveryId, outcome: 'rejected', reason: 'not_owner' },
      gateway()
    );
    expect(rejected.status).toBe('rejected');
    await call('ack', { deliveryId: second.deliveryId, outcome: 'retry' }, gateway());
    expect((await call('claim', {}, gateway())).items.map((item) => item.deliveryId)).toEqual([
      second.deliveryId,
    ]);
    expect(cleared).toEqual([]);
  });

  test('the same addendum is queued once; a cancelled one is never handed out', async () => {
    const first = await call('enqueue', addendum());
    const duplicate = await call('enqueue', addendum());
    expect(duplicate).toEqual({ queued: false, deliveryId: first.deliveryId });
    expect(await call('cancel', { tenantId: 'tenant-a', dedupKey: addendum().dedupKey })).toEqual({
      cancelled: true,
    });
    expect((await call('claim', {}, gateway())).items).toEqual([]);
  });

  test('notice preference off and a missing person stop the delivery', async () => {
    preference = 'off';
    expect(await call('enqueue', addendum())).toEqual({ queued: false });
    preference = 'all';
    expect(await call('enqueue', addendum({ externalUserId: undefined }))).toEqual({
      queued: false,
    });
  });

  test('an expired message is not delivered late', async () => {
    broker.getLocalService('chat-deliveries').settings.ttlMs = -1;
    await call('enqueue', addendum());
    expect((await call('claim', {}, gateway())).items).toEqual([]);
  });
});

describe('gateway route allowlist for the delivery writer', () => {
  test('only the claim and the acknowledgement of a delivery id', () => {
    const id = `dlv_${'a'.repeat(32)}`;
    expect(isChatDeliveryRequest('GET', '/api/workbench/deliveries')).toBe(true);
    expect(isChatDeliveryRequest('GET', '/api/workbench/deliveries?x=1')).toBe(true);
    expect(isChatDeliveryRequest('POST', `/api/workbench/deliveries/${id}/ack`)).toBe(true);
    expect(isChatDeliveryRequest('POST', '/api/workbench/deliveries')).toBe(false);
    expect(isChatDeliveryRequest('GET', `/api/workbench/deliveries/${id}/ack`)).toBe(false);
    expect(isChatDeliveryRequest('POST', '/api/workbench/deliveries/../events/x/ack')).toBe(false);
    expect(isChatDeliveryRequest('GET', '/api/workbench/events')).toBe(false);
  });
});

describe('reflection addendum as delivery (workbench case state)', () => {
  const p = { tenantId: 'tenant-a', actorId: 'actor-alice' };
  const envelope = {
    channel: 'open-webui',
    conversationId: 'chat-1',
    openWebuiOrgId: 'org-a',
    openWebuiUserId: 'owui-alice',
  };
  const reflection = { turn: 3, addendum: 'Die Frist beginnt erst mit dem Eingang.' };
  const merged = { turn: 3, pendingAddendum: reflection.addendum, pendingAddendumTurn: 3 };
  const service = (calls) => ({
    broker: {
      call: jest.fn(async (action, params) => {
        calls.push([action, params]);
        return {};
      }),
    },
  });

  test('an addendum about the last answer is queued for the person and conversation', async () => {
    const calls = [];
    await caseState.deliverAddendum(service(calls), p, envelope, merged, reflection);
    expect(calls).toEqual([
      [
        'chat-deliveries.enqueue',
        expect.objectContaining({
          tenantId: 'tenant-a',
          actorId: 'actor-alice',
          externalOrgId: 'org-a',
          externalUserId: 'owui-alice',
          conversationId: 'chat-1',
          text: `Ergänzung zu meiner letzten Antwort: ${reflection.addendum}`,
          dedupKey: caseState.addendumDeliveryKey(p, envelope, 3),
        }),
      ],
    ]);
  });

  test('no delivery after a newer turn, outside Open WebUI, without identity or when off', async () => {
    const calls = [];
    const s = service(calls);
    await caseState.deliverAddendum(s, p, envelope, { ...merged, turn: 4 }, reflection);
    await caseState.deliverAddendum(s, p, { ...envelope, channel: 'api' }, merged, reflection);
    await caseState.deliverAddendum(
      s,
      p,
      { ...envelope, openWebuiUserId: undefined },
      merged,
      reflection
    );
    await caseState.deliverAddendum(s, p, envelope, merged, { ...reflection, addendum: '' });
    const before = process.env.CET_CHAT_DELIVERY;
    process.env.CET_CHAT_DELIVERY = 'off';
    try {
      await caseState.deliverAddendum(s, p, envelope, merged, reflection);
    } finally {
      if (before === undefined) delete process.env.CET_CHAT_DELIVERY;
      else process.env.CET_CHAT_DELIVERY = before;
    }
    expect(calls).toEqual([]);
  });

  test('the next answer that shows the addendum withdraws the delivery', async () => {
    const calls = [];
    const s = service(calls);
    await caseState.withdrawAddendumDelivery(s, p, envelope, merged, {
      ...merged,
      pendingAddendum: '',
    });
    await caseState.withdrawAddendumDelivery(s, p, envelope, { turn: 3 }, { turn: 4 });
    expect(calls).toEqual([
      [
        'chat-deliveries.cancel',
        { tenantId: 'tenant-a', dedupKey: caseState.addendumDeliveryKey(p, envelope, 3) },
      ],
    ]);
  });
  test('a delivered addendum (with its label) is not shown again; a newer one stays', () => {
    const delivered = `Ergänzung zu meiner letzten Antwort: ${reflection.addendum}`;
    expect(caseState.withoutDeliveredAddendum(merged, delivered)).toEqual({
      ...merged,
      pendingAddendum: '',
      pendingAddendumTurn: 0,
    });
    const newer = { turn: 4, pendingAddendum: 'Neuer Nachtrag.', pendingAddendumTurn: 4 };
    expect(caseState.withoutDeliveredAddendum(newer, delivered)).toBeNull();
    expect(caseState.withoutDeliveredAddendum({ turn: 3 }, delivered)).toBeNull();
  });
});
