'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ServiceBroker } = require('moleculer');

jest.mock('../../src/llm-client', () => ({
  generateStructured: jest.fn(),
  generateText: jest.fn(),
}));

const llm = require('../../src/llm-client');
const { runLotseTurn } = require('../../src/lotse/turn');
const { lotseCompletion } = require('../../src/lotse/completion');

const understood = (facts, expertise = {}, extra = {}) => ({
  facts,
  widersprueche: [],
  kernfrage: 'Was fehlt noch?',
  expertise: {
    substance: 0.8,
    precision: 0.2,
    completeness: 0.3,
    judgement: 0.1,
    preference: 'unveraendert',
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

describe('runLotseTurn', () => {
  beforeEach(() => jest.resetAllMocks());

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
    const result = await runLotseTurn(
      { message: 'Kunde will 9,8 kWp PV mit Speicher, Hausanschluss ist da.' },
      {
        llm,
        store,
        searchKnowledge: search,
        profile: { stadtwerkName: 'SW Muster' },
        today: '2027-01-05',
      }
    );
    expect(search).toHaveBeenCalledWith(
      'Kunde will 9,8 kWp PV mit Speicher, Hausanschluss ist da.\n(Netzanschlussbegehren)'
    );
    const prompt = llm.generateText.mock.calls[0][0];
    expect(prompt).toMatch(/Erkläre jeden Fachbegriff/);
    expect(prompt).toMatch(/TAB-Beiblatt/);
    expect(result.content).toMatch(/^Gern, gehen wir/);
    expect(result.content).toMatch(/\*\*Prüfliste Netzanschlussbegehren\*\*/);
    expect(result.content).toMatch(/Quellen aus den Unterlagen des Stadtwerks: \[TAB-Beiblatt\]/);
    expect(result.metadata).toMatchObject({ level: 'junior', knowledgeCitations: ['cit_1'] });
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
    const result = await runLotseTurn(
      { message: 'Korrektur: es sind 45 kWp, und die Anlage läuft schon.' },
      { llm, store, today: '2027-01-05' }
    );
    expect(result.content).toMatch(/Ich konnte die Antwort gerade nicht ausformulieren/);
    expect(result.content).toMatch(/⛔ Anmeldung vor Inbetriebnahme/);
    expect(result.content).toMatch(/Regel noch nicht fachlich abgenommen/);
    expect(result.content).toMatch(/Übergabenotiz an: Netzplanung, Netzbetrieb \/ Messwesen/);
    expect(result.metadata.handovers.map((h) => h.id)).toEqual([
      'leistung_ueber_schwelle',
      'betrieb_ohne_anmeldung',
    ]);
    expect(result.metadata.contradictions).toBe(1);
  });

  it('switches to the expert style after expert turns', async () => {
    const store = memoryStore();
    store.data.expertise = { score: 0.8, level: 'experte', turns: 4 };
    llm.generateStructured.mockResolvedValue(
      understood({ vorhaben: ['pv'] }, { precision: 0.9, completeness: 0.9, judgement: 0.9 })
    );
    llm.generateText.mockResolvedValue('Offen: Wechselrichter, Einspeiseart.');
    const result = await runLotseTurn({ message: 'PV 9,8 kWp, ÜE, NVP?' }, { llm, store });
    expect(llm.generateText.mock.calls[0][0]).toMatch(/Keine Grundlagenerklärungen/);
    expect(result.metadata.style).toBe('experte');
  });
});

describe('lotse service', () => {
  let broker;
  let dir;
  const admin = { authUser: { tenantId: 't1', userId: 'admin', roles: ['ROLE_TENANT_ADMIN'] } };
  const clerk = (userId, tenantId = 't1') => ({
    authUser: { tenantId, userId, roles: ['ROLE_NETZ_KUNDENSERVICE'] },
  });

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lotse-'));
    process.env.LOTSE_DB_PATH = dir;
    broker = new ServiceBroker({ logger: false });
    broker.createService(require('../../services/lotse.service'));
    await broker.start();
  });

  afterAll(async () => {
    await broker.stop();
    delete process.env.LOTSE_DB_PATH;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    jest.resetAllMocks();
    llm.generateStructured.mockResolvedValue(understood({ vorhaben: ['pv'] }));
    llm.generateText.mockResolvedValue('Antwort.');
  });

  it('is off until the tenant administration enables it', async () => {
    await expect(broker.call('lotse.enabled', { tenantId: 't1' })).resolves.toEqual({
      enabled: false,
    });
    await expect(
      broker.call('lotse.chat', { message: 'Hallo' }, { meta: clerk('u1') })
    ).rejects.toMatchObject({ code: 403, type: 'LOTSE_FORBIDDEN' });
  });

  it('lets only the tenant administration set the profile', async () => {
    await expect(
      broker.call('lotse.profilePut', { enabled: true }, { meta: clerk('u1') })
    ).rejects.toMatchObject({ code: 403 });
    const profile = await broker.call(
      'lotse.profilePut',
      { enabled: true, stadtwerkName: 'SW Muster', tenantId: 'other' },
      { meta: admin }
    );
    expect(profile).toMatchObject({ enabled: true, stadtwerkName: 'SW Muster', configured: true });
    await expect(broker.call('lotse.enabled', { tenantId: 't1' })).resolves.toEqual({
      enabled: true,
    });
    await expect(broker.call('lotse.enabled', { tenantId: 'other' })).resolves.toEqual({
      enabled: false,
    });
  });

  it('keeps cases and levels per employee and conversation', async () => {
    llm.generateStructured.mockResolvedValueOnce(
      understood(
        { vorhaben: ['pv'], pvLeistungKwp: 9.8 },
        { precision: 1, completeness: 1, judgement: 1 }
      )
    );
    await broker.call(
      'lotse.chat',
      { message: 'PV 9,8 kWp', conversationId: 'c1' },
      { meta: clerk('u1') }
    );
    const second = await broker.call(
      'lotse.chat',
      { message: 'Was brauche ich?', conversationId: 'c1' },
      { meta: clerk('u2') }
    );
    // u2 starts with an empty case: the PV size of u1 is not known there.
    expect(second.content).not.toMatch(/☑ PV-Modulleistung/);
    const own = await broker.call('lotse.meGet', {}, { meta: clerk('u1') });
    const other = await broker.call('lotse.meGet', {}, { meta: clerk('u2') });
    expect(own.turns).toBe(1);
    expect(other.turns).toBe(1);
    expect(own).not.toHaveProperty('score');
    await broker.call('lotse.meReset', {}, { meta: clerk('u1') });
    await expect(broker.call('lotse.meGet', {}, { meta: clerk('u1') })).resolves.toMatchObject({
      level: 'junior',
      turns: 0,
    });
  });

  it('answers through the OpenAI-compatible completion shape', async () => {
    const ctx = {
      call: (action, params) => broker.call(action, params, { meta: clerk('u3') }),
    };
    const completion = await lotseCompletion(
      ctx,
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
      cernion: { sourceAction: 'lotse.chat', tenantId: 't1' },
    });
    expect(completion.choices[0].message.content).toMatch(/^Antwort\./);
    const prompt = llm.generateStructured.mock.calls[0][1];
    expect(JSON.parse(prompt).recentMessages).toEqual([
      { role: 'user', content: 'Erste Frage' },
      { role: 'assistant', content: 'Erste Antwort' },
    ]);
  });
});
