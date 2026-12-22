'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ServiceBroker } = require('moleculer');
const Api = require('../../services/api.service');
const Connect = require('../../services/connect.service');
const Lotse = require('../../services/lotse.service');

// The documented REST paths must reach the actions (and their own access checks), not a 404.
describe('Connect and Lotse REST paths', () => {
  let broker;
  let dir;
  let base;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-rest-paths-'));
    broker = new ServiceBroker({ logger: false, transporter: null });
    broker.createService({ ...Api, settings: { ...Api.settings, port: 0 } });
    broker.createService({
      ...Connect,
      settings: { ...Connect.settings, dbPath: path.join(dir, 'c') },
    });
    broker.createService({
      ...Lotse,
      settings: { ...Lotse.settings, dbPath: path.join(dir, 'l') },
    });
    await broker.start();
    const api = broker.getLocalService('api');
    for (const route of api.routes.filter((entry) => entry.opts.autoAliases))
      api.regenerateAutoAliases(route);
    base = `http://127.0.0.1:${api.server.address().port}`;
  });

  afterAll(async () => {
    await broker?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['GET', '/api/connect/connections?tenantId=t1'],
    ['GET', '/api/connect/usage?tenantId=t1&period=2026-12'],
    ['GET', '/api/lotse/profile'],
    ['PUT', '/api/lotse/profile'],
    ['GET', '/api/lotse/me'],
    ['DELETE', '/api/lotse/me/expertise'],
  ])('%s %s reaches its action', async (method, route) => {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(method === 'PUT' ? { body: '{}' } : {}),
    });
    const body = await response.json();
    expect(body.type).not.toBe('SERVICE_NOT_FOUND');
    expect(response.status).not.toBe(404);
  });
});
