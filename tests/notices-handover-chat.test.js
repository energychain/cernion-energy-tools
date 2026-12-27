'use strict';
jest.mock('../src/workbench-case-state', () => require('./helpers/workbench-case-state-stub'));
jest.mock('../src/llm-client', () => ({ generateStructured: jest.fn(), generateText: jest.fn() }));

// Mitdenken 2.2c in the chat: a HITL item redirected to a role the person holds is announced
// at that person's next ordinary chat turn, reached the way Open WebUI calls CET.

const fs = require('node:fs');
const path = require('node:path');
const { createCaseBroker } = require('./helpers/case-linking-broker');
const Notices = require('../services/shared-service-notices.service');
const TokenManager = require('../services/token-manager.service');
const Api = require('../services/api.service');
const OpenAI = require('../services/openai-compatible.service');
const { GOVERNANCE_MODEL } = require('../src/openai-models');
const { provisionToken } = require('../scripts/provision-token');
const { provisionMapping } = require('../scripts/provision-workbench-mapping');
const llm = require('../src/llm-client');
const { complete, validate } = require('./helpers/workbench-schema-stub');
const { TURN_SCOPED_FIELDS } = require('../src/workbench-turn-scope');

describe('handover notice in an ordinary Open WebUI chat turn', () => {
  let app, env, base, gateway;
  beforeEach(async () => {
    jest.clearAllMocks();
    env = { ...process.env };
    app = await createCaseBroker();
    Object.assign(process.env, {
      CERNION_SUPPORT_TOKEN: 'synthetic-bootstrap',
      CERNION_SUPPORT_TOKEN_INPUT: 'synthetic-bootstrap',
      CERNION_TENANT_REGISTRY_FILE: app.registry,
      CERNION_USER_REGISTRY_FILE: path.join(app.dir, 'users.json'),
      TOKEN_ROLE_AUDIT_FILE: path.join(app.dir, 'audit.jsonl'),
      RATE_QUOTA_DIR: path.join(app.dir, 'quotas'),
      HITL_DB_PATH: path.join(app.dir, 'hitl'),
      HITL_EXPIRY_CHECK_INTERVAL_MS: '1000000',
    });
    require('../src/rate-quota-store').resetForTests();
    fs.writeFileSync(app.registry, JSON.stringify([{ tenantId: 'public' }]));
    app.broker.createService({
      ...Notices,
      settings: { ...Notices.settings, dbPath: path.join(app.dir, 'notices') },
    });
    app.broker.createService({
      ...TokenManager,
      settings: {
        ...TokenManager.settings,
        storageFile: path.join(app.dir, 'tokens.json'),
        signalQueueFile: path.join(app.dir, 'signals.json'),
      },
    });
    app.broker.createService({ ...Api, settings: { ...Api.settings, port: 0 } });
    app.broker.createService(OpenAI);
    // The mixin reads HITL_DB_PATH once at require time: each test gets its own HITL store.
    const Hitl = require('../services/hitl.service');
    app.broker.createService({
      ...Hitl,
      settings: { ...Hitl.settings, dbPath: path.join(app.dir, 'hitl') },
    });
    llm.generateStructured.mockImplementation(async (schema, prompt) => {
      const input = JSON.parse(prompt);
      if (input.currentUserMessage)
        return validate(
          schema,
          complete(schema, {
            register: 'unchanged',
            concise: 'unchanged',
            questions: 'unchanged',
            roleStatement: { subject: 'none' },
          })
        );
      return {
        concern: 'Abschlag anpassen',
        situation: input.message,
        participants: [],
        identifiers: [],
        deadlines: [],
        hypotheses: [],
        missingInformation: [],
        requestedAction: { description: '', externalEffect: false, draftRequested: false },
        turnKind: 'knowledge',
        retrievalTerms: [],
        tenantMemory: {
          assertions: [],
          correction: { kind: 'none', basis: '', factId: '' },
          query: { requested: false, anchor: '', functionLabel: '' },
        },
      };
    });
    llm.generateText.mockResolvedValue(
      JSON.stringify({
        expectation: [],
        interpretation: [
          {
            text: 'Für die Anpassung braucht es den Zählerstand und den Verbrauch.',
            supported: 'model',
            completedAction: false,
            specific: false,
            evidenceIds: [],
          },
        ],
        nextSteps: [],
      })
    );
    await app.broker.start();
    const api = app.broker.getLocalService('api');
    for (const route of api.routes.filter((entry) => entry.opts.autoAliases))
      api.regenerateAutoAliases(route);
    base = `http://127.0.0.1:${api.server.address().port}`;
    gateway = (
      await provisionToken(
        {
          tenant: 'public',
          user: 'svc:synthetic',
          name: 'Synthetic gateway',
          gateway: true,
          client: 'open-webui',
          org: 'org-test',
        },
        app.broker
      )
    ).data;
    await provisionMapping(
      {
        tenant: 'public',
        client: 'open-webui',
        org: 'org-test',
        user: 'person-a',
        actor: 'person-a',
        roles: 'ROLE_USER,ROLE_MANAGEMENT_READ',
      },
      app.broker
    );
  });
  afterEach(async () => {
    await app.cleanup();
    jest.restoreAllMocks();
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
  });

  // Open WebUI 0.12 pops its own metadata and, for chats from its UI with native function
  // calling, declares its builtin tools (time, ask_user, knowledge browsing) although no tool is
  // installed. CET never runs caller tools on the governance model.
  const builtinTools = ['get_current_timestamp', 'calculate_timestamp', 'ask_user'].map((name) => ({
    type: 'function',
    function: { name, description: 'Synthetic builtin tool', parameters: { type: 'object' } },
  }));
  async function chat(message, chatId, { tools = builtinTools, stream = true } = {}) {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${gateway.token}`,
        'Content-Type': 'application/json',
        'X-OpenWebUI-User-Id': 'person-a',
        'X-OpenWebUI-Chat-Id': chatId,
      },
      body: JSON.stringify({
        model: GOVERNANCE_MODEL,
        stream,
        messages: [{ role: 'user', content: message }],
        ...(tools ? { tools } : {}),
      }),
    });
    if (!stream) {
      const body = await response.json();
      return { status: response.status, text: body.choices?.[0]?.message?.content || '' };
    }
    const frames = (await response.text())
      .split('\n\n')
      .filter((frame) => frame.startsWith('data: {'))
      .map((frame) => JSON.parse(frame.slice(6)));
    const text = frames.map((frame) => frame.choices?.[0]?.delta?.content || '').join('');
    return { status: response.status, text };
  }

  async function redirectedItem() {
    const lead = {
      meta: {
        tenantId: 'public',
        authUser: { tenantId: 'public', id: 'synthetic-lead', roles: ['ROLE_SYNTH_TEAM'] },
      },
    };
    const created = await app.broker.call(
      'hitl.create',
      {
        kind: 'decision-escalation',
        governance: true,
        responsibleRole: 'ROLE_SYNTH_TEAM',
        originService: 'synthetic',
        originAction: 'test',
        payload: {},
      },
      lead
    );
    await app.broker.call(
      'hitl.redirect',
      {
        id: created.item.id,
        reason: 'Freigabe der Abschlagsanpassung',
        toRole: 'ROLE_MANAGEMENT_READ',
      },
      lead
    );
    await app.broker.getLocalService('notices').settle();
    return created.item.id;
  }

  test.each([
    ['Open WebUI stream with builtin tools, conversation core', true, {}],
    ['Open WebUI stream with builtin tools', false, {}],
    ['plain JSON without tools, conversation core', true, { tools: null, stream: false }],
  ])('the next ordinary turn carries the handover once (%s)', async (_label, core, shape) => {
    if (core) process.env.WORKBENCH_CONVERSATION_CORE = 'all';
    await redirectedItem();
    const first = await chat(
      'Welche Angaben braucht eine Abschlagsanpassung bei einem Haushaltskunden?',
      'chat-1',
      shape
    );
    expect(first.status).toBe(200);
    // Notices follow the answer.
    expect(first.text.startsWith('Hinweise für dich:')).toBe(false);
    expect(first.text).toContain('\n\nHinweise für dich:');
    expect(first.text).toContain('an deine Rolle weitergeleitet (Freigabe der Abschlagsanpassung)');
    expect(first.text).not.toContain('ROLE_');
    // Shown once: the next ordinary turn, also in another conversation, does not repeat it.
    const second = await chat('Und wer prüft die Anpassung normalerweise?', 'chat-1', shape);
    expect(second.status).toBe(200);
    expect(second.text).not.toContain('an deine Rolle weitergeleitet');
    const other = await chat('Guten Morgen. Was steht heute für mich an?', 'chat-2', shape);
    expect(other.text).not.toContain('an deine Rolle weitergeleitet');
  });

  test('asked what waits: delivered handovers stay listed as open items', async () => {
    process.env.WORKBENCH_CONVERSATION_CORE = 'all';
    await redirectedItem();
    const first = await chat('Welche Angaben braucht eine Abschlagsanpassung?', 'chat-4');
    expect(first.text).toContain('an deine Rolle weitergeleitet');
    const understand = llm.generateStructured.getMockImplementation();
    llm.generateStructured.mockImplementation(async (schema, prompt) => {
      const value = await understand(schema, prompt);
      return JSON.parse(prompt).currentUserMessage ? value : { ...value, noticesRequested: true };
    });
    for (const message of [
      'Guten Morgen. Was steht heute für mich an?',
      'Gibt es sonst noch etwas, das auf mich wartet?',
    ]) {
      const asked = await chat(message, 'chat-5');
      expect(asked.status).toBe(200);
      expect(asked.text).toContain('Derzeit gibt es keine neuen Hinweise für dich.');
      expect(asked.text).toContain('Noch offen für dich:');
      expect(asked.text).toContain('- Freigabe (Freigabe der Abschlagsanpassung), Frist');
      expect(asked.text).toContain('bei deinen offenen Freigaben entscheiden');
      expect(asked.text).not.toContain('wartet nichts');
      expect(asked.text).not.toContain('ROLE_');
    }
  });

  // Practice replay 4, turn 4: in a running case "Muss ich irgend etwas machen?" was read as asking
  // what waits for the person and got "nothing waits" instead of the case answer.
  test('a next-step question in a running case stays a case turn, not the notices answer', async () => {
    process.env.WORKBENCH_CONVERSATION_CORE = 'all';
    const first = await chat('Welche Angaben braucht eine Abschlagsanpassung?', 'chat-case');
    expect(first.status).toBe(200);
    const understand = llm.generateStructured.getMockImplementation();
    llm.generateStructured.mockImplementation(async (schema, prompt) => {
      const value = await understand(schema, prompt);
      return JSON.parse(prompt).currentUserMessage
        ? value
        : { ...value, noticesRequested: true, followupKind: 'next_step' };
    });
    const next = await chat('Muss ich jetzt irgend etwas machen?', 'chat-case');
    expect(next.status).toBe(200);
    expect(next.text).not.toContain('Derzeit gibt es keine neuen Hinweise für dich.');
    expect(next.text).not.toContain('Noch offen für dich:');
    // Without a running case the same reading still answers what waits.
    const fresh = await chat('Muss ich jetzt irgend etwas machen?', 'chat-fresh');
    expect(fresh.text).toContain('Derzeit wartet nichts auf dich');
  });

  // Mitdenken handover: a first turn about the person's own pending work, with no unread notice
  // at all (the items came to the role directly, not by redirect or escalation).
  test('first turn about own pending work, no unread notices: the open approvals are listed', async () => {
    process.env.WORKBENCH_CONVERSATION_CORE = 'all';
    const lead = {
      meta: {
        tenantId: 'public',
        authUser: { tenantId: 'public', id: 'synthetic-lead', roles: ['ROLE_SYNTH_TEAM'] },
      },
    };
    for (const [reason, dueAt] of [
      ['Freigabe der Abschlagsanpassung', '2026-12-29T10:00:00.000Z'],
      ['Freigabe des Netzentgeltbescheids', '2026-12-29T11:00:00.000Z'],
      ['Freigabe der Lieferantenrechnung', '2026-12-29T09:00:00.000Z'],
    ])
      await app.broker.call(
        'hitl.create',
        {
          kind: 'decision-escalation',
          governance: true,
          responsibleRole: 'ROLE_MANAGEMENT_READ',
          originService: 'synthetic',
          originAction: 'test',
          dueAt,
          payload: { reason },
        },
        lead
      );
    await app.broker.getLocalService('notices').settle();
    const understand = llm.generateStructured.getMockImplementation();
    llm.generateStructured.mockImplementation(async (schema, prompt) => {
      const value = await understand(schema, prompt);
      return JSON.parse(prompt).currentUserMessage ? value : { ...value, noticesRequested: true };
    });
    const first = await chat('Guten Morgen. Was steht heute für mich an?', 'chat-first');
    expect(first.status).toBe(200);
    expect(first.text).not.toContain('Hinweise für dich:');
    expect(first.text.startsWith('Derzeit gibt es keine neuen Hinweise für dich.')).toBe(true);
    expect(first.text).toContain('Noch offen für dich:');
    expect(first.text.match(/^- Freigabe/gm)).toHaveLength(3);
    for (const reason of ['Lieferantenrechnung', 'Abschlagsanpassung', 'Netzentgeltbescheids'])
      expect(first.text).toContain(`${reason}), Frist 29.12.2026`);
    expect(first.text.indexOf('Lieferantenrechnung')).toBeLessThan(
      first.text.indexOf('Abschlagsanpassung')
    );
    expect(first.text).toContain('bei deinen offenen Freigaben entscheiden');
    expect(first.text).not.toContain('wartet nichts');
    expect(first.text).not.toContain('ROLE_');
  });

  test('the understanding is asked to treat own pending work as the request for what waits', () => {
    const { SITUATION_SCHEMA } = require('../src/workbench-understanding');
    const { description } = SITUATION_SCHEMA.properties.noticesRequested;
    // The answer lists what is still open, so the field covers it also without new notices.
    expect(description).toContain('was für sie selbst ansteht, auf sie wartet');
    expect(description).toContain('auch ohne neue Hinweise');
    // The next step of a named case stays a content turn.
    expect(description).toContain('nächsten Schritt in einem bestimmten Fall');
    expect(TURN_SCOPED_FIELDS).toContain('noticesRequested');
  });

  test('a request asking for a structured reply still gets no prepended block', async () => {
    process.env.WORKBENCH_CONVERSATION_CORE = 'all';
    await redirectedItem();
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${gateway.token}`,
        'Content-Type': 'application/json',
        'X-OpenWebUI-User-Id': 'person-a',
        'X-OpenWebUI-Chat-Id': 'chat-structured',
      },
      body: JSON.stringify({
        model: GOVERNANCE_MODEL,
        messages: [{ role: 'user', content: 'Welche Angaben braucht eine Abschlagsanpassung?' }],
        response_format: { type: 'json_object' },
      }),
    });
    const body = await response.json();
    expect(body.choices[0].message.content).not.toContain('Hinweise für dich:');
    // Not consumed: the next ordinary turn still carries it.
    const next = await chat('Und wer prüft die Anpassung normalerweise?', 'chat-3');
    expect(next.text).toContain('an deine Rolle weitergeleitet');
  });
});
