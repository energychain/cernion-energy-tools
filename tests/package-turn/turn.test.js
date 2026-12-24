'use strict';

// The generic package turn with the first package, and the packages service around it: setup,
// chat, cases and expertise per user and conversation, the OpenAI-compatible completion.
// Ported from the former Lotse tests; scenarios unchanged.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ServiceBroker } = require('moleculer');

jest.mock('../../src/llm-client', () => ({
  generateStructured: jest.fn(),
  generateText: jest.fn(),
}));

const llm = require('../../src/llm-client');
const { loadPackage } = require('../../src/case-packages/contract');
const { createPackageRuntime } = require('../../src/case-packages/runtime');
const { runPackageTurn } = require('../../src/package-turn/turn');
const { packageCompletion } = require('../../src/package-turn/completion');
const { understandingSchema } = require('../../src/package-turn/understanding');
const Packages = require('../../services/packages.service');

const PACKAGE_ID = 'netz-anschluss-begleiten';
const runtime = createPackageRuntime(
  loadPackage(path.join(__dirname, '..', '..', 'packages', PACKAGE_ID))
);

const understood = (facts, expertise = {}, extra = {}) => ({
  facts,
  contradictions: [],
  coreQuestion: 'Was fehlt noch?',
  expertise: {
    substance: 0.8,
    precision: 0.2,
    completeness: 0.3,
    judgement: 0.1,
    preference: 'unchanged',
    ...expertise,
  },
  ...extra,
});

function memoryStore() {
  const data = {};
  return {
    data,
    loadCase: async () => data.case || null,
    saveCase: async (state) => {
      data.case = state;
    },
    loadExpertise: async () => data.expertise || null,
    saveExpertise: async (state) => {
      data.expertise = state;
    },
  };
}

describe('runPackageTurn', () => {
  beforeEach(() => jest.resetAllMocks());

  it('builds the understanding schema from the case type facts', () => {
    const schema = understandingSchema(runtime.casetype('netzanschlussbegehren'));
    expect(schema.properties.facts.properties.vorhaben.items.enum).toContain('balkon_pv');
    expect(schema.properties.facts.properties.einspeisung.enum).toContain('voll');
    expect(schema.properties.facts.properties.pvLeistungKwp).toMatchObject({ type: 'number' });
  });

  it('runs a junior turn: explains, keeps the case and appends the deterministic status', async () => {
    llm.generateStructured.mockResolvedValue(
      understood({ vorhaben: ['pv', 'speicher'], pvLeistungKwp: 9.8, hausanschlussVorhanden: true })
    );
    llm.generateText.mockResolvedValue('Gern, gehen wir das Schritt für Schritt durch.');
    const store = memoryStore();
    const search = jest.fn().mockResolvedValue([
      {
        title: 'TAB-Beiblatt',
        content: 'Anmeldung über das Netzkundenportal.',
        citationId: 'cit_1',
      },
    ]);
    const result = await runPackageTurn(
      { message: 'Kunde will 9,8 kWp PV mit Speicher, Hausanschluss ist da.' },
      {
        runtime,
        llm,
        store,
        searchKnowledge: search,
        setup: { tenantName: 'SW Muster' },
        today: '2027-01-05',
      }
    );
    expect(search).toHaveBeenCalledWith(
      'Kunde will 9,8 kWp PV mit Speicher, Hausanschluss ist da.\n(Netzanschlussbegehren)'
    );
    expect(llm.generateStructured.mock.calls[0][2]).toMatchObject({
      phase: 'package_understanding',
    });
    const prompt = llm.generateText.mock.calls[0][0];
    expect(prompt).toMatch(/Erkläre jeden Fachbegriff/);
    expect(prompt).toMatch(/Heute: 2027-01-05\. Stadtwerk: SW Muster\./);
    expect(prompt).toMatch(/TAB-Beiblatt/);
    expect(result.content).toMatch(/^Gern, gehen wir/);
    expect(result.content).toMatch(/\*\*Prüfliste Netzanschlussbegehren\*\*/);
    expect(result.content).toMatch(/Quellen aus den Unterlagen des Stadtwerks: \[TAB-Beiblatt\]/);
    expect(result.metadata).toMatchObject({
      package: PACKAGE_ID,
      level: 'junior',
      knowledgeCitations: ['cit_1'],
    });
    expect(store.data.case.facts).toMatchObject({ pvLeistungKwp: 9.8 });
    expect(store.data.case.facts.widersprueche).toBeUndefined();
    expect(store.data.expertise.turns).toBe(1);
  });

  it('flags a changed value, renders critical findings and the handover even if the answer fails', async () => {
    llm.generateStructured.mockResolvedValue(
      understood({ pvLeistungKwp: 45, bereitsInBetrieb: true })
    );
    llm.generateText.mockRejectedValue(new Error('provider down'));
    const store = memoryStore();
    store.data.case = {
      facts: { vorhaben: ['pv'], pvLeistungKwp: 9.8 },
      contradictions: [],
      turns: [],
    };
    const result = await runPackageTurn(
      { message: 'Korrektur: es sind 45 kWp, und die Anlage läuft schon.' },
      { runtime, llm, store, today: '2027-01-05' }
    );
    expect(result.content).toMatch(/Ich konnte die Antwort gerade nicht ausformulieren/);
    expect(result.content).toMatch(/⛔ Anmeldung vor Inbetriebnahme/);
    expect(result.content).toMatch(/Regel noch nicht fachlich abgenommen/);
    expect(result.content).toMatch(/Übergabenotiz an: Netzplanung, Netzbetrieb \/ Messwesen/);
    expect(result.content).toMatch(/PV-Leistung zuerst 9.8 kWp, jetzt 45 kWp – welche gilt\?/);
    expect(result.metadata.handovers.map((h) => h.id)).toEqual([
      'leistung_ueber_schwelle',
      'betrieb_ohne_anmeldung',
    ]);
    expect(result.metadata.contradictions).toBe(1);
  });

  it('keeps tenant contradictions with the case and maps the answer preference', async () => {
    llm.generateStructured.mockResolvedValue(
      understood(
        { vorhaben: ['pv'] },
        { preference: 'more_explanation' },
        { contradictions: [{ text: 'Zwei Anmeldewege [A] [B]', source: 'tenant' }] }
      )
    );
    llm.generateText.mockResolvedValue('Ok.');
    const store = memoryStore();
    store.data.expertise = { score: 0.9, level: 'experte', turns: 5 };
    const result = await runPackageTurn({ message: 'Wie melde ich an?' }, { runtime, llm, store });
    expect(store.data.case.contradictions).toEqual([
      { text: 'Zwei Anmeldewege [A] [B]', source: 'tenant' },
    ]);
    expect(result.metadata.style).toBe('junior');
  });

  it('switches to the expert style after expert turns', async () => {
    const store = memoryStore();
    store.data.expertise = { score: 0.8, level: 'experte', turns: 4 };
    llm.generateStructured.mockResolvedValue(
      understood({ vorhaben: ['pv'] }, { precision: 0.9, completeness: 0.9, judgement: 0.9 })
    );
    llm.generateText.mockResolvedValue('Offen: Wechselrichter, Einspeiseart.');
    const result = await runPackageTurn(
      { message: 'PV 9,8 kWp, ÜE, NVP?' },
      { runtime, llm, store }
    );
    expect(llm.generateText.mock.calls[0][0]).toMatch(/Keine Grundlagenerklärungen/);
    expect(result.metadata.style).toBe('experte');
  });
});

describe('packages service conversation', () => {
  let broker;
  let dir;
  const admin = { authUser: { tenantId: 't1', userId: 'admin', roles: ['ROLE_TENANT_ADMIN'] } };
  const clerk = (userId, tenantId = 't1') => ({
    authUser: { tenantId, userId, roles: ['ROLE_NETZ_KUNDENSERVICE'] },
  });
  const platform = { authUser: { tenantId: 'p', userId: 'root', roles: ['ROLE_ADMIN'] } };

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'package-chat-'));
    broker = new ServiceBroker({ logger: false });
    broker.createService({ ...Packages, settings: { ...Packages.settings, dbPath: dir } });
    await broker.start();
  });

  afterAll(async () => {
    await broker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    jest.resetAllMocks();
    llm.generateStructured.mockResolvedValue(understood({ vorhaben: ['pv'] }));
    llm.generateText.mockResolvedValue('Antwort.');
  });

  const chat = (params, meta) =>
    broker.call('packages.chat', { packageId: PACKAGE_ID, ...params }, { meta });

  it('is off until the tenant administration enables it', async () => {
    await expect(
      broker.call('packages.setupEnabled', { tenantId: 't1', packageId: PACKAGE_ID })
    ).resolves.toEqual({ enabled: false });
    await expect(chat({ message: 'Hallo' }, clerk('u1'))).rejects.toMatchObject({
      code: 403,
      type: 'PACKAGE_NOT_ENABLED',
    });
  });

  it('lets only the tenant administration set the setup, for its own tenant', async () => {
    await expect(
      broker.call(
        'packages.setupPut',
        { packageId: PACKAGE_ID, enabled: true },
        { meta: clerk('u1') }
      )
    ).rejects.toMatchObject({ code: 403 });
    await expect(
      broker.call(
        'packages.setupPut',
        { packageId: PACKAGE_ID, params: { smallPlantKw: 5 } },
        { meta: admin }
      )
    ).rejects.toMatchObject({ code: 422, type: 'PACKAGE_SETUP_INVALID' });
    const setup = await broker.call(
      'packages.setupPut',
      { packageId: PACKAGE_ID, enabled: true, tenantName: 'SW Muster', tenantId: 'other' },
      { meta: admin }
    );
    expect(setup).toMatchObject({ enabled: true, tenantName: 'SW Muster', configured: true });
    await expect(
      broker.call('packages.setupEnabled', { tenantId: 't1', packageId: PACKAGE_ID })
    ).resolves.toEqual({ enabled: true });
    await expect(
      broker.call('packages.setupEnabled', { tenantId: 'other', packageId: PACKAGE_ID })
    ).resolves.toEqual({ enabled: false });
    await expect(
      broker.call('packages.setupGet', { packageId: 'unknown' }, { meta: admin })
    ).rejects.toMatchObject({ code: 404 });
  });

  it('keeps cases and levels per user and conversation', async () => {
    llm.generateStructured.mockResolvedValueOnce(
      understood(
        { vorhaben: ['pv'], pvLeistungKwp: 9.8 },
        { precision: 1, completeness: 1, judgement: 1 }
      )
    );
    await chat({ message: 'PV 9,8 kWp', conversationId: 'c1' }, clerk('u1'));
    const second = await chat({ message: 'Was brauche ich?', conversationId: 'c1' }, clerk('u2'));
    // u2 starts with an empty case: the PV size of u1 is not known there.
    expect(second.content).not.toMatch(/☑ PV-Modulleistung/);
    const me = (user) =>
      broker.call('packages.meGet', { packageId: PACKAGE_ID }, { meta: clerk(user) });
    expect((await me('u1')).turns).toBe(1);
    expect(await me('u1')).not.toHaveProperty('score');
    expect((await me('u2')).turns).toBe(1);
    await broker.call('packages.meReset', { packageId: PACKAGE_ID }, { meta: clerk('u1') });
    await expect(me('u1')).resolves.toMatchObject({ level: 'junior', turns: 0 });
  });

  it('refuses the chat when the tenant assignment excludes the package', async () => {
    await broker.call(
      'packages.assignmentPut',
      { tenantId: 't1', packages: [] },
      { meta: platform }
    );
    await expect(chat({ message: 'Hallo' }, clerk('u1'))).rejects.toMatchObject({
      code: 403,
      type: 'PACKAGE_NOT_ASSIGNED',
    });
    await broker.call('packages.assignmentDelete', { tenantId: 't1' }, { meta: platform });
  });

  it('lists triggers only for assigned and enabled packages', async () => {
    const triggers = (tenantId) => broker.call('packages.triggers', { tenantId });
    // t1 enabled the package in an earlier test; t-new did not.
    await expect(triggers('t-new')).resolves.toEqual([]);
    const list = await triggers('t1');
    expect(list).toEqual([
      expect.objectContaining({
        packageId: PACKAGE_ID,
        modelId: 'cernion-netzanschluss-lotse',
        id: 'anmeldung_anlage',
        casetype: 'netzanschlussbegehren',
        casetypeLabel: expect.any(String),
        description: expect.stringMatching(/\S/),
      }),
    ]);
    await broker.call(
      'packages.assignmentPut',
      { tenantId: 't1', packages: [] },
      { meta: platform }
    );
    await expect(triggers('t1')).resolves.toEqual([]);
    await broker.call('packages.assignmentDelete', { tenantId: 't1' }, { meta: platform });
  });

  it('starts a case for a resolved principal with the same checks', async () => {
    const result = await broker.call('packages.chatFor', {
      packageId: PACKAGE_ID,
      tenantId: 't1',
      actorId: 'u5',
      conversationId: 'c5',
      message: 'PV-Anlage 8 kWp anmelden',
    });
    expect(result).toMatchObject({ tenantId: 't1', metadata: { package: PACKAGE_ID } });
    expect(
      (await broker.call('packages.meGet', { packageId: PACKAGE_ID }, { meta: clerk('u5') })).turns
    ).toBe(1);
    await expect(
      broker.call('packages.chatFor', {
        packageId: PACKAGE_ID,
        tenantId: 't-new',
        actorId: 'u5',
        message: 'Hallo',
      })
    ).rejects.toMatchObject({ code: 403, type: 'PACKAGE_NOT_ENABLED' });
  });

  it('answers through the OpenAI-compatible completion shape', async () => {
    const ctx = { call: (action, params) => broker.call(action, params, { meta: clerk('u3') }) };
    const completion = await packageCompletion(
      ctx,
      { packageId: PACKAGE_ID, modelId: 'cernion-netzanschluss-lotse' },
      [
        { role: 'user', content: 'Erste Frage' },
        { role: 'assistant', content: 'Erste Antwort' },
        { role: 'user', content: 'PV auf dem Dach' },
      ],
      { conversationId: 'c9' }
    );
    expect(completion).toMatchObject({
      object: 'chat.completion',
      model: 'cernion-netzanschluss-lotse',
      cernion: { sourceAction: 'packages.chat', package: PACKAGE_ID, tenantId: 't1' },
    });
    expect(completion.choices[0].message.content).toMatch(/^Antwort\./);
    const prompt = llm.generateStructured.mock.calls[0][1];
    expect(JSON.parse(prompt).recentMessages).toEqual([
      { role: 'user', content: 'Erste Frage' },
      { role: 'assistant', content: 'Erste Antwort' },
    ]);
  });
});
