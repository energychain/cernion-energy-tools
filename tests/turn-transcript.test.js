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
      followupKind: 'next_step',
      analysisRequest: { asked: true, questions: ['A?', 'B?'] },
      requestedOutput: { requested: true, kind: 'internal', parts: [{ sections: ['Hypothesen'] }] },
    },
    sources: [{ source: 'willi-mako', status: 'timeout', ms: 4000, hits: [] }],
    metadata: { sourceFaults: [{ name: 'willi-mako', status: 'timeout' }], correlationId: 'c-1' },
  };

  test('a transcript keeps the layers of what the turn added to the case (FR-INT-004)', () => {
    const doc = transcripts.transcriptOf({
      p,
      envelope,
      response: {
        ...response,
        evidence: [{ source: 'tenant-documents', title: 'Synthetisch', kind: 'source_observed' }],
        provenance: {
          evidence: [
            {
              id: 'E1',
              kind: 'source_observed',
              layer: 'extraction',
              source: 'Dokument A',
              content: 'x',
              fingerprint: 'f1',
              turn: 1,
            },
          ],
          claims: [
            {
              id: 'C1',
              statement: 'S',
              basis: 'derived',
              layer: 'interpretation',
              evidenceIds: ['E1'],
              replacedBy: '',
            },
          ],
          corrections: [],
        },
      },
      build: 'cet-test',
      at: '2026-12-10T10:00:00.000Z',
      id: 'tt:tenant-a:prov',
      retentionDays: 14,
    });
    expect(doc.evidence[0].kind).toBe('source_observed');
    expect(doc.provenance.evidence).toEqual([
      {
        id: 'E1',
        kind: 'source_observed',
        layer: 'extraction',
        source: 'Dokument A',
        fingerprint: 'f1',
        turn: 1,
      },
    ]);
    expect(doc.provenance.claims[0]).toMatchObject({
      layer: 'interpretation',
      evidenceIds: ['E1'],
    });
    expect(
      transcripts.transcriptOf({
        p,
        envelope,
        response,
        build: 'b',
        at: doc.at,
        id: 'n',
        retentionDays: 14,
      }).provenance
    ).toBeNull();
  });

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
      situation: {
        followupKind: 'next_step',
        analysisRequest: { asked: true, questions: ['A?', 'B?'] },
      },
      sources: [{ source: 'willi-mako', status: 'timeout', ms: 4000, hits: 0 }],
      faults: [{ name: 'willi-mako', status: 'timeout' }],
    });
    expect(JSON.stringify(doc)).not.toContain('person-1');
    expect(transcripts.summaryOf(doc)).toMatchObject({
      frame: 'internal',
      faults: ['willi-mako:timeout'],
    });
  });

  test('the open questions are kept with their stable keys and flags', () => {
    const doc = transcripts.transcriptOf({
      p,
      envelope,
      response: {
        ...response,
        situation: {
          ...response.situation,
          missingInformation: [
            {
              key: 'synthetic_case',
              question: 'Welcher synthetische Vorgang ist gemeint?',
              answered: false,
              blocking: true,
              decisive: true,
              reason: 'decisive',
              extra: 'nicht übernommen',
            },
            { key: 'synthetic_role', question: 'Welche Rolle?', answered: true },
          ],
        },
      },
      build: 'cet-test',
      at: '2026-12-10T10:00:00.000Z',
      id: 'tt:tenant-a:q',
      retentionDays: 14,
    });
    expect(doc.situation.missingInformation).toEqual([
      {
        key: 'synthetic_case',
        question: 'Welcher synthetische Vorgang ist gemeint?',
        answered: false,
        blocking: true,
        decisive: true,
        reason: 'decisive',
      },
      {
        key: 'synthetic_role',
        question: 'Welche Rolle?',
        answered: true,
        blocking: false,
        decisive: false,
        reason: '',
      },
    ]);
  });

  test('a checks fallback names the rejecting rules as counts, never text', () => {
    const doc = transcripts.transcriptOf({
      p,
      envelope,
      response: {
        ...response,
        metadata: {
          degraded: true,
          degradedReason: 'artifact_filtered',
          filterRules: {
            'draft:salutation': 2,
            'draft:completed_action': 4,
            'Synthetischer Satz mit Inhalt': 1,
            'draft:copies_evidence': 'viele',
          },
        },
      },
      build: 'cet-test',
      at: '2026-12-10T10:00:00.000Z',
      id: 'tt:tenant-a:f',
      retentionDays: 14,
    });
    expect(doc.degraded).toEqual({
      reason: 'artifact_filtered',
      phase: '',
      filters: { 'draft:salutation': 2, 'draft:completed_action': 4 },
    });
    expect(JSON.stringify(doc)).not.toContain('Synthetischer Satz');
  });

  test('the rejected paragraphs are kept as rule and a short excerpt', () => {
    const doc = transcripts.transcriptOf({
      p,
      envelope,
      response: {
        ...response,
        metadata: {
          degraded: true,
          degradedReason: 'artifact_filtered',
          filterRules: { 'draft:salutation': 1 },
        },
        filterSamples: [
          { rule: 'draft:completed_action', excerpt: `Wir haben ${'x'.repeat(200)}` },
          { rule: 'kein Regelname', excerpt: 'verworfen' },
          { rule: 'draft:salutation' },
        ],
      },
      build: 'cet-test',
      at: '2026-12-10T10:00:00.000Z',
      id: 'tt:tenant-a:s',
      retentionDays: 14,
    });
    expect(doc.degraded.samples).toHaveLength(1);
    expect(doc.degraded.samples[0].rule).toBe('draft:completed_action');
    expect(doc.degraded.samples[0].excerpt).toHaveLength(120);
  });

  test('a partial delivery is kept as counts in the transcript and its summary', () => {
    const doc = transcripts.transcriptOf({
      p,
      envelope,
      response: {
        ...response,
        metadata: {
          ...response.metadata,
          partial: { part: 'artifact', cause: 'artifact_filtered', dropped: 2, written: 6 },
        },
      },
      build: 'cet-test',
      at: '2026-12-10T10:00:00.000Z',
      id: 'tt:tenant-a:y',
      retentionDays: 14,
    });
    expect(doc.partial).toEqual({ part: 'artifact', cause: 'artifact_filtered', dropped: 2 });
    expect(transcripts.summaryOf(doc).partial).toEqual(doc.partial);
    expect(
      transcripts.transcriptOf({
        p,
        envelope,
        response,
        build: 'b',
        at: doc.at,
        id: 'z',
        retentionDays: 14,
      }).partial
    ).toBeNull();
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

    test('a CPU profile names code locations only, one at a time, for support only', async () => {
      const cpu = require('../src/cpu-profile');
      await expect(
        broker.call('turn-transcript.profile', { start: 1 }, { meta: meta(['ROLE_TENANT_ADMIN']) })
      ).rejects.toBeTruthy();
      const started = await broker.call(
        'turn-transcript.profile',
        { start: 1 },
        { meta: meta(['ROLE_SUPPORT_READONLY']) }
      );
      expect(started.running).toMatchObject({ seconds: 1 });
      const busy = () => {
        const until = Date.now() + 200;
        while (Date.now() < until) Math.sqrt(Math.random());
      };
      busy();
      await new Promise((resolve) => setTimeout(resolve, 1300));
      const { running, last } = cpu.status();
      expect(running).toBeNull();
      expect(last.samples).toBeGreaterThan(0);
      expect(last.top.length).toBeGreaterThan(0);
      expect(Object.keys(last.top[0])).toEqual(['location', 'ms']);
    });
  });

  test('a profile summary is self time per function, largest first', () => {
    const { summarize } = require('../src/cpu-profile');
    const frame = (functionName, line) => ({
      functionName,
      url: 'file:///app/src/x.js',
      lineNumber: line,
    });
    const out = summarize(
      {
        nodes: [
          { id: 1, callFrame: { functionName: '(idle)', url: '', lineNumber: -1 } },
          { id: 2, callFrame: frame('scan', 9), children: [4] },
          { id: 3, callFrame: frame('parse', 19) },
          {
            id: 4,
            callFrame: {
              functionName: 'decode',
              url: 'file:///app/node_modules/lib/x.js',
              lineNumber: 0,
            },
          },
        ],
        samples: [2, 2, 2, 3, 1, 4, 4],
        startTime: 0,
        endTime: 7000,
      },
      { root: '/app' }
    );
    expect(out.top).toEqual([
      { location: 'scan src/x.js:10', ms: 3 },
      { location: 'decode node_modules/lib/x.js:1', ms: 2 },
      { location: 'parse src/x.js:20', ms: 1 },
    ]);
    expect(out.callers).toEqual([{ location: 'scan src/x.js:10', ms: 2 }]);
    expect(out.idle).toEqual({ '(idle)': 1 });
  });
});
