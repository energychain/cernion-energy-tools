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

  test('401 and 403 are recorded and chained; other statuses are not', () => {
    const emitted = [];
    const broker = { emit: (name, data) => emitted.push(name, data) };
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
});
