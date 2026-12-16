'use strict';

// RFP SEC-010: refused requests are recorded with a hash chain, without the client address in
// plain text, capped per minute, and pruned after the retention period.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

describe('security event log', () => {
  let dir;
  let events;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-events-'));
    process.env.SECURITY_EVENTS_PATH = dir;
    delete process.env.SECURITY_EVENTS_PER_MINUTE;
    events = require('../src/security-events');
    events.resetForTests();
  });
  afterEach(() => {
    delete process.env.SECURITY_EVENTS_PATH;
    delete process.env.SECURITY_EVENTS_PER_MINUTE;
  });

  // RFP FR-EVI-005, SEC-006, AI-006: governance events join the same chain, without content.
  test('governance events are recorded in the chain; unknown kinds are not', () => {
    const emitted = [];
    const broker = { emit: (name, event) => emitted.push([name, event.kind]) };
    events.recordSecurityEvent({ status: 403, code: 'X', method: 'GET', url: '/a', broker });
    const gate = events.recordGovernanceEvent({
      kind: 'gate_blocked',
      tenantId: 't1',
      actorId: 'a1',
      caseId: 'c1',
      reason: 'outside_effect_at_review',
      broker,
    });
    expect(gate).toMatchObject({ kind: 'gate_blocked', tenantId: 't1', caseId: 'c1' });
    expect(events.recordGovernanceEvent({ kind: 'anything', broker })).toBeNull();
    expect(emitted).toEqual([
      ['security.event', 'authorisation_refused'],
      ['governance.event', 'gate_blocked'],
    ]);
    expect(events.verifyDay(gate.at.slice(0, 10))).toMatchObject({ valid: true, events: 2 });
  });

  test('401 and 403 are recorded and chained; other statuses are not', () => {
    const emitted = [];
    const warned = [];
    const broker = {
      emit: (name, data) => emitted.push(name, data),
      logger: { warn: (message, data) => warned.push(message, data) },
    };
    expect(events.recordSecurityEvent({ status: 404, url: '/x' })).toBeNull();
    const first = events.recordSecurityEvent({
      status: 401,
      code: 'AUTH_REQUIRED',
      method: 'GET',
      url: '/api/x?token=secret',
      remoteAddress: '10.1.2.3',
      broker,
    });
    const second = events.recordSecurityEvent({
      status: 403,
      code: 'ROLE_REQUIRED',
      meta: { tenantId: 't1', authUser: { userId: 'u1' } },
    });
    expect(first).toMatchObject({ kind: 'authentication_refused', route: '/api/x' });
    expect(first.client).toMatch(/^[0-9a-f]{16}$/u);
    expect(JSON.stringify(first)).not.toContain('10.1.2.3');
    expect(second).toMatchObject({
      kind: 'authorisation_refused',
      tenantId: 't1',
      actorId: 'u1',
      previous: first.hash,
    });
    expect(emitted[0]).toBe('security.event');
    // The operations log names the event without query, client address or actor.
    expect(warned[0]).toBe('Security event recorded');
    expect(warned[1]).toMatchObject({ code: 'AUTH_REQUIRED', route: '/api/x', hash: first.hash });
    expect(JSON.stringify(warned)).not.toMatch(/secret|10\.1\.2\.3/u);
    const day = first.at.slice(0, 10);
    expect(events.verifyDay(day)).toEqual({ valid: true, events: 2 });
    // Altering a line breaks the chain.
    const file = path.join(dir, `${day}.jsonl`);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('ROLE_REQUIRED', 'OTHER'));
    expect(events.verifyDay(day).valid).toBe(false);
  });

  test('a flood is capped per minute and the next event counts the left-out ones', () => {
    process.env.SECURITY_EVENTS_PER_MINUTE = '2';
    events.recordSecurityEvent({ status: 401 });
    events.recordSecurityEvent({ status: 401 });
    expect(events.recordSecurityEvent({ status: 401 })).toBeNull();
    events.resetForTests();
    expect(events.recordSecurityEvent({ status: 401 }).suppressedBefore).toBe(0);
  });

  test('files older than the retention period are pruned', () => {
    fs.writeFileSync(path.join(dir, '2000-01-01.jsonl'), '{}\n');
    events.recordSecurityEvent({ status: 401 });
    expect(fs.existsSync(path.join(dir, '2000-01-01.jsonl'))).toBe(false);
  });
  // RFP IR-001: the request id the client received is kept, so an audit finds the refusal.
  test('a refusal keeps the request id; the client stays a pseudonym', () => {
    const event = events.recordSecurityEvent({
      status: 401,
      code: 'INVALID_API_TOKEN',
      method: 'GET',
      url: '/api/x?y=1',
      remoteAddress: '198.51.100.7',
      requestId: 'req-synthetic-1',
    });
    expect(event).toMatchObject({ requestId: 'req-synthetic-1', route: '/api/x', status: 401 });
    expect(event.client).toBe(events.clientRef('198.51.100.7'));
    expect(JSON.stringify(event)).not.toContain('198.51.100.7');
  });
});

describe('tenant header naming another tenant (SEC-002)', () => {
  test('has no effect on the tenant and is recorded as a security event', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-events-tenant-'));
    process.env.SECURITY_EVENTS_PATH = dir;
    const events = require('../src/security-events');
    events.resetForTests();
    const ApiService = require('../services/api.service');
    const v1Route = ApiService.settings.routes.find((r) => r.path === '/v1');
    const chunks = [];
    const brokerCall = jest.fn(async (action, _params, opts) => {
      if (action === 'token-manager.verify')
        return {
          valid: true,
          tokenId: 'token-a',
          scope: 'full-access',
          scopes: ['full-access'],
          tenantId: 'tenant-a',
          userId: 'user-a',
        };
      if (action === 'openai-compatible.chatCompletions') {
        expect(opts.meta.tenantId).toBe('tenant-a');
        return {
          id: 'chatcmpl_test',
          object: 'chat.completion',
          created: 1,
          model: 'cernion-agent-mvp',
          choices: [{ index: 0, message: { role: 'assistant', content: 'OK' } }],
        };
      }
      throw new Error(`Unexpected action ${action}`);
    });
    const res = {
      statusCode: null,
      headers: {},
      setHeader(name, value) {
        this.headers[name] = value;
      },
      writeHead(status) {
        this.statusCode = status;
      },
      end(payload) {
        chunks.push(payload);
      },
    };
    try {
      await v1Route.aliases['POST /chat/completions'].call(
        {
          broker: { call: brokerCall, emit: jest.fn() },
          logger: { debug: jest.fn(), warn: jest.fn() },
        },
        {
          headers: { authorization: 'Bearer ck_tenant_a', 'x-tenant-id': 'tenant-b' },
          method: 'POST',
          url: '/v1/chat/completions',
          body: { model: 'cernion-agent-mvp', messages: [{ role: 'user', content: 'Hallo' }] },
        },
        res
      );
      expect(res.statusCode).toBe(200);
      const day = new Date().toISOString().slice(0, 10);
      const lines = fs
        .readFileSync(path.join(dir, `${day}.jsonl`), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(lines).toEqual([
        expect.objectContaining({
          code: 'TENANT_HEADER_MISMATCH',
          tenantId: 'tenant-a',
          status: 403,
        }),
      ]);
      expect(JSON.stringify(lines)).not.toContain('tenant-b');
    } finally {
      delete process.env.SECURITY_EVENTS_PATH;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
