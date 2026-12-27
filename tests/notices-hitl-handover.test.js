'use strict';

// Mitdenken 2.2c: a HITL item that comes to a role (escalated after its due date or redirected)
// is announced at the next turn of a person holding that role, only while it lies there.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ServiceBroker } = require('moleculer');
const Notices = require('../services/shared-service-notices.service');

let broker, directory, items;
const meta = (id, roles) => ({
  apiToken: { id, tenantId: 'synthetic', roles, scope: 'agentos-session', sensitivityFlags: [] },
});
const turn = (id, roles, turnRef) =>
  broker.call(
    'notices.completeTurn',
    { tenantId: 'synthetic', actorId: id, turnRef },
    { meta: meta(id, roles) }
  );
const settle = () => broker.getLocalService('notices').settle();

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-handover-notices-'));
  items = new Map();
  broker = new ServiceBroker({ logger: false, transporter: null });
  broker.createService({
    ...Notices,
    settings: { ...Notices.settings, dbPath: path.join(directory, 'notices') },
  });
  broker.createService({
    name: 'hitl',
    methods: {
      async getItemById(id, tenantId) {
        const item = items.get(id);
        if (!item || item.tenantId !== tenantId)
          throw Object.assign(new Error('nf'), { code: 404 });
        return item;
      },
    },
  });
  await broker.start();
});
afterEach(async () => {
  await broker.stop();
  fs.rmSync(directory, { recursive: true, force: true });
});

test('escalated item is announced once to the escalation role, not to others', async () => {
  items.set('item-1', {
    id: 'item-1',
    tenantId: 'synthetic',
    status: 'pending',
    responsibleRole: 'ROLE_SYNTH_TEAM',
    requiredResolverRoles: ['ROLE_SYNTH_TEAM', 'ROLE_SYNTH_LEAD'],
    dueAt: '2027-01-05T10:00:00.000Z',
    payload: { reason: 'Sperrfrist der Messstelle prüfen' },
  });
  broker.emit('hitl.item.escalated', {
    eventId: 'ev-1',
    itemId: 'item-1',
    tenantId: 'synthetic',
    escalationLevel: 1,
    escalationRole: 'ROLE_SYNTH_LEAD',
    toRole: 'ROLE_SYNTH_LEAD',
    timestamp: new Date().toISOString(),
  });
  await settle();

  const other = await turn('person-team', ['ROLE_SYNTH_TEAM'], 't1');
  expect(other.block).toBe('');

  const lead = await turn('person-lead', ['ROLE_SYNTH_LEAD'], 't2');
  expect(lead.block).toContain('nach Fristablauf an deine Rolle eskaliert');
  expect(lead.block).toContain('Sperrfrist der Messstelle prüfen');
  expect(lead.block).toContain('Frist 5.1.2027');
  expect(lead.block).not.toContain('ROLE_');

  expect((await turn('person-lead', ['ROLE_SYNTH_LEAD'], 't3')).block).toBe('');
});

test('an escalated item names what is to be decided, not the routing reason all items share', async () => {
  items.set('item-9', {
    id: 'item-9',
    tenantId: 'synthetic',
    status: 'pending',
    responsibleRole: 'ROLE_SYNTH_TEAM',
    requiredResolverRoles: ['ROLE_SYNTH_TEAM', 'ROLE_SYNTH_LEAD'],
    dueAt: '2027-01-05T10:00:00.000Z',
    payload: {
      title: 'Synthetische Gutschrift über der Befugnisgrenze freigeben',
      reason: 'Entscheidung liegt laut Organisationsmodell bei der genannten Funktion',
    },
  });
  broker.emit('hitl.item.escalated', {
    eventId: 'ev-9',
    itemId: 'item-9',
    tenantId: 'synthetic',
    escalationLevel: 1,
    escalationRole: 'ROLE_SYNTH_LEAD',
    toRole: 'ROLE_SYNTH_LEAD',
    timestamp: new Date().toISOString(),
  });
  await settle();

  const lead = await turn('person-lead', ['ROLE_SYNTH_LEAD'], 't9');
  expect(lead.block).toContain(
    'eskaliert (Synthetische Gutschrift über der Befugnisgrenze freigeben)'
  );
  expect(lead.block).not.toContain('laut Organisationsmodell');
});

test('redirected item is announced to the new role and dropped once decided', async () => {
  items.set('item-2', {
    id: 'item-2',
    tenantId: 'synthetic',
    status: 'pending',
    responsibleRole: 'ROLE_SYNTH_CONTRACTS',
    requiredResolverRoles: ['ROLE_SYNTH_CONTRACTS'],
    payload: {},
  });
  const redirect = (eventId) =>
    broker.emit('hitl.item.decision', {
      eventId,
      itemId: 'item-2',
      tenantId: 'synthetic',
      action: 'redirected',
      reason: 'Vertragsfrage zum Rahmenvertrag',
      at: new Date().toISOString(),
      toRole: 'ROLE_SYNTH_CONTRACTS',
    });
  redirect('ev-2');
  broker.emit('hitl.item.decision', {
    eventId: 'ev-3',
    itemId: 'item-2',
    tenantId: 'synthetic',
    action: 'deferred',
    toRole: 'ROLE_SYNTH_OTHER',
  });
  await settle();
  const first = await turn('person-contracts', ['ROLE_SYNTH_CONTRACTS'], 'r1');
  expect(first.block).toContain('an deine Rolle weitergeleitet (Vertragsfrage zum Rahmenvertrag)');
  expect((await turn('person-other', ['ROLE_SYNTH_OTHER'], 'r2')).block).toBe('');

  // A second redirect while another holder has not written yet: decided in between, not shown.
  redirect('ev-4');
  await settle();
  items.get('item-2').status = 'approved';
  expect((await turn('person-contracts-2', ['ROLE_SYNTH_CONTRACTS'], 'r3')).block).toBe('');
});

test('end to end: the real HITL service escalates an overdue item and the role is told', async () => {
  await broker.stop();
  const previous = { ...process.env };
  process.env.HITL_DB_PATH = path.join(directory, 'hitl');
  process.env.HITL_EXPIRY_CHECK_INTERVAL_MS = '1000000';
  try {
    broker = new ServiceBroker({ logger: false, transporter: null });
    broker.createService({
      ...Notices,
      settings: { ...Notices.settings, dbPath: path.join(directory, 'notices-e2e') },
    });
    broker.createService(require('../services/hitl.service'));
    await broker.start();
    const created = await broker.call(
      'hitl.create',
      {
        kind: 'decision-escalation',
        governance: true,
        responsibleRole: 'ROLE_SYNTH_TEAM',
        escalationRole: 'ROLE_SYNTH_LEAD',
        originService: 'synthetic',
        originAction: 'test',
        dueAt: new Date(Date.now() - 60_000).toISOString(),
        payload: {},
      },
      { meta: { tenantId: 'synthetic' } }
    );
    expect(created.item.id).toBeTruthy();
    await broker.getLocalService('hitl').expireDueItems();
    await settle();
    expect((await turn('person-team', ['ROLE_SYNTH_TEAM'], 'e1')).block).toBe('');
    expect((await turn('person-lead', ['ROLE_SYNTH_LEAD'], 'e2')).block).toContain(
      'nach Fristablauf an deine Rolle eskaliert'
    );
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  }
});
