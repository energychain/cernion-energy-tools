'use strict';

const path = require('path');
const os = require('os');
const { ServiceBroker } = require('moleculer');

process.env.COMPANION_DB_PATH = path.join(os.tmpdir(), `cernion-companion-screen-${Date.now()}`);

const CompanionService = require('../../services/companion.service');
const catalog = require('../../src/companion/catalog');
const systemMapModule = require('../../src/workbench-system-map');
const screenAnswer = require('../../src/workbench-screen-answer');

const TENANT = 'tenant-screen';
const CONN = 'rds.example.test / ||Fallbearbeitung';
const PERSON = 'person-1';
const IMAGE = {
  mimeType: 'image/png',
  contentBase64: Buffer.from('x'.repeat(64)).toString('base64'),
};
const authed = (roles = ['ROLE_CASE_WORKER'], userId = PERSON) => ({
  meta: { tenantId: TENANT, authUser: { userId, tenantId: TENANT, roles } },
});

describe('companion screen turn into a case', () => {
  const broker = new ServiceBroker({ logger: false });
  const stored = [];
  const linked = [];
  const turns = [];
  const enqueued = [];
  let nextAnswer = null;
  // The person's own chat mapping (the case's Open WebUI chat).
  let mapping = null;
  broker.createService(CompanionService);
  broker.createService({
    name: 'files',
    methods: {
      async storeFile(ctx, p, input) {
        stored.push({ p, input });
        // A picture stored before keeps its first name and type.
        return {
          fileId: 'b'.repeat(64),
          hash: 'b'.repeat(64),
          name: 'Bildschirm früher.png',
          mimeType: 'image/png',
          size: 48,
        };
      },
    },
  });
  broker.createService({
    name: 'workbench',
    created() {
      this.store = {
        existingDisplayRef: async ({ caseId }) => (caseId === 'case-1' ? 'F-1' : null),
        getUserMapping: async ({ externalOrgId, externalUserId }) =>
          externalOrgId === 'org-1' && externalUserId === 'owui-user-1' ? mapping : null,
        conversationsDb: {
          find: async () => ({
            docs: [
              {
                type: 'workbench_conversation',
                tenantId: TENANT,
                cetCaseId: 'case-1',
                client: 'open-webui',
                externalConversationId: 'owui-conv-1',
                openWebuiOrgId: 'org-1',
                openWebuiUserId: 'owui-user-1',
                updatedAt: '2026-12-31T09:00:00Z',
              },
            ],
          }),
        },
      };
    },
    actions: {
      'conversations.linkCase'(ctx) {
        linked.push(ctx.params);
        return { linked: true };
      },
      chat(ctx) {
        turns.push({
          params: ctx.params,
          screen: ctx.meta.companionScreen,
          roles: ctx.meta.authUser.roles,
        });
        return {
          responseText:
            nextAnswer || 'Die Ansicht zeigt drei offene Aufgaben. Nächster Schritt: „Suchen“.',
        };
      },
    },
  });
  broker.createService({
    name: 'domain-router',
    methods: {
      async loadCase(p, id) {
        const states = [
          { cetCaseId: 'case-1', tenantId: TENANT, actorId: PERSON },
          { cetCaseId: 'case-2', tenantId: TENANT, actorId: 'colleague' },
        ];
        const state = states.find((s) => s.cetCaseId === id && s.tenantId === p.tenantId);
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
  const previous = process.env.COMPANION_ENABLED;

  beforeAll(async () => {
    process.env.COMPANION_ENABLED = 'true';
    await broker.start();
    await broker.getLocalService('companion').db.put({
      _id: catalog.maskId(TENANT, CONN, 'Aufgaben verwalten'),
      type: 'catalog_mask',
      tenantId: TENANT,
      connectionKey: CONN,
      title: 'Aufgaben verwalten',
      kind: 'list',
      criteria: [{ label: 'Status', input: 'select' }],
      buttons: ['Suchen', 'Erledigen'],
      columns: ['Aufgabe', 'Fällig'],
      features: [],
      summary: 'Offene Aufgaben je Bearbeiter',
      searchBy: [{ idKind: 'Aufgabe', field: 'Status', button: 'Suchen', resultColumns: [] }],
      routes: [{ via: 'menu', path: ['Aufgaben', 'Aufgaben verwalten'] }],
    });
  });

  afterAll(async () => {
    await broker.stop();
    if (previous === undefined) delete process.env.COMPANION_ENABLED;
    else process.env.COMPANION_ENABLED = previous;
  });

  beforeEach(() => {
    stored.length = 0;
    linked.length = 0;
    turns.length = 0;
    enqueued.length = 0;
  });

  const send = (params, auth = authed()) =>
    broker.call(
      'companion.screenTurn',
      { caseId: 'case-1', connectionKey: CONN, image: IMAGE, ...params },
      auth
    );

  it('runs one turn in the case with the picture and the view as the catalog knows it', async () => {
    const result = await send({
      question: 'Was mache ich hier als Nächstes?',
      requestId: '7f6c1b8e-3c55-4d6f-9a51-2a1f1b7a9c01',
      screen: {
        maskTitle: 'Aufgaben verwalten',
        buttons: [
          { label: 'Suchen', colour: 'blue', effect: 'reads' },
          { label: 'Erledigen', colour: 'green', effect: 'writes' },
          { label: 'Vorgang 12345678', colour: 'grey', effect: 'reads' },
        ],
      },
    });
    expect(stored).toHaveLength(1);
    expect(stored[0].input).toMatchObject({ channel: 'api', sourceRef: 'companion:screen' });
    expect(linked).toEqual([
      { client: 'api', conversationId: 'companion:case-1', caseId: 'case-1', overwrite: true },
    ]);
    expect(turns).toHaveLength(1);
    const { params, screen } = turns[0];
    expect(params).toMatchObject({
      channel: 'api',
      conversationId: 'companion:case-1',
      message: 'Was mache ich hier als Nächstes?',
    });
    expect(params.fileRefs).toEqual([
      {
        fileId: 'b'.repeat(64),
        hash: 'b'.repeat(64),
        name: 'Bildschirm früher.png',
        mimeType: 'image/png',
        size: 48,
      },
    ]);
    expect(screen).toMatchObject({
      title: 'Aufgaben verwalten',
      known: true,
      menuPath: ['Aufgaben', 'Aufgaben verwalten'],
      criteria: ['Status'],
      columns: ['Aufgabe', 'Fällig'],
      searchBy: [{ idKind: 'Aufgabe', field: 'Status', button: 'Suchen' }],
    });
    // A label carrying an identifier-like value never reaches the answer.
    expect(screen.buttons).toEqual([
      { label: 'Suchen', colour: 'blue', effect: 'reads' },
      { label: 'Erledigen', colour: 'green', effect: 'writes' },
    ]);
    expect(result).toMatchObject({
      caseId: 'case-1',
      caseRef: 'F-1',
      answer: expect.stringContaining('Nächster Schritt'),
      screen: { title: 'Aufgaben verwalten', known: true },
      mirrored: true,
    });
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({
      tenantId: TENANT,
      actorId: PERSON,
      conversationId: 'owui-conv-1',
      kind: 'companion_result',
      dedupKey: 'companion-screen:7f6c1b8e-3c55-4d6f-9a51-2a1f1b7a9c01',
    });
    expect(enqueued[0].text.startsWith('Zum Bildschirm „Aufgaben verwalten“: Was mache ich')).toBe(
      true
    );
  });

  it('asks the default question and passes an unknown view by its name only', async () => {
    await send({ screen: { maskTitle: 'Neue Ansicht' } });
    expect(turns[0].params.message).toMatch(/nächste Schritt/);
    expect(turns[0].screen).toMatchObject({ title: 'Neue Ansicht', known: false, buttons: [] });
  });

  it("refuses a token without an energy role when no own mapping has one, and others' cases", async () => {
    mapping = null;
    await expect(send({}, authed([]))).rejects.toMatchObject({ code: 403, type: 'ROLE_REQUIRED' });
    // A mapping of another person or tenant lends no roles.
    mapping = { cetTenantId: TENANT, cetActorId: 'someone-else', roles: ['ROLE_CASE_WORKER'] };
    await expect(send({}, authed([]))).rejects.toMatchObject({ code: 403, type: 'ROLE_REQUIRED' });
    mapping = { cetTenantId: 'other-tenant', cetActorId: PERSON, roles: ['ROLE_CASE_WORKER'] };
    await expect(send({}, authed([]))).rejects.toMatchObject({ code: 403, type: 'ROLE_REQUIRED' });
    mapping = { cetTenantId: TENANT, cetActorId: PERSON, roles: ['reader'] };
    await expect(send({}, authed([]))).rejects.toMatchObject({ code: 403, type: 'ROLE_REQUIRED' });
    mapping = null;
    await expect(send({ caseId: 'case-2' })).rejects.toMatchObject({ code: 404 });
    expect(turns).toHaveLength(0);
    expect(stored).toHaveLength(0);
  });

  it("lets a token without an energy role act with the roles of the person's own mapping", async () => {
    mapping = {
      cetTenantId: TENANT,
      cetActorId: PERSON,
      roles: ['ROLE_CASE_WORKER', 'reader'],
      sensitivityClearance: ['confidential'],
    };
    await send({}, authed([]));
    mapping = null;
    expect(turns).toHaveLength(1);
    expect(turns[0].roles).toEqual(['ROLE_CASE_WORKER']);
    expect(linked).toHaveLength(1);
  });

  it('clips the mirrored message to what the case chat takes', async () => {
    nextAnswer = 'x'.repeat(5000);
    const result = await send({});
    nextAnswer = null;
    expect(result.answer).toHaveLength(5000);
    expect(enqueued[0].text).toHaveLength(4000);
  });
});

describe('system map with the current screen', () => {
  afterEach(() => systemMapModule._cache.clear());

  it('adds the screen to the map and the screen rule only then', async () => {
    const ctx = { meta: { companionScreen: { title: 'Aufgaben verwalten', buttons: [] } } };
    const map = await systemMapModule.systemMap(ctx, 'tenant-x', { env: {} });
    expect(map).toEqual({ systems: [], currentScreen: ctx.meta.companionScreen });
    expect(systemMapModule.systemMapRule(map)).toContain(systemMapModule.SCREEN_RULE);
    // The screen form is a rule of its own (also for pasted pictures), not part of the map rule.
    expect(systemMapModule.systemMapRule(map)).not.toContain(screenAnswer.SCREEN_ANSWER_FORM);
    expect(systemMapModule.systemMapRule({ systems: [] })).toBe(systemMapModule.SYSTEM_MAP_RULE);
    expect(await systemMapModule.systemMap({ meta: {} }, 'tenant-x', { env: {} })).toBeNull();
  });
});

describe('screen answer form', () => {
  it('applies when the companion sent the screen or the turn brings a picture', () => {
    const { screenShown, SCREEN_ANSWER_FORM } = screenAnswer;
    expect(screenShown({ systemMap: { systems: [], currentScreen: { title: 'Liste' } } })).toBe(
      true
    );
    expect(screenShown({ documents: [{ reference: { mimeType: 'image/png' } }] })).toBe(true);
    expect(screenShown({ documents: [{ original: { mimeType: 'image/jpeg' } }] })).toBe(true);
    expect(screenShown({ documents: [{ reference: { mimeType: 'application/pdf' } }] })).toBe(
      false
    );
    expect(screenShown({ systemMap: { systems: [] }, documents: [] })).toBe(false);
    expect(screenShown()).toBe(false);
    expect(SCREEN_ANSWER_FORM).toMatch(/höchstens 120 Wörter/);
    expect(SCREEN_ANSWER_FORM).toMatch(/genau einer/);
    expect(SCREEN_ANSWER_FORM).toMatch(/Aus meiner Sicht erfüllt/);
  });
});
