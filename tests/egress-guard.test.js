'use strict';

// RFP SEC-004: outbound requests are matched against the declared data flow register; an
// undeclared destination is reported, refused in enforce mode before data leaves, and a register
// change applies to enforcement only after approval. Synthetic destinations only, no network.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { ServiceBroker } = require('moleculer');
const guard = require('../src/egress-guard');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egress-'));
const registerFile = path.join(dir, 'register.json');
const writeRegister = (entries) =>
  fs.writeFileSync(registerFile, JSON.stringify({ version: 'syn-1', entries }));
const DECLARED = {
  host: 'cet-sandbox-eu.example',
  processor: 'CET-Testbetrieb',
  purpose: 'Sandbox-Verarbeitung',
  storageLocation: 'EU',
};
const MOCK_MODEL = {
  host: 'mock-model-eu.example',
  processor: 'Mock-Modellanbieter',
  purpose: 'Sprachmodellaufruf',
  storageLocation: 'EU',
};

const saved = { ...process.env };
afterAll(() => {
  process.env = saved;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('egress guard', () => {
  const undeclared = [];
  beforeAll(() => {
    writeRegister([DECLARED, MOCK_MODEL, { host: 'incomplete.example', processor: 'X' }]);
    process.env.CET_DATA_FLOW_REGISTER = registerFile;
    const register = guard.loadRegister();
    guard.install({ register, onUndeclared: (event) => undeclared.push(event) });
    guard.setApproved(register);
  });
  beforeEach(() => guard.resetObserved());

  test('an incomplete declaration is not a declaration and is reported', () => {
    const register = guard.loadRegister();
    expect(register.entries.map((entry) => entry.host)).toEqual([
      'cet-sandbox-eu.example',
      'mock-model-eu.example',
    ]);
    expect(register.problems).toEqual([
      'incomplete.example: purpose fehlt',
      'incomplete.example: storageLocation fehlt',
    ]);
  });

  test('the target host is read from every request form', () => {
    expect(guard.hostOf(['https://Mock-Model-EU.example:8443/v1'])).toBe('mock-model-eu.example');
    expect(guard.hostOf([new URL('http://cet-sandbox-eu.example/x')])).toBe(
      'cet-sandbox-eu.example'
    );
    expect(guard.hostOf([{ hostname: 'a.example', port: 443 }])).toBe('a.example');
    expect(guard.hostOf([{ host: 'b.example:8080' }])).toBe('b.example');
    expect(guard.hostOf([{ host: '[::1]:80' }])).toBe('::1');
  });

  test('observe mode records every flow with its declaration and blocks nothing', () => {
    process.env.CET_EGRESS_MODE = 'observe';
    guard.check('mock-model-eu.example');
    guard.check('mock-model-eu.example');
    guard.check('unknown-processor.example');
    guard.check('localhost');
    const snap = guard.snapshot();
    expect(snap.observed).toEqual([
      expect.objectContaining({
        host: 'mock-model-eu.example',
        count: 2,
        declared: true,
        processor: 'Mock-Modellanbieter',
        purpose: 'Sprachmodellaufruf',
        storageLocation: 'EU',
      }),
      expect.objectContaining({ host: 'unknown-processor.example', declared: false, blocked: 0 }),
    ]);
    expect(snap.undeclared).toEqual(['unknown-processor.example']);
    expect(undeclared.at(-1)).toEqual({
      host: 'unknown-processor.example',
      mode: 'observe',
      declared: false,
    });
  });

  test('enforce mode refuses an undeclared destination before the request is made', async () => {
    process.env.CET_EGRESS_MODE = 'enforce';
    expect(() => https.request('https://undeclared-processor.example/upload')).toThrow(
      expect.objectContaining({ code: 'EGRESS_UNDECLARED' })
    );
    expect(() => https.get({ hostname: 'undeclared-processor.example', path: '/' })).toThrow(
      guard.EgressError
    );
    await expect(globalThis.fetch('https://undeclared-processor.example/x')).rejects.toThrow(
      guard.EgressError
    );
    expect(guard.snapshot().observed[0]).toMatchObject({
      host: 'undeclared-processor.example',
      blocked: 3,
    });
    expect(() => guard.check('mock-model-eu.example')).not.toThrow();
    process.env.CET_EGRESS_MODE = 'observe';
  });

  test('a newly declared processor counts for enforcement only after approval', () => {
    process.env.CET_EGRESS_MODE = 'enforce';
    const approved = guard.loadRegister();
    writeRegister([DECLARED, MOCK_MODEL, { ...MOCK_MODEL, host: 'new-processor.example' }]);
    const changed = guard.loadRegister();
    guard.install({ register: changed });
    guard.setApproved(approved);
    expect(guard.snapshot().approved).toBe(false);
    expect(() => guard.check('new-processor.example')).toThrow(guard.EgressError);
    guard.setApproved(changed);
    expect(() => guard.check('new-processor.example')).not.toThrow();
    process.env.CET_EGRESS_MODE = 'observe';
  });
});

describe('data-flows service', () => {
  let broker;
  const meta = (roles) => ({
    apiToken: { id: 'admin-1', tenantId: 't1', roles, sensitivityFlags: [] },
  });

  beforeAll(async () => {
    writeRegister([DECLARED, MOCK_MODEL]);
    process.env.CET_DATA_FLOW_REGISTER = registerFile;
    process.env.DATA_FLOWS_DB_PATH = path.join(dir, 'db');
    process.env.SECURITY_EVENTS_PATH = path.join(dir, 'events');
    process.env.CET_EGRESS_MODE = 'observe';
    broker = new ServiceBroker({ logger: false });
    broker.createService(require('../services/data-flows.service'));
    await broker.start();
  });
  afterAll(() => broker.stop());

  test('the export names declarations and observations; approval needs a platform admin', async () => {
    guard.resetObserved();
    guard.check('mock-model-eu.example');
    await expect(
      broker.call('data-flows.status', {}, { meta: meta(['ROLE_ENERGY_ANALYST']) })
    ).rejects.toMatchObject({ code: 403 });
    const status = await broker.call(
      'data-flows.status',
      {},
      { meta: meta(['ROLE_TENANT_ADMIN']) }
    );
    expect(status).toMatchObject({ mode: 'observe', approved: false, approvals: [] });
    expect(status.register.entries.map((entry) => entry.processor)).toEqual([
      'CET-Testbetrieb',
      'Mock-Modellanbieter',
    ]);
    expect(status.observed[0]).toMatchObject({ host: 'mock-model-eu.example', declared: true });

    const params = { fingerprint: status.register.fingerprint, reason: 'SYN Freigabe Register' };
    await expect(
      broker.call('data-flows.approve', params, { meta: meta(['ROLE_TENANT_ADMIN']) })
    ).rejects.toMatchObject({ code: 403 });
    await expect(
      broker.call(
        'data-flows.approve',
        { ...params, fingerprint: 'other' },
        { meta: meta(['ROLE_ADMIN']) }
      )
    ).rejects.toMatchObject({ type: 'DATA_FLOW_APPROVAL_INVALID' });
    const approved = await broker.call('data-flows.approve', params, {
      meta: meta(['ROLE_ADMIN']),
    });
    expect(approved.approved).toBe(true);
    const after = await broker.call('data-flows.status', {}, { meta: meta(['ROLE_ADMIN']) });
    expect(after.approvals).toEqual([
      expect.objectContaining({ fingerprint: status.register.fingerprint, approvedBy: 'admin-1' }),
    ]);
  });
});

// Every endpoint the code calls by default (a URL literal as fallback or constant) is declared in
// the default register, so enforce mode does not cut off a function silently. URLs that are no
// outbound request of the process are listed with their reason.
describe('default register covers the default endpoints of the code', () => {
  const NOT_REQUESTED = {
    'api.cernion.de': 'own instance (OpenAPI server field, MaStR monitor of the same deployment)',
    'cernion.de': 'CORS origin',
    'cernion.example': 'example values',
    'cdn.jsdelivr.net': 'script tag in a generated report, loaded by the browser',
    'github.com': 'ontology IRI',
    'www.bundesnetzagentur.de': 'link in a generated report',
  };
  const sources = (root) =>
    fs
      .readdirSync(root, { recursive: true })
      .filter((file) => String(file).endsWith('.js'))
      .map((file) => fs.readFileSync(path.join(root, String(file)), 'utf8'));

  test('no default endpoint is missing from the register', () => {
    const repo = path.join(__dirname, '..');
    const literal = /(?:\|\||=)\s*[`'"]https:\/\/([a-z0-9.-]+)/g;
    const hosts = new Set(
      [...sources(path.join(repo, 'src')), ...sources(path.join(repo, 'services'))].flatMap(
        (text) => [...text.matchAll(literal)].map((match) => match[1])
      )
    );
    const register = JSON.parse(
      fs.readFileSync(path.join(repo, 'src', 'data-flow-register.default.json'), 'utf8')
    );
    const declared = (host) =>
      register.entries.some((entry) =>
        entry.host.startsWith('*.') ? host.endsWith(entry.host.slice(1)) : entry.host === host
      );
    const missing = [...hosts].filter((host) => !declared(host) && !NOT_REQUESTED[host]);
    expect(missing).toEqual([]);
    expect(register.entries.every((entry) => !guard.entryProblems(entry).length)).toBe(true);
  });
});
