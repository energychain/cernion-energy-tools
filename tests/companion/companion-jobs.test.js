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
// The CET person of the case conversation; their companion token is issued for the same id.
const PERSON = 'owui-actor';
const casePrincipal = {
  tenantId: TENANT,
  actorId: PERSON,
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
  const ended = [];
  broker.createService(CompanionService);
  broker.createService({
    name: 'job-end-listener',
    events: {
      'companion.job.closed'(ctx) {
        ended.push(ctx.params);
      },
    },
  });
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
        existingDisplayRef: async ({ caseId }) => (caseId === 'case-9' ? 'F-9' : null),
        listEvidence: async () => [],
        saveEvidence: async (evidence) => {
          attached.push(evidence);
          return { ...evidence, evidenceId: `ev-${attached.length}` };
        },
      };
    },
  });
  // The person's cases: one of their own, one of a colleague, one discarded.
  const caseStates = [
    { cetCaseId: 'case-9', tenantId: TENANT, actorId: PERSON, updatedAt: '2026-12-26T10:00:00Z' },
    { cetCaseId: 'case-8', tenantId: TENANT, actorId: 'colleague', updatedAt: '2026-12-26T11:00Z' },
    { cetCaseId: 'case-7', tenantId: TENANT, actorId: PERSON, disposition: 'discarded' },
  ];
  broker.createService({
    name: 'domain-router',
    methods: {
      async visibleStates(p) {
        return caseStates.filter((s) => s.tenantId === p.tenantId && s.disposition !== 'discarded');
      },
      async loadCase(p, id) {
        const state = caseStates.find((s) => s.cetCaseId === id && s.tenantId === p.tenantId);
        if (!state) throw Object.assign(new Error('missing'), { status: 404 });
        return state;
      },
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

    // Three manual runs without correction, then the person lets it run by itself.
    for (let round = 0; round < 3; round += 1) {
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
    }
    expect(await service.automatableFlows(TENANT)).toEqual([]);
    await broker.call('companion.approveFlow', { id: flowId }, authed());
    const [approved] = await service.automatableFlows(TENANT);
    expect(approved).toMatchObject({ id: flowId, name: 'Anschlussakte', inputs: ['MaLo'] });
    expect(approved.views.length).toBeGreaterThan(0);
    expect(approved.views).toEqual([...new Set(approved.views)]);
    expect(await service.flowsForInput(TENANT, ' malo ')).toEqual([approved]);
    expect(await service.flowsForInput(TENANT, 'DAR')).toEqual([]);
    expect(await service.flowsForInput(TENANT, 'MaLo', 'other / connection')).toEqual([]);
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
      // The person's companion has not asked for work yet.
      companionConnected: false,
    });
    // The same request again does not queue the flow twice.
    expect(await create()).toMatchObject({ created: false, reason: 'duplicate' });

    // Another tenant or another connection sees nothing.
    expect(
      await broker.call('companion.nextJob', { connectionKey: CONN }, authed('other-tenant'))
    ).toEqual({ job: null });
    expect(
      await broker.call('companion.nextJob', { connectionKey: 'other' }, authed(TENANT, PERSON))
    ).toEqual({ job: null });
    // The companion of another person of the same tenant does not get it.
    expect(await broker.call('companion.nextJob', { connectionKey: CONN }, authed())).toEqual({
      job: null,
    });

    const { job } = await broker.call(
      'companion.nextJob',
      { connectionKey: CONN },
      authed(TENANT, PERSON)
    );
    expect(job).toMatchObject({
      id: created.job.id,
      status: 'claimed',
      values: { MaLo: '50412345678' },
    });
    // Leased: a second companion gets nothing meanwhile.
    expect(
      await broker.call('companion.nextJob', { connectionKey: CONN }, authed(TENANT, PERSON))
    ).toEqual({ job: null });
    // Asking for work marked the person's companion as connected to this system.
    expect(await create({ caseId: 'case-2', values: { MaLo: '50412345679' } })).toMatchObject({
      created: true,
      companionConnected: true,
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
    // Other services hear that the job ended: which files arrived, never values or contents.
    await new Promise((done) => setTimeout(done, 20));
    expect(ended).toEqual([
      {
        jobId: job.id,
        tenantId: TENANT,
        actorId: 'owui-actor',
        caseId: 'case-1',
        flowId,
        status: 'done',
        files: [
          { name: 'Marktmeldungen.csv', accepted: true },
          { name: 'tool.exe', accepted: false },
        ],
      },
    ]);
    expect(JSON.stringify(ended)).not.toContain('50412345678');

    await expect(
      broker.call('companion.finishJob', { jobId: job.id, status: 'failed' }, authed())
    ).rejects.toMatchObject({ code: 409, type: 'JOB_FINISHED' });
    await expect(
      broker.call('companion.finishJob', { jobId: job.id, status: 'done' }, authed('other-tenant'))
    ).rejects.toMatchObject({ code: 404 });
  });

  const worker = (tenantId = TENANT, userId = PERSON) => ({
    meta: { tenantId, authUser: { userId, tenantId, roles: ['ROLE_CASE_WORKER'] } },
  });

  test('a large file reaches the case in parts', async () => {
    const created = await create({ caseId: 'case-3', values: { MaLo: '50412345670' } });
    const jobId = created.job.id;
    const uploadId = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
    // Parts need not end on a base64 boundary: each is decoded on its own.
    const bytes = Buffer.from('a;b;c;d;e;f;g');
    const pieces = [bytes.subarray(0, 5), bytes.subarray(5, 9), bytes.subarray(9)];
    stored.length = 0;
    await broker.call(
      'companion.addJobFilePart',
      { jobId, uploadId, index: 1, contentBase64: pieces[1].toString('base64') },
      authed()
    );
    await expect(
      broker.call('companion.addJobFile', { jobId, name: 'Akte.csv', uploadId, parts: 3 }, authed())
    ).rejects.toMatchObject({ code: 422, type: 'UPLOAD_INCOMPLETE' });
    await expect(
      broker.call(
        'companion.addJobFile',
        { jobId, name: 'Akte.csv', uploadId, parts: 3, contentBase64: 'AAAA' },
        authed()
      )
    ).rejects.toMatchObject({ code: 422, type: 'JOB_FILE_CONTENT' });
    for (const index of [0, 2, 1])
      await broker.call(
        'companion.addJobFilePart',
        { jobId, uploadId, index, contentBase64: pieces[index].toString('base64') },
        authed()
      );
    const entry = await broker.call(
      'companion.addJobFile',
      { jobId, name: 'Akte.csv', mimeType: 'text/csv', uploadId, parts: 3 },
      authed()
    );
    expect(entry).toMatchObject({ name: 'Akte.csv', accepted: true });
    expect(Buffer.from(stored[0].input.contentBase64, 'base64').toString()).toBe('a;b;c;d;e;f;g');
    // The parts are gone once the file is together.
    const service = broker.getLocalService('companion');
    expect(
      await service.findDocs(TENANT, 'companion_upload_part', null, { jobId: `cjb:${jobId}` })
    ).toEqual([]);
    // Another tenant cannot send parts to the job.
    await expect(
      broker.call(
        'companion.addJobFilePart',
        { jobId, uploadId, index: 0, contentBase64: 'AAAA' },
        authed('other-tenant')
      )
    ).rejects.toMatchObject({ code: 404 });
    // Parts left over when the job ends are removed with it.
    await broker.call(
      'companion.addJobFilePart',
      { jobId, uploadId, index: 0, contentBase64: 'AAAA' },
      authed()
    );
    await broker.call('companion.finishJob', { jobId, status: 'failed' }, authed());
    expect(
      await service.findDocs(TENANT, 'companion_upload_part', null, { jobId: `cjb:${jobId}` })
    ).toEqual([]);
  });

  test('files downloaded outside a flow go into a case the person picks', async () => {
    expect(await broker.call('companion.listCases', {}, worker())).toEqual({
      cases: [
        expect.objectContaining({
          caseId: 'case-9',
          caseRef: 'F-9',
          updatedAt: '2026-12-26T10:00:00Z',
        }),
      ],
    });
    // A colleague's case is not offered and cannot be chosen; neither can a missing one.
    await expect(
      broker.call('companion.startHandOver', { caseId: 'case-8', connectionKey: CONN }, worker())
    ).rejects.toMatchObject({ code: 404, type: 'CASE_NOT_FOUND' });
    await expect(
      broker.call('companion.startHandOver', { caseId: 'nope', connectionKey: CONN }, worker())
    ).rejects.toMatchObject({ code: 404, type: 'CASE_NOT_FOUND' });
    // A companion token needs no energy role; another tenant sees none of the cases.
    expect(
      (await broker.call('companion.listCases', {}, authed(TENANT, PERSON))).cases
    ).toHaveLength(1);
    expect(await broker.call('companion.listCases', {}, authed('other-tenant', PERSON))).toEqual({
      cases: [],
    });
    const { job } = await broker.call(
      'companion.startHandOver',
      { caseId: 'case-9', connectionKey: CONN },
      worker()
    );
    expect(job).toMatchObject({
      kind: 'hand_over',
      status: 'claimed',
      caseRef: 'F-9',
      flow: { id: null, name: 'Übergabe aus dem Companion' },
    });
    // It is never handed out as work.
    const offered = await broker.call(
      'companion.nextJob',
      { connectionKey: CONN },
      authed(TENANT, PERSON)
    );
    expect(offered.job?.id).not.toBe(job.id);
    stored.length = 0;
    const before = enqueued.length;
    await broker.call(
      'companion.addJobFile',
      { jobId: job.id, name: 'Lageplan.csv', contentBase64: Buffer.from('x').toString('base64') },
      worker()
    );
    expect(stored[0].p).toMatchObject({ tenantId: TENANT, actorId: PERSON });
    await broker.call('companion.finishJob', { jobId: job.id, status: 'done' }, worker());
    // No chat of the case known yet: the file is in the case, no message is sent.
    expect(enqueued).toHaveLength(before);
  });

  test("the identifiers of one's own case come for filling fields, closed ones not", async () => {
    caseStates[0].knownContext = {
      situation: {
        identifiers: [
          { kind: 'DAR', value: 'DAR-4711' },
          { kind: 'MaLo', value: '50412345678' },
        ],
      },
    };
    const service = broker.getLocalService('workbench');
    service.store.getCaseState = async ({ caseId }) =>
      caseId === 'case-9'
        ? {
            identifiers: [
              {
                kind: 'Marktlokations-ID',
                entity: 'Anschluss',
                observedValue: '50412345678',
                status: 'verified',
              },
              {
                kind: 'Marktlokations-ID',
                entity: 'Nachbar',
                observedValue: '50499999999',
                status: 'foreign',
              },
            ],
          }
        : null;
    const result = await broker.call('companion.caseValues', { caseId: 'case-9' }, worker());
    expect(result).toMatchObject({ caseId: 'case-9', caseRef: 'F-9' });
    expect(result.values).toEqual([
      { kind: 'Marktlokations-ID', entity: 'Anschluss', value: '50412345678' },
      { kind: 'DAR', entity: '', value: 'DAR-4711' },
    ]);
    await expect(
      broker.call('companion.caseValues', { caseId: 'case-8' }, worker())
    ).rejects.toMatchObject({ code: 404, type: 'CASE_NOT_FOUND' });
    delete caseStates[0].knownContext;
  });

  test('a hand-over tells the case chat when the case has one', async () => {
    const created = await create({ caseId: 'case-9', values: { MaLo: '50412345671' } });
    await broker.call('companion.finishJob', { jobId: created.job.id, status: 'failed' }, authed());
    const before = enqueued.length;
    const { job } = await broker.call(
      'companion.startHandOver',
      { caseId: 'case-9', connectionKey: CONN },
      worker()
    );
    await broker.call(
      'companion.addJobFile',
      { jobId: job.id, name: 'Lageplan.csv', contentBase64: Buffer.from('x').toString('base64') },
      worker()
    );
    await broker.call('companion.finishJob', { jobId: job.id, status: 'done' }, worker());
    const message = enqueued[enqueued.length - 1];
    expect(enqueued.length).toBe(before + 1);
    expect(message).toMatchObject({ conversationId: 'conv-1', kind: 'companion_result' });
    expect(message.text).toContain('Aus dem Companion übergeben: 1 Datei liegt');
    expect(message.text).toContain('- Lageplan.csv');
  });

  test('a group of jobs runs one after the other and tells the case chat once', async () => {
    // Another person, so jobs left open by earlier tests do not come first.
    const actor = 'group-actor';
    const principal = { ...casePrincipal, actorId: actor };
    const group = { id: 'grp-1', size: 2, label: 'Anschlussakte zur MaLo' };
    const first = await create({
      caseId: 'case-g',
      principal,
      values: { MaLo: '50412345601' },
      group: { ...group, index: 0, extra: 'dropped' },
    });
    const second = await create({
      caseId: 'case-g',
      principal,
      values: { MaLo: '50412345602' },
      group: { ...group, index: 1 },
    });
    expect(first.job.group).toEqual({ ...group, index: 0 });
    expect(second.job.group).toEqual({ ...group, index: 1 });
    await expect(
      create({ caseId: 'case-g', principal, values: { MaLo: '1' }, group: { ...group, index: 5 } })
    ).rejects.toMatchObject({ type: 'VALIDATION_ERROR' });

    const before = enqueued.length;
    const next = () =>
      broker.call('companion.nextJob', { connectionKey: CONN }, authed(TENANT, actor));
    const a = (await next()).job;
    expect(a).toMatchObject({ id: first.job.id, group: { index: 0 } });
    // The second waits for the first, even for a second companion of the same person.
    expect(await next()).toEqual({ job: null });
    await broker.call('companion.finishJob', { jobId: a.id, status: 'done' }, authed());
    // No message while a job of the group is still open.
    expect(enqueued.length).toBe(before);

    const b = (await next()).job;
    expect(b).toMatchObject({ id: second.job.id, group: { index: 1 } });
    await broker.call(
      'companion.finishJob',
      { jobId: b.id, status: 'failed', note: 'Baustein „MaLo suchen“' },
      authed()
    );
    expect(enqueued.length).toBe(before + 1);
    const message = enqueued[enqueued.length - 1];
    expect(message).toMatchObject({
      conversationId: 'conv-1',
      kind: 'companion_result',
      dedupKey: 'companion-group:grp-1',
    });
    expect(message.text.split('\n\n')).toEqual([
      'Anschlussakte zur MaLo – Von 2 Companion-Abläufen ist 1 nicht durchgelaufen.',
      'Der Companion hat den Ablauf „Anschlussakte“ ausgeführt; dabei sind keine Dateien angekommen.',
      'Der Ablauf „Anschlussakte“ ist im Companion nicht durchgelaufen (Baustein „MaLo suchen“).',
    ]);
    expect(message.text).not.toMatch(/504123456/);
  });

  const conn = 'origin-test';
  test('blocks for the origin test', async () => {
    const make = (name, start, end, extra = {}) =>
      broker.call(
        'companion.createBlock',
        {
          connectionKey: conn,
          name,
          start: { name: start },
          end: { name: end },
          steps: [{ action: { type: 'click' }, target: name }],
          ...extra,
        },
        authed()
      );
    await make('Chrome starten', 'Desktop', 'Anmeldung');
    await make('Anmelden', 'Anmeldung', 'Hauptseite');
    await make('Akte holen', 'Hauptseite', 'Akte');
    await make('Zur Hauptseite', 'Akte', 'Hauptseite', { fromAnywhere: true });
    const { blocks } = await broker.call('companion.listBlocks', { connectionKey: conn }, authed());
    expect(blocks.map((block) => block.name).sort((x, y) => x.localeCompare(y))).toEqual([
      'Akte holen',
      'Anmelden',
      'Chrome starten',
      'Zur Hauptseite',
    ]);
  });

  test('a flow ends on its origin; a run that skips the leading blocks still approves', async () => {
    const save = (finish) =>
      broker.call(
        'companion.createFlow',
        {
          connectionKey: conn,
          name: 'Akte',
          blocks: ['Chrome starten', 'Anmelden', 'Akte holen'],
          finish,
        },
        authed()
      );
    await expect(save('Anmelden')).rejects.toMatchObject({ type: 'FINISH_NOT_RETURN_PATH' });
    const flow = await save('Zur Hauptseite');
    expect(flow.finish).toMatchObject({ name: 'Zur Hauptseite', returnPath: true });
    // States in a flow carry what recognises them, not just their name.
    expect(flow.blocks[0].start).toMatchObject({ name: 'Desktop', features: [], variants: [] });
    expect(flow.blocks.map((b) => b.name)).toEqual([
      'Chrome starten',
      'Anmelden',
      'Akte holen',
      'Zur Hauptseite',
    ]);
    const finishRun = async (results, pauses) => {
      const run = await broker.call(
        'companion.startFlowRun',
        { id: flow.id, mode: 'manual' },
        authed()
      );
      return broker.call(
        'companion.finishFlowRun',
        { id: flow.id, runId: run.runId, status: 'completed', results, pauses, allConfirmed: true },
        authed()
      );
    };
    // From the desktop: every block ran.
    expect(
      await finishRun(['ok', 'ok', 'ok', 'ok'], [[1000], [2000], [3000], [500]])
    ).toMatchObject({ approved: false, learning: { cleanRuns: 1, ready: false } });
    // The next runs began on the main page: the first two blocks were skipped; they count too.
    await finishRun(['skipped', 'skipped', 'ok', 'ok'], [[0], [0], [2600], [450]]);
    expect(
      await finishRun(['skipped', 'skipped', 'ok', 'ok'], [[0], [0], [2500], [400]])
    ).toMatchObject({ approved: false, learning: { cleanRuns: 3, ready: true } });
    await broker.call('companion.approveFlow', { id: flow.id }, authed());
    const doc = await broker.getLocalService('companion').db.get(`cf:${flow.id}`);
    // The skipped blocks keep their pauses from the run that did them.
    expect(doc.approval.pauses).toEqual([[1000], [2000], [2500], [400]]);
    expect(
      await finishRun(['skipped', 'skipped', 'ok', 'ok'], [[0], [0], [2500], [400]])
    ).toMatchObject({ approved: true });
    expect(await finishRun(['ok', 'skipped', 'ok', 'ok'], [[1], [0], [1], [1]])).toMatchObject({
      approved: false,
    });
  });

  test('a run of a job logs its steps, and a hanging step is told to the case', async () => {
    const service = broker.getLocalService('companion');
    const flow = (await service.automatableFlows(TENANT)).find((f) => f.connectionKey === conn);
    const asPerson = authed(TENANT, PERSON);
    const made = await create({ caseId: 'case-stall', flowId: flow.id, values: {} });
    expect(made).toMatchObject({ created: true });
    const { job } = await broker.call('companion.nextJob', { connectionKey: conn }, asPerson);
    expect(job.id).toBe(made.job.id);
    // Only the companion holding the job may tie a run to it, and only for its flow.
    await expect(
      broker.call('companion.startFlowRun', { id: flow.id, mode: 'auto', jobId: job.id }, authed())
    ).rejects.toMatchObject({ type: 'JOB_NOT_FOUND' });
    await expect(
      broker.call('companion.startFlowRun', { id: flowId, mode: 'manual', jobId: job.id }, asPerson)
    ).rejects.toMatchObject({ type: 'JOB_OTHER_FLOW' });
    const run = await broker.call(
      'companion.startFlowRun',
      { id: flow.id, mode: 'auto', jobId: job.id },
      asPerson
    );
    expect((await service.db.get(`${jobs.JOB_PREFIX}${job.id}`)).runId).toBe(run.runId);

    const events = (list) =>
      broker.call(
        'companion.recordRunEvents',
        { id: flow.id, runId: run.runId, events: list },
        asPerson
      );
    expect(
      await events([
        { phase: 'block', edge: 'start', block: 2, t: 100 },
        { phase: 'locate', edge: 'start', block: 2, step: 0, t: 120 },
        {
          phase: 'locate',
          edge: 'end',
          block: 2,
          step: 0,
          t: 3200,
          ms: 3080,
          visionMs: 2900,
          code: 'ok',
          // anything else is dropped, never stored
          target: 'Feld MaLo',
          value: '50412345678',
        },
        { phase: 'ask', edge: 'start', block: 2, step: 0, t: 3300 },
      ])
    ).toMatchObject({ events: 4, eventsDropped: 0 });
    await expect(events([{ phase: 'typing', edge: 'start' }])).rejects.toMatchObject({
      type: 'VALIDATION_ERROR',
    });

    const before = enqueued.length;
    const stall = () =>
      broker.call(
        'companion.reportJobStall',
        { jobId: job.id, phase: 'ask', block: 2, step: 0, seconds: 60 },
        asPerson
      );
    expect(await stall()).toEqual({ told: true });
    expect(enqueued.slice(before)).toEqual([
      expect.objectContaining({
        conversationId: 'conv-1',
        kind: 'companion_result',
        dedupKey: `companion-stall:${jobs.JOB_PREFIX}${job.id}:2:0:ask`,
        text: expect.stringContaining('bei Baustein „Akte holen“, Schritt 1'),
      }),
    ]);
    expect(enqueued.at(-1).text).toContain('wartet auf eine Entscheidung im Companion');
    expect(enqueued.at(-1).text).toContain('seit 60 s');
    // Another person cannot report on it.
    await expect(
      broker.call(
        'companion.reportJobStall',
        { jobId: job.id, phase: 'ask', seconds: 60 },
        authed()
      )
    ).rejects.toMatchObject({ type: 'JOB_NOT_FOUND' });

    // The run log alone tells where it hung, without values.
    const { runs } = await broker.call('companion.listFlowRuns', { id: flow.id }, asPerson);
    const logged = runs.find((r) => r.id === run.runId);
    expect(logged.jobId).toBe(job.id);
    expect(logged.events.map((e) => `${e.phase}:${e.edge}`)).toEqual([
      'block:start',
      'locate:start',
      'locate:end',
      'ask:start',
      'ask:stall',
    ]);
    expect(logged.events[2]).toMatchObject({ ms: 3080, visionMs: 2900, code: 'ok' });
    expect(JSON.stringify(logged.events)).not.toMatch(/MaLo|5041/);
    expect(logged.lastEventAt).toEqual(expect.any(String));
    expect(require('../../src/companion/run-events').openPhase(logged.events)).toMatchObject({
      phase: 'ask',
      block: 2,
      step: 0,
    });

    await broker.call(
      'companion.finishFlowRun',
      {
        id: flow.id,
        runId: run.runId,
        status: 'stopped',
        results: ['skipped', 'skipped', 'cancelled'],
      },
      asPerson
    );
    await expect(events([{ phase: 'block', edge: 'end', block: 2 }])).rejects.toMatchObject({
      type: 'RUN_FINISHED',
    });
    await broker.call('companion.finishJob', { jobId: job.id, status: 'failed' }, asPerson);
  });

  test('a run that goes silent for 30 minutes is abandoned and its job fails with where it stood', async () => {
    const service = broker.getLocalService('companion');
    const flow = (await service.automatableFlows(TENANT)).find((f) => f.connectionKey === conn);
    const asPerson = authed(TENANT, PERSON);
    const made = await create({ caseId: 'case-abandon', flowId: flow.id, values: {} });
    const { job } = await broker.call('companion.nextJob', { connectionKey: conn }, asPerson);
    expect(job.id).toBe(made.job.id);
    const run = await broker.call(
      'companion.startFlowRun',
      { id: flow.id, mode: 'auto', jobId: job.id },
      asPerson
    );
    // A run without any logged step (an older companion) is never taken for abandoned.
    const silent = await broker.call(
      'companion.startFlowRun',
      { id: flow.id, mode: 'manual' },
      asPerson
    );
    await broker.call(
      'companion.recordRunEvents',
      {
        id: flow.id,
        runId: run.runId,
        events: [
          { phase: 'block', edge: 'start', block: 2 },
          { phase: 'ask', edge: 'start', block: 2, step: 0 },
        ],
      },
      asPerson
    );
    expect(await service.sweepAbandonedRuns(Date.now() + 29 * 60 * 1000)).toBe(0);
    const before = enqueued.length;
    expect(await service.sweepAbandonedRuns(Date.now() + 31 * 60 * 1000)).toBe(1);
    // Marked once only.
    expect(await service.sweepAbandonedRuns(Date.now() + 40 * 60 * 1000)).toBe(0);

    const closed = await service.db.get(`${jobs.JOB_PREFIX}${job.id}`);
    expect(closed.status).toBe('failed');
    expect(closed.note).toBe(
      'seit 30 min ohne Lebenszeichen abgebrochen; zuletzt bei „Akte holen“, Schritt 1: wartet auf eine Entscheidung im Companion'
    );
    expect(enqueued.slice(before)).toEqual([
      expect.objectContaining({
        dedupKey: `companion:${jobs.JOB_PREFIX}${job.id}`,
        text: expect.stringContaining('ohne Lebenszeichen abgebrochen'),
      }),
    ]);
    const { runs } = await broker.call('companion.listFlowRuns', { id: flow.id }, asPerson);
    expect(runs.find((r) => r.id === run.runId)).toMatchObject({
      status: 'abandoned',
      abandonedAt: expect.any(String),
    });
    expect(runs.find((r) => r.id === silent.runId)).toMatchObject({ status: 'running' });

    // The companion was only away: it logs again and finishes; the job stays closed.
    await broker.call(
      'companion.recordRunEvents',
      { id: flow.id, runId: run.runId, events: [{ phase: 'ask', edge: 'end', block: 2, step: 0 }] },
      asPerson
    );
    await broker.call(
      'companion.finishFlowRun',
      {
        id: flow.id,
        runId: run.runId,
        status: 'stopped',
        results: ['skipped', 'skipped', 'cancelled'],
      },
      asPerson
    );
    await expect(
      broker.call('companion.finishJob', { jobId: job.id, status: 'failed' }, asPerson)
    ).rejects.toMatchObject({ type: 'JOB_FINISHED' });
    await broker.call(
      'companion.finishFlowRun',
      { id: flow.id, runId: silent.runId, status: 'stopped', results: [] },
      asPerson
    );
  });

  test('a routine only starts flows the person marked as only reading', async () => {
    const service = broker.getLocalService('companion');
    const view = () => broker.call('companion.getFlow', { id: flowId }, authed());
    const mark = (readOnly) =>
      broker.call('companion.markFlowReadOnly', { id: flowId, readOnly }, authed());
    const routine = () =>
      create({ caseId: 'case-routine', values: { MaLo: '50499999999' }, requireReadOnly: true });
    // Approved, but not marked: a routine may not start it, a case still may.
    expect((await view()).readOnly).toBe(false);
    expect(await routine()).toMatchObject({ created: false, reason: 'flow_not_read_only' });
    const marked = await mark(true);
    expect(marked).toMatchObject({ readOnly: true, readOnlyBlockers: [] });
    expect(marked.readOnlyMark).toMatchObject({ by: 'user-1' });
    const listed = (await service.automatableFlows(TENANT)).find((f) => f.id === flowId);
    expect(listed.readOnly).toBe(true);
    expect(await routine()).toMatchObject({ created: true });
    // Taken back.
    expect((await mark(false)).readOnly).toBe(false);
    expect((await mark(true)).readOnly).toBe(true);

    // A new version of a block takes the mark away, and a double click rules it out.
    const block = await broker.call(
      'companion.createBlock',
      {
        connectionKey: CONN,
        name: 'MaLo suchen',
        start: { name: 'Suche' },
        end: { name: 'Treffer' },
        steps: [
          { action: { type: 'type', variable: 'MaLo', replace: true }, target: 'Feld MaLo' },
          { action: { type: 'double_click' }, target: 'Erste Zeile der Trefferliste' },
        ],
      },
      authed()
    );
    await broker.call('companion.activateBlock', { id: block.id }, authed());
    const changed = await view();
    expect(changed.readOnly).toBe(false);
    expect(changed.readOnlyBlockers).toEqual([
      { block: 'MaLo suchen', step: 2, reason: 'double_click' },
    ]);
    await expect(mark(true)).rejects.toMatchObject({ code: 422, type: 'READ_ONLY_BLOCKED' });
    await expect(
      broker.call('companion.markFlowReadOnly', { id: flowId, readOnly: true }, authed('other'))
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

  test('a job of a group is claimable once the jobs before it are closed', () => {
    const now = at('2026-12-24T10:05:00Z');
    const g = (index, status = 'queued') =>
      job({ _id: `${jobs.JOB_PREFIX}g${index}`, status, group: { id: 'g', index, size: 3 } });
    const all = [g(0, 'claimed'), g(1), g(2)];
    expect(jobs.claimable(all[1], now, all)).toBe(false);
    const later = [g(0, 'done'), g(1, 'failed'), g(2)];
    expect(jobs.claimable(later[2], now, later)).toBe(true);
    // Another group, or a job without one, does not wait.
    expect(jobs.claimable(job(), now, all)).toBe(true);
    expect([g(1), g(0)].sort(jobs.claimOrder).map((x) => x.group.index)).toEqual([0, 1]);
    expect(
      jobs.groupResultText([g(1, 'done'), g(0, 'done')].map((x) => ({ ...x, files: [] })))
    ).toMatch(/^Der Companion hat alle 2 Abläufe ausgeführt\./);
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

  test('a stall message names flow, block, step and what the companion does there', () => {
    const { stallText, appendEvents, MAX_EVENTS } = require('../../src/companion/run-events');
    expect(
      stallText({
        flowName: 'Akte',
        blockName: 'Suchen',
        block: 1,
        step: 2,
        phase: 'locate',
        seconds: 75,
      })
    ).toBe(
      '⏳ Der Companion hängt im Ablauf „Akte“ bei Baustein „Suchen“, Schritt 3 (sucht das Ziel des Schritts auf dem Bildschirm) – seit 75 s. Er wartet weiter; „Stopp“ im Companion bricht den Ablauf ab.'
    );
    expect(
      stallText({ flowName: 'Akte', block: 0, step: null, phase: 'entry', seconds: 60 })
    ).toContain('bei Baustein 1 (sucht den Einstieg');
    // A full log keeps how the run began and where it ended.
    const many = Array.from({ length: MAX_EVENTS + 50 }, (_, t) => ({
      phase: 'step',
      edge: 'start',
      t,
    }));
    const log = appendEvents({}, many, 'now');
    expect(log.events).toHaveLength(MAX_EVENTS);
    expect(log.eventsDropped).toBe(50);
    expect(log.events[0].t).toBe(0);
    expect(log.events.at(-1).t).toBe(MAX_EVENTS + 49);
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
