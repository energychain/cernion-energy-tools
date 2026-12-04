'use strict';

const { errorEnvelope, safeNextStep } = require('../src/user-error-envelope');

test('error envelope names reference, phase, class, time and a safe next step (NFR-003)', () => {
  const envelope = errorEnvelope({ type: 'LLM_TIMEOUT', data: { phase: 'answer' } }, 504, {
    requestId: 'req-12345678',
  });
  expect(envelope).toMatchObject({
    correlationId: 'req-12345678',
    phase: 'answer',
    errorClass: 'LLM_TIMEOUT',
    status: 504,
    safeNextStep: expect.stringContaining('bleiben erhalten'),
  });
  expect(Date.parse(envelope.at)).not.toBeNaN();
  expect(errorEnvelope({}, 400, { requestId: 'x y' }).correlationId).toMatch(/^[0-9a-f-]{36}$/u);
  expect(safeNextStep(403)).toContain('nichts wurde ausgeführt');
});
