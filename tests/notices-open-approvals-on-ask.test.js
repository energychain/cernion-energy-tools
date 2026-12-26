'use strict';

// A person who asks what waits for them hears the new notices and, after them, the HITL items
// still open for them, also when a notice about those items was delivered in an earlier turn.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ServiceBroker } = require('moleculer');
const Notices = require('../services/shared-service-notices.service');
const { answerSystemActivity, renderSystemActivity } = require('../src/workbench-system-activity');
const hook = require('../src/function-coverage-turn');

const ROLE = 'ROLE_MANAGEMENT_READ';
let broker, directory, previous;
const personMeta = (tenantId = 'synthetic', roles = ['ROLE_USER', ROLE]) => ({
  apiToken: { id: 'person-a', tenantId, roles, scope: 'read-only', sensitivityFlags: [] },
});
const lead = (tenantId) => ({
  meta: {
    tenantId,
    authUser: { tenantId, id: 'synthetic-lead', roles: ['ROLE_SYNTH_TEAM'] },
  },
});

async function redirected(tenantId, reason, dueAt, toRole = ROLE) {
  const created = await broker.call(
    'hitl.create',
    {
      kind: 'decision-escalation',
      governance: true,
      responsibleRole: 'ROLE_SYNTH_TEAM',
      originService: 'synthetic',
      originAction: 'test',
      dueAt,
      payload: {},
    },
    lead(tenantId)
  );
  await broker.call('hitl.redirect', { id: created.item.id, reason, toRole }, lead(tenantId));
  await broker.getLocalService('notices').settle();
  return created.item.id;
}

function askingCtx(requestId, meta = personMeta()) {
  return {
    broker,
    meta,
    params: { intentMode: 'system_activity_query', requestId },
    action: { name: 'workbench.query' },
    call: (name, input, options) =>
      broker.call(name, input, { ...options, meta: { ...meta, ...options?.meta } }),
  };
}

// The same path a person takes: read, then the shared hook delivers the new notices.
async function ask(requestId, meta) {
  const ctx = askingCtx(requestId, meta);
  hook.before(ctx);
  const answer = await answerSystemActivity(ctx, 'Was gibt es Neues?');
  return renderSystemActivity(await hook.after(ctx, answer));
}

beforeEach(async () => {
  previous = { ...process.env };
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-open-approvals-'));
  process.env.HITL_EXPIRY_CHECK_INTERVAL_MS = '1000000';
  broker = new ServiceBroker({ logger: false, transporter: null });
  broker.createService({
    ...Notices,
    settings: { ...Notices.settings, dbPath: path.join(directory, 'notices') },
  });
  const Hitl = require('../services/hitl.service');
  broker.createService({
    ...Hitl,
    settings: { ...Hitl.settings, dbPath: path.join(directory, 'hitl') },
  });
  await broker.start();
});
afterEach(async () => {
  await broker.stop();
  fs.rmSync(directory, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
  Object.assign(process.env, previous);
});

test('delivered handover notices: the items still open are listed with deadline', async () => {
  await redirected('synthetic', 'Freigabe der Abschlagsanpassung', '2026-12-29T10:00:00.000Z');
  await redirected('synthetic', 'Freigabe des Netzentgeltbescheids', '2026-12-29T11:00:00.000Z');
  await redirected('synthetic', 'Freigabe der Lieferantenrechnung', '2026-12-28T09:00:00.000Z');

  const first = await ask('turn-1');
  expect(first).toContain('Hinweise für dich:');
  expect(first.match(/an deine Rolle weitergeleitet/g)).toHaveLength(3);
  // Named by the new notices already: not repeated in the same answer.
  expect(first).not.toContain('Noch offen für dich');

  for (const turnRef of ['turn-2', 'turn-3']) {
    const later = await ask(turnRef);
    expect(later).not.toContain('Hinweise für dich:');
    expect(later).not.toContain('wartet nichts');
    expect(later.startsWith('Derzeit gibt es keine neuen Hinweise für dich.')).toBe(true);
    expect(later).toContain('Noch offen für dich:');
    expect(later).toContain('- Freigabe (Freigabe der Lieferantenrechnung), Frist 28.12.2026');
    expect(later).toContain('- Freigabe (Freigabe der Abschlagsanpassung), Frist 29.12.2026');
    expect(later).toContain('- Freigabe (Freigabe des Netzentgeltbescheids), Frist 29.12.2026');
    expect(later).toContain('Du kannst sie bei deinen offenen Freigaben entscheiden.');
    expect(later.indexOf('Lieferantenrechnung')).toBeLessThan(later.indexOf('Abschlagsanpassung'));
    expect(later).not.toContain('ROLE_');
  }
});

test('more than five open items: five are shown, the rest counted', async () => {
  for (let n = 1; n <= 7; n++)
    await redirected('synthetic', `Freigabe Vorgang ${n}`, `2026-12-${10 + n}T10:00:00.000Z`);
  await ask('deliver');
  const later = await ask('later');
  expect(later.match(/^- Freigabe/gm)).toHaveLength(5);
  expect(later).toContain('Und 2 weitere.');
  expect(later).toContain('Freigabe Vorgang 1');
  expect(later).not.toContain('Freigabe Vorgang 7');
});

test('nothing open and no new notices: the explicit sentence', async () => {
  expect(await ask('empty')).toBe(
    'Derzeit wartet nichts auf dich: keine neuen Hinweise und keine offenen Freigaben.'
  );
});

test('decided items are no longer open', async () => {
  const id = await redirected('synthetic', 'Freigabe der Abschlagsanpassung', undefined);
  await ask('deliver');
  await broker.call(
    'hitl.approve',
    { id, comment: 'Synthetische Freigabe erteilt' },
    {
      meta: {
        tenantId: 'synthetic',
        authUser: { tenantId: 'synthetic', id: 'person-a', roles: [ROLE] },
      },
    }
  );
  expect(await ask('after-decision')).toContain('Derzeit wartet nichts auf dich');
});

test('items of another tenant or another role are not listed', async () => {
  await redirected('synthetic-other', 'Freigabe im fremden Mandanten', '2026-12-29T10:00:00.000Z');
  await redirected(
    'synthetic',
    'Freigabe für eine andere Rolle',
    '2026-12-29T10:00:00.000Z',
    'ROLE_SYNTH_OTHER'
  );
  const own = await redirected('synthetic', 'Eigene Freigabe', '2026-12-30T10:00:00.000Z');
  await ask('deliver');
  const later = await ask('later');
  expect(later).toContain('Eigene Freigabe');
  expect(later).not.toContain('fremden Mandanten');
  expect(later).not.toContain('andere Rolle');
  expect(later.match(/^- Freigabe/gm)).toHaveLength(1);
  expect(own).toBeTruthy();
});

test('HITL unreadable: says so and never claims that nothing waits', async () => {
  const hitl = broker.getLocalService('hitl');
  jest.spyOn(hitl, 'getTenantItems').mockRejectedValue(new Error('synthetic outage'));
  const text = await ask('outage');
  expect(text).toContain('Derzeit gibt es keine neuen Hinweise für dich.');
  expect(text).toContain('Deine offenen Freigaben konnten gerade nicht gelesen werden');
  expect(text).not.toContain('wartet nichts');
});

test('the HITL read carries the asking person tenant, whatever the caller meta says', async () => {
  await redirected('synthetic', 'Eigene Freigabe', '2026-12-30T10:00:00.000Z');
  await ask('deliver');
  const meta = { ...personMeta(), tenantId: 'synthetic-other' };
  const ctx = askingCtx('foreign-meta', meta);
  const answer = await answerSystemActivity(ctx, 'Was gibt es Neues?');
  expect(answer.openApprovals.items).toHaveLength(1);
});

test('rendering without a HITL reading never claims that nothing waits', () => {
  const text = renderSystemActivity({ state: 'notices', noticeQueue: { block: '' } });
  expect(text).toContain('konnten gerade nicht gelesen werden');
  expect(text).not.toContain('wartet nichts');
  expect(
    renderSystemActivity({
      state: 'notices_unavailable',
      openApprovals: { available: true, items: [{ text: '- Freigabe, Frist 29.12.2026' }] },
    })
  ).toContain('Noch offen für dich:\n- Freigabe, Frist 29.12.2026');
});

// Items of one kind share the same routing reason; each line names its case and what is to be
// decided, so the person can tell them apart.
test('open items name their case and what is to be decided, not the shared reason', async () => {
  const refs = { 'case-a': 'F-11', 'case-b': 'F-12' };
  broker.createService({
    name: 'workbench',
    created() {
      this.store = {
        caseDisplayRef: async ({ caseId }) => {
          if (caseId === 'case-c') throw new Error('synthetic lookup failure');
          return refs[caseId];
        },
      };
    },
  });
  await broker.waitForServices(['workbench']);
  const shared = 'Entscheidung liegt laut Organisationsmodell bei der genannten Funktion';
  const open = (caseId, scope, dueAt) =>
    broker.call(
      'hitl.create',
      {
        kind: 'decision-escalation',
        governance: true,
        responsibleRole: ROLE,
        originService: 'synthetic',
        originAction: 'test',
        dueAt,
        payload: { caseId, scope, reason: shared },
      },
      lead('synthetic')
    );
  await open('case-a', 'Gutschrift an den Lieferanten freigeben', '2026-12-28T10:00:00.000Z');
  await open('case-b', 'Abschlag für März anpassen', '2026-12-29T10:00:00.000Z');
  await open('case-c', 'Rückfrage beim Messstellenbetreiber stellen', '2026-12-30T10:00:00.000Z');
  await broker.getLocalService('notices').settle();
  const answer = await answerSystemActivity(askingCtx('named'), 'Was gibt es Neues?');
  expect(answer.openApprovals.items.map((item) => item.text)).toEqual([
    '- Fall F-11: Freigabe (Gutschrift an den Lieferanten freigeben), Frist 28.12.2026',
    '- Fall F-12: Freigabe (Abschlag für März anpassen), Frist 29.12.2026',
    // A failed case lookup leaves the line without a reference; the subject still names it.
    '- Freigabe (Rückfrage beim Messstellenbetreiber stellen), Frist 30.12.2026',
  ]);
});
