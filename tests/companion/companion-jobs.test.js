'use strict';

const path = require('path');
const os = require('os');
const { ServiceBroker } = require('moleculer');

process.env.COMPANION_DB_PATH = path.join(os.tmpdir(), `cernion-companion-jobs-${Date.now()}`);

const CompanionService = require('../../services/companion.service');
const jobs = require('../../src/companion/jobs');

const TENANT = 'tenant-jobs';
const CONN = 'rds.example.test / ||Abrechnung';
const authed = (tenantId = TENANT, userId = 'user-1') => ({
  meta: { tenantId, authUser: { userId, tenantId, roles: [] } },
});
const casePrincipal = {
  tenantId: TENANT,
  actorId: 'owui-actor',
  roles: ['ROLE_CASE_WORKER'],
  clearance: [],
};
const delivery = {
  channel: 'open-webui',
  conversationId: 'conv-1',
  openWebuiOrgId: 'org-1',
  openWebuiUserId: 'owui-user-1',
};

describe('companion jobs from a case', () => {
  const broker = new ServiceBroker({ logger: false });
  const stored = [];
  const attached = [];
  const enqueued = [];
  broker.createService(CompanionService);
  // Stand-ins for the file channel, the case store and the chat delivery queue.
  broker.createService({
    name: 'files',
    methods: {
      async storeFile(ctx, p, input) {
        if (input.name.endsWith('.exe')) {
          const error = new Error('Dateityp nicht erlaubt. Erlaubt: pdf, xlsx');
          error.type = 'FILE_CHANNEL_INVALID';
          throw error;
        }
        stored.push({ p, input });
        return { fileId: 'a'.repeat(64), size: 3 };
      },
      async readFile() {
        return {
          fileId: 'a'.repeat(64),
          name: 'Marktmeldungen.csv',
          extension: 'csv',
          mimeType: 'text/csv',
          hash: 'a'.repeat(64),
          size: 3,
          contentBase64: Buffer.from('a;b').toString('base64'),
        };
      },
    },
  });
  broker.createService({
    name: 'workbench',
    created() {
      this.store = {
        listEvidence: async () => [],
        saveEvidence: async (evidence) => {
          attached.push(evidence);
          return { ...evidence, evidenceId: `ev-${attached.length}` };
        },
      };
    },
  });
  broker.createService({
    name: 'chat-deliveries',
    actions: {
      enqueue(ctx) {
        enqueued.push(ctx.params);
        return { queued: true };
      },
    },
  });
  let flowId;
  const previous = process.env.COMPANION_ENABLED;

  beforeAll(async () => {
    process.env.COMPANION_ENABLED = 'true';
    await broker.start();
    const make = (name, start, end, steps) =>
      broker.call(
        'companion.createBlock',
        { connectionKey: CONN, name, start: { name: start }, end: { name: end }, steps },
        authed()
      );
    await make('Akte öffnen', 'Desktop', 'Suche', [
      { action: { type: 'click' }, target: 'Symbol Akte' },
    ]);
    await make('MaLo suchen', 'Suche', 'Treffer', [
      { action: { type: 'type', variable: 'MaLo', replace: true }, target: 'Feld MaLo' },
    ]);
    const flow = await broker.call(
      'companion.createFlow',
      { connectionKey: CONN, name: 'Anschlussakte', blocks: ['Akte öffnen', 'MaLo suchen'] },
      authed()
    );
    flowId = flow.id;
  });
  afterAll(async () => {
    await broker.stop();
    process.env.COMPANION_ENABLED = previous;
  });

  const create = (extra = {}) =>
    broker.call('companion.createJob', {
      caseId: 'case-1',
      caseRef: 'F-7',
      flowId,
      values: { MaLo: '50412345678' },
      principal: casePrincipal,
      delivery,
      ...extra,
    });

  test('only an approved flow can be started from a case', async () => {
    expect(await create()).toMatchObject({ created: false, reason: 'flow_not_automatable' });
    const service = broker.getLocalService('companion');
    expect(await service.automatableFlows(TENANT)).toEqual([]);

    const run = await broker.call(
      'companion.startFlowRun',
      { id: flowId, mode: 'manual' },
      authed()
    );
    await broker.call(
      'companion.finishFlowRun',
      {
        id: flowId,
        runId: run.runId,
        status: 'completed',
        results: ['ok', 'ok'],
        pauses: [[1000], [1500]],
        allConfirmed: true,
      },
      authed()
    );
    expect(await service.automatableFlows(TENANT)).toEqual([
      expect.objectContaining({ id: flowId, name: 'Anschlussakte', inputs: ['MaLo'] }),
    ]);
    expect(await create({ values: {} })).toMatchObject({
      created: false,
      reason: 'value_missing',
      input: 'MaLo',
    });
  });

  test('the companion claims the job, hands files into the case and the chat hears of it', async () => {
    const created = await create();
    expect(created).toMatchObject({
      created: true,
      job: { status: 'queued', caseRef: 'F-7', flow: { id: flowId, name: 'Anschlussakte' } },
    });
    // The same request again does not queue the flow twice.
    expect(await create()).toMatchObject({ created: false, reason: 'duplicate' });

    // Another tenant or another connection sees nothing.
    expect(
      await broker.call('companion.nextJob', { connectionKey: CONN }, authed('other-tenant'))
    ).toEqual({ job: null });
    expect(await broker.call('companion.nextJob', { connectionKey: 'other' }, authed())).toEqual({
      job: null,
    });

    const { job } = await broker.call('companion.nextJob', { connectionKey: CONN }, authed());
    expect(job).toMatchObject({
      id: created.job.id,
      status: 'claimed',
      values: { MaLo: '50412345678' },
    });
    // Leased: a second companion gets nothing meanwhile.
    expect(await broker.call('companion.nextJob', { connectionKey: CONN }, authed())).toEqual({
      job: null,
    });

    const ok = await broker.call(
      'companion.addJobFile',
      {
        jobId: job.id,
        name: 'Marktmeldungen.csv',
        mimeType: 'text/csv',
        contentBase64: Buffer.from('a;b').toString('base64'),
      },
      authed()
    );
    expect(ok).toMatchObject({ name: 'Marktmeldungen.csv', accepted: true });
    // Stored and attached under the case's principal, as a readable case document.
    expect(stored[0].p).toEqual(casePrincipal);
    expect(attached[0]).toMatchObject({ tenantId: TENANT, caseId: 'case-1' });
    expect(attached[0].extracts.document).toMatchObject({ name: 'Marktmeldungen.csv' });
    const refused = await broker.call(
      'companion.addJobFile',
      { jobId: job.id, name: 'tool.exe', contentBase64: 'AAAA' },
      authed()
    );
    expect(refused).toMatchObject({
      accepted: false,
      reason: 'Dateityp nicht erlaubt. Erlaubt: pdf, xlsx',
    });

    const finished = await broker.call(
      'companion.finishJob',
      { jobId: job.id, status: 'done' },
      authed()
    );
    expect(finished.job.status).toBe('done');
    // The values are gone once the job is over.
    expect(finished.job.values).toBeUndefined();
    const doc = await broker.getLocalService('companion').db.get(`${jobs.JOB_PREFIX}${job.id}`);
    expect(doc.values).toEqual({});
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({
      tenantId: TENANT,
      actorId: 'owui-actor',
      externalOrgId: 'org-1',
      externalUserId: 'owui-user-1',
      conversationId: 'conv-1',
      kind: 'companion_result',
    });
    expect(enqueued[0].text).toContain('„Anschlussakte“ ausgeführt; 1 Datei liegt');
    expect(enqueued[0].text).toContain('- Marktmeldungen.csv');
    expect(enqueued[0].text).toContain('tool.exe – Dateityp nicht erlaubt');
    expect(enqueued[0].text).not.toContain('50412345678');

    await expect(
      broker.call('companion.finishJob', { jobId: job.id, status: 'failed' }, authed())
    ).rejects.toMatchObject({ code: 409, type: 'JOB_FINISHED' });
    await expect(
      broker.call('companion.finishJob', { jobId: job.id, status: 'done' }, authed('other-tenant'))
    ).rejects.toMatchObject({ code: 404 });
  });
});

describe('companion job helpers', () => {
  const at = (iso) => Date.parse(iso);
  const job = (extra = {}) => ({
    _id: `${jobs.JOB_PREFIX}j1`,
    caseId: 'c1',
    flowId: 'f1',
    flowName: 'Anschlussakte',
    valuesKey: jobs.valuesKey({ MaLo: '1' }),
    status: 'queued',
    createdAt: '2026-12-24T10:00:00.000Z',
    ...extra,
  });

  test('a job is claimable while queued and fresh, or when its lease ran out', () => {
    expect(jobs.claimable(job(), at('2026-12-24T11:00:00Z'))).toBe(true);
    expect(jobs.claimable(job(), at('2026-12-25T10:00:01Z'))).toBe(false);
    expect(jobs.expired(job(), at('2026-12-25T10:00:01Z'))).toBe(true);
    const claimed = job({ status: 'claimed', leaseUntil: '2026-12-24T10:30:00.000Z' });
    expect(jobs.claimable(claimed, at('2026-12-24T10:20:00Z'))).toBe(false);
    expect(jobs.claimable(claimed, at('2026-12-24T10:31:00Z'))).toBe(true);
    expect(jobs.claimable(job({ status: 'done' }), at('2026-12-24T10:31:00Z'))).toBe(false);
  });

  test('the same case, flow and values are not queued twice within an hour', () => {
    const done = job({ status: 'done' });
    const same = { caseId: 'c1', flowId: 'f1', values: { MaLo: '1' } };
    expect(jobs.duplicateOf([done], same, at('2026-12-24T10:30:00Z'))).toBe(done);
    expect(jobs.duplicateOf([done], same, at('2026-12-24T11:30:00Z'))).toBeNull();
    expect(
      jobs.duplicateOf([done], { ...same, values: { MaLo: '2' } }, at('2026-12-24T10:30:00Z'))
    ).toBeNull();
    expect(jobs.duplicateOf([job()], same, at('2026-12-24T18:00:00Z'))).not.toBeNull();
  });

  test('result texts name the flow and files, never values', () => {
    expect(jobs.resultText(job({ status: 'expired' }))).toMatch(/innerhalb eines Tages/);
    expect(
      jobs.resultText(job({ status: 'failed', note: 'Baustein „MaLo suchen“', files: [] }))
    ).toBe(
      'Der Ablauf „Anschlussakte“ ist im Companion nicht durchgelaufen (Baustein „MaLo suchen“).'
    );
    expect(jobs.resultText(job({ status: 'done', files: [] }))).toMatch(/keine Dateien/);
  });
});
