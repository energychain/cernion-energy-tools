'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ServiceBroker } = require('moleculer');
const transcripts = require('../src/turn-transcript');

// Debug transcripts of chat turns: recorded per tenant, readable only by support and tenant
// administration of the same tenant, pseudonymous person, limited retention. Synthetic data only.
describe('turn transcripts', () => {
  const p = { tenantId: 'tenant-a', actorId: 'person-1', roles: ['ROLE_USER'] };
  const envelope = {
    channel: 'open-webui',
    conversationId: 'chat-1',
    userRequest: 'Synthetisch: Frage',
  };
  const response = {
    cetCaseId: 'case-1',
    responseText: 'Synthetische Antwort',
    state: 'assistance',
    latencyMs: 1200,
    situation: {
      concern: 'Vorgang rekonstruieren',
      analysisRequest: { asked: true, questions: ['A?', 'B?'] },
      requestedOutput: { requested: true, kind: 'internal', parts: [{ sections: ['Hypothesen'] }] },
    },
    sources: [{ source: 'willi-mako', status: 'timeout', ms: 4000, hits: [] }],
    metadata: { sourceFaults: [{ name: 'willi-mako', status: 'timeout' }], correlationId: 'c-1' },
  };

  test('a transcript keeps message, answer and diagnostics, and a pseudonym instead of the account', () => {
    const doc = transcripts.transcriptOf({
      p,
      envelope,
      response,
      build: 'cet-test',
      at: '2026-12-10T10:00:00.000Z',
      id: 'tt:tenant-a:x',
      retentionDays: 14,
    });
    expect(doc).toMatchObject({
      caseId: 'case-1',
      message: 'Synthetisch: Frage',
      answer: 'Synthetische Antwort',
      expiresAt: '2026-12-24T10:00:00.000Z',
      situation: { analysisRequest: { asked: true, questions: ['A?', 'B?'] } },
      sources: [{ source: 'willi-mako', status: 'timeout', ms: 4000, hits: 0 }],
      faults: [{ name: 'willi-mako', status: 'timeout' }],
    });
    expect(JSON.stringify(doc)).not.toContain('person-1');
    expect(transcripts.summaryOf(doc)).toMatchObject({
      frame: 'internal',
      faults: ['willi-mako:timeout'],
    });
  });

  test('recording can be switched off or limited to tenants', () => {
    expect(transcripts.recordedFor('tenant-a', {})).toBe(true);
    expect(transcripts.recordedFor('tenant-a', { CET_TURN_TRANSCRIPTS: 'off' })).toBe(false);
    expect(transcripts.recordedFor('tenant-a', { CET_TURN_TRANSCRIPT_TENANTS: 'tenant-b' })).toBe(
      false
    );
  });

  describe('service', () => {
    let broker;
    let dir;
    const meta = (roles, tenantId = 'tenant-a') => ({
      apiToken: { id: 'reader', tenantId, roles, sensitivityFlags: [] },
    });
    beforeAll(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-turn-transcript-'));
      process.env.CET_TURN_TRANSCRIPT_DB_PATH = path.join(dir, 'tt');
      broker = new ServiceBroker({ logger: false, transporter: null });
      broker.createService(require('../services/turn-transcript.service'));
      await broker.start();
    });
    afterAll(async () => {
      await broker.stop();
      delete process.env.CET_TURN_TRANSCRIPT_DB_PATH;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    test('support reads its tenant, a user and another tenant do not; expired ones are removed', async () => {
      const recorded = await broker.call('turn-transcript.record', { p, envelope, response });
      expect(recorded.recorded).toBe(true);
      const list = await broker.call(
        'turn-transcript.list',
        {},
        { meta: meta(['ROLE_SUPPORT_READONLY']) }
      );
      expect(list.items).toHaveLength(1);
      expect(list.items[0]).toMatchObject({ caseId: 'case-1', conversationId: 'chat-1' });
      const full = await broker.call(
        'turn-transcript.get',
        { id: list.items[0].id },
        { meta: meta(['ROLE_TENANT_ADMIN']) }
      );
      expect(full.answer).toBe('Synthetische Antwort');

      await expect(
        broker.call('turn-transcript.list', {}, { meta: meta(['ROLE_USER']) })
      ).rejects.toBeTruthy();
      const other = await broker.call(
        'turn-transcript.list',
        {},
        { meta: meta(['ROLE_SUPPORT_READONLY'], 'tenant-b') }
      );
      expect(other.items).toHaveLength(0);
      await expect(
        broker.call(
          'turn-transcript.get',
          { id: list.items[0].id },
          { meta: meta(['ROLE_SUPPORT_READONLY'], 'tenant-b') }
        )
      ).rejects.toMatchObject({ code: 404 });

      const service = broker.getLocalService('turn-transcript');
      expect(await service.removeExpired('2099-01-01T00:00:00.000Z')).toBe(1);
    });
  });
});
