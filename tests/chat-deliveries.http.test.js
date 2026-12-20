'use strict';
// Mitdenken E1 through the real /api authentication: an Open WebUI gateway token claims and
// acknowledges deliveries of its own organisation only; other routes stay closed to it and
// other tokens cannot claim. Synthetic tenants and organisations only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ServiceBroker } = require('moleculer');
const TokenManager = require('../services/token-manager.service');
const Api = require('../services/api.service');
const Deliveries = require('../services/chat-deliveries.service');
const { provisionToken } = require('../scripts/provision-token');

describe('chat deliveries over authenticated HTTP', () => {
  let broker, dir, base, env, orgA, orgB, user;
  async function request(method, route, token, body) {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  }

  beforeAll(async () => {
    env = { ...process.env };
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-deliveries-http-'));
    Object.assign(process.env, {
      CERNION_SUPPORT_TOKEN: 'test-local-bootstrap',
      CERNION_SUPPORT_TOKEN_INPUT: 'test-local-bootstrap',
      CERNION_TENANT_REGISTRY_FILE: path.join(dir, 'tenants.json'),
      CERNION_USER_REGISTRY_FILE: path.join(dir, 'users.json'),
      TOKEN_ROLE_AUDIT_FILE: path.join(dir, 'role-audit.jsonl'),
      RATE_QUOTA_DIR: path.join(dir, 'quotas'),
    });
    broker = new ServiceBroker({ logger: false, transporter: null });
    broker.createService({
      ...TokenManager,
      settings: {
        ...TokenManager.settings,
        storageFile: path.join(dir, 'tokens.json'),
        signalQueueFile: path.join(dir, 'signals.json'),
      },
    });
    broker.createService({ ...Api, settings: { ...Api.settings, port: 0 } });
    broker.createService({
      ...Deliveries,
      settings: { ...Deliveries.settings, dbPath: path.join(dir, 'deliveries') },
    });
    broker.createService({
      name: 'notices',
      actions: { preferenceOf: () => ({ preference: 'all' }) },
    });
    broker.createService({
      name: 'workbench',
      actions: { addendumDelivered: () => ({ cleared: true }) },
    });
    await broker.start();
    const api = broker.getLocalService('api');
    for (const route of api.routes.filter((entry) => entry.opts.autoAliases))
      api.regenerateAutoAliases(route);
    base = `http://127.0.0.1:${api.server.address().port}`;
    const gatewayToken = async (org) =>
      (
        await provisionToken(
          {
            tenant: 'public',
            user: `svc:${org}`,
            name: org,
            gateway: true,
            client: 'open-webui',
            org,
          },
          broker
        )
      ).data.token;
    orgA = await gatewayToken('org-a');
    orgB = await gatewayToken('org-b');
    user = (
      await provisionToken(
        { tenant: 'public', user: 'person', name: 'Person', roles: 'ROLE_USER,ROLE_TENANT_ADMIN' },
        broker
      )
    ).data.token;
  });
  afterAll(async () => {
    await broker?.stop();
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the organisation claims and acknowledges its own delivery only', async () => {
    const { deliveryId } = await broker.call('chat-deliveries.enqueue', {
      tenantId: 'public',
      actorId: 'actor-alice',
      externalOrgId: 'org-a',
      externalUserId: 'owui-alice',
      conversationId: 'chat-1',
      kind: 'reflection_addendum',
      text: 'Ergänzung zu meiner letzten Antwort: synthetischer Nachtrag.',
      dedupKey: 'addendum:public:actor-alice:open-webui:chat-1:1',
    });
    expect((await request('GET', '/api/workbench/deliveries', orgB)).body.items).toEqual([]);
    const claim = await request('GET', '/api/workbench/deliveries', orgA);
    expect(claim.status).toBe(200);
    expect(claim.body.items.map((item) => item.deliveryId)).toEqual([deliveryId]);
    const foreign = await request('POST', `/api/workbench/deliveries/${deliveryId}/ack`, orgB, {
      outcome: 'delivered',
    });
    expect(foreign.status).toBe(404);
    const ack = await request('POST', `/api/workbench/deliveries/${deliveryId}/ack`, orgA, {
      outcome: 'delivered',
      messageId: 'm-1',
    });
    expect(ack).toMatchObject({ status: 200, body: { status: 'delivered' } });
  });

  test('a personal token cannot claim and the gateway token reaches no other route', async () => {
    expect((await request('GET', '/api/workbench/deliveries', user)).status).toBe(403);
    expect((await request('GET', '/api/workbench/events?clientId=x', orgA)).status).toBe(403);
  });
});
