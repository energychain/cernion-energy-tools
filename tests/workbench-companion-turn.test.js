'use strict';

const turn = require('../src/workbench-companion-turn');

const flows = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Anschlussakte',
    description: 'Lädt Marktmeldungen und Verträge einer MaLo herunter.',
    inputs: ['MaLo'],
    connectionKey: 'rds / ||App',
  },
];
const p = { tenantId: 't1', actorId: 'a1', roles: ['ROLE_CASE_WORKER'], clearance: [] };
const situation = {
  concern: 'Anschlussakte prüfen',
  identifiers: [{ kind: 'MaLo', value: '50412345678' }],
};
const envelope = {
  userRequest: 'Hol bitte die Anschlussakte zur MaLo 50412345678 und prüf die Marktmeldungen.',
  channel: 'open-webui',
  conversationId: 'conv-1',
  openWebuiOrgId: 'org-1',
  openWebuiUserId: 'u-1',
};

function context({ available = flows, createJob } = {}) {
  const calls = [];
  return {
    calls,
    ctx: {
      broker: {
        getLocalService: (name) =>
          name === 'companion' ? { automatableFlows: async () => available } : null,
      },
      call: async (action, params) => {
        calls.push({ action, params });
        return createJob ? createJob(params) : { created: true, job: { id: 'j1' } };
      },
    },
  };
}
const answer = (raw) => ({ generateStructured: jest.fn().mockResolvedValue(raw) });

describe('the note when no companion is connected', () => {
  test('it names the screens of the flow and asks for screenshots of them', () => {
    const note = turn.startedNote(
      {
        name: 'Anschlussakte',
        views: ['Netznutzungsverträge Suche', 'Marktmeldungen verwalten'],
      },
      { MaLo: '50412345678' },
      false
    );
    expect(note).toContain('Dein Companion ist gerade nicht mit diesem System verbunden');
    expect(note).toContain(
      'Schick mir Screenshots der Ansichten „Netznutzungsverträge Suche“, „Marktmeldungen verwalten“ für 50412345678'
    );
  });

  test('without known screens it still asks for screenshots', () => {
    expect(turn.startedNote({ name: 'DAR Herunterladen' }, {}, false)).toContain(
      'Schick mir Screenshots der Ansichten, die du dafür öffnen würdest'
    );
  });
});

describe('companion flows started from a case', () => {
  const previous = { ...process.env };
  beforeEach(() => {
    process.env.COMPANION_ENABLED = 'true';
    delete process.env.COMPANION_CASE_JOBS;
  });
  afterAll(() => {
    process.env = previous;
  });

  test('the chosen approved flow is queued with values taken from the case', async () => {
    const { ctx, calls } = context();
    const client = answer({
      run: true,
      flowId: flows[0].id,
      values: [{ input: 'MaLo', value: '50412345678' }],
      basis: 'Hol bitte die Anschlussakte',
    });
    const result = await turn.requestCompanionRun(
      ctx,
      {
        p,
        caseId: 'case-1',
        situation,
        caseState: null,
        envelope,
        documents: async () => ['Alt.pdf'],
      },
      client
    );
    expect(result.note).toBe(
      'Ich habe im Companion den Ablauf „Anschlussakte“ für 50412345678 gestartet; sobald er durchgelaufen ist, liegen seine Unterlagen in diesem Fall und ich melde mich hier.'
    );
    expect(calls).toEqual([
      {
        action: 'companion.createJob',
        params: expect.objectContaining({
          caseId: 'case-1',
          flowId: flows[0].id,
          values: { MaLo: '50412345678' },
          principal: p,
          delivery: expect.objectContaining({ channel: 'open-webui', conversationId: 'conv-1' }),
        }),
      },
    ]);
    const [schema, prompt, options] = client.generateStructured.mock.calls[0];
    expect(schema.properties.flowIds.items.enum).toEqual([flows[0].id]);
    const sent = JSON.parse(prompt);
    expect(sent.references).toEqual(['50412345678']);
    expect(sent.caseDocuments).toEqual(['Alt.pdf']);
    expect(options).toMatchObject({ phase: 'companion_job', tenantId: 't1' });
  });

  test('a value that is no reference of the case starts nothing', async () => {
    const { ctx, calls } = context();
    const result = await turn.requestCompanionRun(
      ctx,
      {
        p,
        caseId: 'case-1',
        situation,
        envelope,
      },
      answer({
        run: true,
        flowId: flows[0].id,
        values: [{ input: 'MaLo', value: '50499999999' }],
        basis: 'x',
      })
    );
    expect(result).toEqual({ note: '' });
    expect(calls).toEqual([]);
  });

  test('without approved flows, without the switch or without a case no model call is made', async () => {
    const client = answer({ run: false, flowId: '', values: [], basis: '' });
    const none = context({ available: [] });
    expect(
      await turn.requestCompanionRun(none.ctx, { p, caseId: 'c', situation, envelope }, client)
    ).toEqual({ note: '' });
    process.env.COMPANION_CASE_JOBS = 'off';
    const off = context();
    expect(
      await turn.requestCompanionRun(off.ctx, { p, caseId: 'c', situation, envelope }, client)
    ).toEqual({ note: '' });
    delete process.env.COMPANION_CASE_JOBS;
    expect(
      await turn.requestCompanionRun(
        context().ctx,
        { p, caseId: null, situation, envelope },
        client
      )
    ).toEqual({ note: '' });
    // A flow needing a value, but the case names no reference.
    expect(
      await turn.requestCompanionRun(
        context().ctx,
        { p, caseId: 'c', situation: { identifiers: [] }, envelope },
        client
      )
    ).toEqual({ note: '' });
    expect(client.generateStructured).not.toHaveBeenCalled();
  });

  test('the model may decide against a run; a repeated request is named, not queued again', async () => {
    const { ctx, calls } = context();
    expect(
      await turn.requestCompanionRun(
        ctx,
        { p, caseId: 'c', situation, envelope },
        answer({ run: false, flowId: '', values: [], basis: '' })
      )
    ).toEqual({ note: '' });
    expect(calls).toEqual([]);
    const repeated = context({
      createJob: () => ({ created: false, reason: 'duplicate', job: {} }),
    });
    const result = await turn.requestCompanionRun(
      repeated.ctx,
      { p, caseId: 'c', situation, envelope },
      answer({
        run: true,
        flowId: flows[0].id,
        values: [{ input: 'MaLo', value: '50412345678' }],
        basis: 'x',
      })
    );
    expect(result.note).toMatch(/läuft bereits oder ist gerade gelaufen/);
  });

  test('masked or sensitive values never count as references', () => {
    expect(
      turn.caseReferences(
        {
          identifiers: [
            { kind: 'MaLo', value: '[MASKED-1]' },
            { kind: 'MaLo', value: '504' },
          ],
        },
        { identifiers: [{ observedValue: 'DE0001' }] }
      )
    ).toEqual(['504', 'DE0001']);
  });
});

describe('several flows for one request run as one job group', () => {
  const previous = { ...process.env };
  const both = [
    flows[0],
    {
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Aufgaben einer MaLo',
      description: 'Lädt die offenen Aufgaben einer MaLo herunter.',
      inputs: ['MaLo'],
      connectionKey: 'rds / ||App',
      views: ['Aufgaben'],
    },
  ];
  beforeEach(() => {
    process.env.COMPANION_ENABLED = 'true';
  });
  afterAll(() => {
    process.env = previous;
  });
  const raw = (flowIds, value = '50412345678') => ({
    run: true,
    flowIds,
    values: [{ input: 'MaLo', value }],
    label: 'die Anschlussakte zur MaLo 50412345678',
    basis: 'Hol bitte die Anschlussakte',
  });

  test('both jobs share one group, in the chosen order, with one start note', async () => {
    const { ctx, calls } = context({ available: both });
    const result = await turn.requestCompanionRun(
      ctx,
      { p, caseId: 'case-1', situation, envelope },
      answer(raw([both[0].id, both[1].id]))
    );
    expect(calls.map((call) => call.params.flowId)).toEqual([both[0].id, both[1].id]);
    const groups = calls.map((call) => call.params.group);
    expect(groups.map((group) => group.index)).toEqual([0, 1]);
    expect(new Set(groups.map((group) => group.id)).size).toBe(1);
    expect(groups[0]).toMatchObject({ size: 2, label: 'die Anschlussakte zur MaLo' });
    expect(JSON.stringify(groups)).not.toMatch(/50412345678/);
    expect(calls.every((call) => call.params.values.MaLo === '50412345678')).toBe(true);
    expect(result.note).toBe(
      'Ich hole die Anschlussakte zur MaLo. Ich habe im Companion die Abläufe „Anschlussakte“ und „Aufgaben einer MaLo“ für 50412345678 gestartet; sobald sie durchgelaufen sind, liegen ihre Unterlagen in diesem Fall und ich melde mich hier mit einem Ergebnis.'
    );
    expect(result.jobs).toHaveLength(2);
  });

  test('without a connected companion the screenshot request covers the screens of all flows', async () => {
    const { ctx } = context({
      available: [{ ...both[0], views: ['Verträge'] }, both[1]],
      createJob: () => ({ created: true, job: {}, companionConnected: false }),
    });
    const result = await turn.requestCompanionRun(
      ctx,
      { p, caseId: 'case-1', situation, envelope },
      answer(raw([both[0].id, both[1].id]))
    );
    expect(result.note).toContain('laufen die Abläufe an');
    expect(result.note).toContain('Schick mir Screenshots der Ansichten „Verträge“, „Aufgaben“');
  });

  test('a group with one invalid value starts nothing; a single flow carries no group', async () => {
    const invalid = context({ available: both });
    const none = await turn.requestCompanionRun(
      invalid.ctx,
      { p, caseId: 'case-1', situation, envelope },
      answer({ ...raw([both[0].id, both[1].id]), values: [{ input: 'MaLo', value: 'x' }] })
    );
    expect(none).toEqual({ note: '' });
    expect(invalid.calls).toEqual([]);
    const single = context({ available: both });
    await turn.requestCompanionRun(
      single.ctx,
      { p, caseId: 'case-1', situation, envelope },
      answer(raw([both[1].id]))
    );
    expect(single.calls).toHaveLength(1);
    expect(single.calls[0].params.group).toBeUndefined();
  });
});

describe('a request without a case can still need a flow', () => {
  const previous = { ...process.env };
  beforeEach(() => {
    process.env.COMPANION_ENABLED = 'true';
    delete process.env.COMPANION_CASE_JOBS;
  });
  afterAll(() => {
    process.env = previous;
  });
  const chose = {
    run: true,
    flowIds: [flows[0].id],
    values: [{ input: 'MaLo', value: '50412345678' }],
    label: 'die Anschlussakte',
    basis: 'Hol bitte die Anschlussakte',
  };

  test('the model decides from the request and its references, before any case exists', async () => {
    const { ctx, calls } = context();
    const client = answer(chose);
    const decided = await turn.decideCaseFreeRun(ctx, { p, situation, envelope }, client);
    expect(decided.runs).toEqual([{ flow: flows[0], values: { MaLo: '50412345678' } }]);
    expect(JSON.parse(client.generateStructured.mock.calls[0][1]).caseDocuments).toEqual([]);
    // Deciding queues nothing; the job follows once the case is open.
    expect(calls).toEqual([]);

    const again = answer(chose);
    const result = await turn.requestCompanionRun(
      ctx,
      { p, caseId: 'case-new', situation, caseState: null, envelope, decided },
      again
    );
    expect(again.generateStructured).not.toHaveBeenCalled();
    expect(calls).toEqual([
      {
        action: 'companion.createJob',
        params: expect.objectContaining({ caseId: 'case-new', values: { MaLo: '50412345678' } }),
      },
    ]);
    expect(result.started).toEqual(['Anschlussakte']);
  });

  test('a knowledge question, a missing reference or a closed switch decides no run', async () => {
    const declined = answer({ run: false, flowIds: [], values: [], label: '', basis: '' });
    expect(await turn.decideCaseFreeRun(context().ctx, { p, situation, envelope }, declined)).toBe(
      null
    );
    const unasked = answer(chose);
    expect(
      await turn.decideCaseFreeRun(
        context().ctx,
        { p, situation: { concern: 'Was ist eine Anschlussakte?', identifiers: [] }, envelope },
        unasked
      )
    ).toBe(null);
    process.env.COMPANION_CASE_JOBS = 'off';
    expect(await turn.decideCaseFreeRun(context().ctx, { p, situation, envelope }, unasked)).toBe(
      null
    );
    expect(unasked.generateStructured).not.toHaveBeenCalled();
  });
});

describe('flows started in this turn are marked for the answer', () => {
  const { withStartedFlows } = require('../src/workbench-system-map');
  const map = {
    systems: [
      {
        screens: [],
        steps: [],
        flows: [
          { name: 'Anschlussakte', runsByItself: true },
          { name: 'DAR Herunterladen', runsByItself: true },
        ],
      },
    ],
  };

  test('only the started flow carries startedNow; without a start the map stays as it is', () => {
    const marked = withStartedFlows(map, ['Anschlussakte']);
    expect(marked.systems[0].flows).toEqual([
      { name: 'Anschlussakte', runsByItself: true, startedNow: true },
      { name: 'DAR Herunterladen', runsByItself: true },
    ]);
    expect(withStartedFlows(map, undefined)).toBe(map);
    expect(withStartedFlows(null, ['Anschlussakte'])).toBe(null);
  });
});

describe('the decision knows which flows already delivered into the case', () => {
  const previous = { ...process.env };
  beforeEach(() => {
    process.env.COMPANION_ENABLED = 'true';
    delete process.env.COMPANION_CASE_JOBS;
  });
  afterAll(() => {
    process.env = previous;
  });

  test('done runs of this case reach the model with their files; others do not', async () => {
    const lookups = [];
    const ctx = {
      broker: {
        getLocalService: () => ({
          automatableFlows: async () => flows,
          async findDocs(tenantId, type, connectionKey, selector) {
            lookups.push({ tenantId, type, selector });
            return [
              {
                caseId: 'case-1',
                status: 'done',
                flowName: 'Anschlussakte',
                finishedAt: '2026-12-29T09:20:00Z',
                files: [
                  { name: 'NNV.xlsx', accepted: true },
                  { name: 'tool.exe', accepted: false },
                ],
              },
              { caseId: 'case-1', status: 'failed', flowName: 'Anschlussakte', files: [] },
              { caseId: 'case-2', status: 'done', flowName: 'Anschlussakte', files: [] },
            ];
          },
        }),
      },
      call: jest.fn(),
    };
    const client = answer({ run: false, flowIds: [], values: [], label: '', basis: '' });
    await turn.requestCompanionRun(
      ctx,
      { p, caseId: 'case-1', situation, caseState: null, envelope },
      client
    );
    expect(lookups).toEqual([
      { tenantId: 't1', type: 'companion_job', selector: { caseId: 'case-1' } },
    ]);
    const sent = JSON.parse(client.generateStructured.mock.calls[0][1]);
    expect(sent.caseRuns).toEqual([
      { flow: 'Anschlussakte', finishedAt: '2026-12-29T09:20:00Z', files: ['NNV.xlsx'] },
    ]);
    expect(sent.instruction).toContain('caseRuns');
    expect(ctx.call).not.toHaveBeenCalled();
  });
});
