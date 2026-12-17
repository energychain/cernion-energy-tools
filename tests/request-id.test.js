'use strict';

const { assignRequestId, requestIdOf } = require('../src/request-id');

describe('request id (IR-001)', () => {
  const run = (headers) => {
    const req = { headers: { ...headers } };
    const set = {};
    const res = { headersSent: false, setHeader: (name, value) => (set[name] = value) };
    const next = jest.fn();
    assignRequestId(req, res, next);
    return { req, set, next };
  };

  test("keeps the client's usable id and answers it", () => {
    const { req, set, next } = run({ 'x-request-id': 'probe-ir001.1:a_b' });
    expect(req.headers['x-request-id']).toBe('probe-ir001.1:a_b');
    expect(set['X-Request-Id']).toBe('probe-ir001.1:a_b');
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('generates one when the client sends none; log and response carry the same id', () => {
    const { req, set } = run({});
    expect(req.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/u);
    expect(set['X-Request-Id']).toBe(req.headers['x-request-id']);
  });

  test('replaces an unusable id instead of logging it', () => {
    expect(requestIdOf('a\nforged log line')).toMatch(/^[0-9a-f-]{36}$/u);
    expect(requestIdOf('x'.repeat(129))).toMatch(/^[0-9a-f-]{36}$/u);
    expect(requestIdOf(['first', 'second'])).toBe('first');
  });
});
