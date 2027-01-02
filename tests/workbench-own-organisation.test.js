'use strict';

// The tenant's own organisation (own identifiers and names) is set by a tenant administrator and
// read by the disclosure review of a reply (gate G3 T4 follow-up).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ServiceBroker } = require('moleculer');
const Workbench = require('../services/workbench.service');

const meta = (roles, tenantId = 'tenant-a') => ({
  apiToken: { tenantId, id: 'admin-a', scope: 'agentos-session', roles },
});

describe("the tenant's own organisation", () => {
  let broker, dir;
  const call = (action, params, m) =>
    broker.call(`workbench.${action}`, params, { meta: JSON.parse(JSON.stringify(m)) });

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-own-org-'));
    broker = new ServiceBroker({ logger: false, transporter: null });
    broker.createService({
      ...Workbench,
      settings: {
        dbPath: path.join(dir, 'conversations'),
        identityDbPath: path.join(dir, 'identity'),
        deliveryDbPath: path.join(dir, 'delivery'),
        evidenceDbPath: path.join(dir, 'evidence'),
        turnMemoryDbPath: path.join(dir, 'turn-memory'),
        contextDbPath: path.join(dir, 'context'),
        playbookDbPath: path.join(dir, 'playbooks'),
        inboxDbPath: path.join(dir, 'inbox'),
        toolRunDbPath: path.join(dir, 'tool-runs'),
        mailAccountDbPath: path.join(dir, 'mail-accounts'),
      },
    });
    await broker.start();
  });

  afterEach(async () => {
    await broker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a tenant administrator sets it; unset, nothing is configured', async () => {
    const admin = meta(['ROLE_TENANT_ADMIN']);
    expect(await call('admin.ownOrganisation.get', {}, admin)).toMatchObject({
      configured: false,
      identifiers: [],
    });
    await call(
      'admin.ownOrganisation.save',
      { identifiers: ['9900000000003', '9900000000003'], names: ['Eigene Organisation'] },
      admin
    );
    expect(await call('admin.ownOrganisation.get', {}, admin)).toEqual({
      tenantId: 'tenant-a',
      configured: true,
      identifiers: ['9900000000003'],
      names: ['Eigene Organisation'],
    });
  });

  test('a person without an administrator role cannot set it, and it needs an identifier', async () => {
    await expect(
      call('admin.ownOrganisation.save', { identifiers: ['9900000000003'] }, meta(['ROLE_USER']))
    ).rejects.toThrow(/admin role required/u);
    await expect(
      call('admin.ownOrganisation.save', { identifiers: [] }, meta(['ROLE_TENANT_ADMIN']))
    ).rejects.toThrow(/identifiers/u);
  });
});
