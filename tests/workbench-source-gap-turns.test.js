'use strict';

// RFP IR-005 end to end (synthetic): a source fails in the turns of one conversation. The case
// shows the gap and the safe state, counts each retry, reports the persistent failure once and,
// after recovery, continues as the same case: one case, never a duplicate. While the source is
// down the classification's confidence of 0.95 is reported as at most 0.6, and the answer names
// the responsible role by its label, not its id (UAT IR-005 side findings recheck).

jest.mock('../src/workbench-case-state', () => ({
  ...require('./helpers/workbench-case-state-stub'),
  // A real case state, without the model's update: the gap follows from the turn's sources. The
  // classification is sure of itself (0.95), as in the practice check.
  updateTurnCaseState: async ({ previous }) => {
    if (previous) return previous;
    const state = require('../src/case-state').createCaseState();
    return {
      ...state,
      workIntent: {
        ...state.workIntent,
        task: 'Prüfung SYN-1',
        primaryRoute: 'Team SYN',
        confidence: 0.95,
      },
    };
  },
}));
jest.mock('../src/llm-client', () => require('./helpers/workbench-llm-stub'));
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ServiceBroker } = require('moleculer');
const Router = require('../services/domain-router.service');
const Workbench = require('../services/workbench.service');

const adminMeta = {
  apiToken: {
    tenantId: 'tenant-a',
    id: 'admin-a',
    scope: 'agentos-session',
    roles: ['ROLE_TENANT_ADMIN', 'ROLE_GRID_OPERATOR'],
  },
};
const userMeta = {
  apiToken: {
    tenantId: 'tenant-a',
    id: 'user-a',
    scope: 'agentos-session',
    roles: ['ROLE_GRID_OPERATOR'],
  },
};
const chat = (message) => ({
  client: 'open-webui',
  channel: 'open-webui',
  openWebuiOrgId: 'ow-org',
  openWebuiUserId: 'ow-user',
  openWebuiConversationId: 'chat-gap-1',
  clientId: 'openwebui-tenant-a',
  message,
});

describe('a failing source across the turns of one case', () => {
  let broker, dir, sourceStatus, hitlCreate;
  const call = (action, params = {}, meta = adminMeta) =>
    broker.call(`workbench.${action}`, params, { meta: JSON.parse(JSON.stringify(meta)) });

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-source-gap-'));
    sourceStatus = 'unavailable';
    hitlCreate = jest.fn(async () => ({ item: { id: 'item-gap-1' } }));
    broker = new ServiceBroker({ logger: false, transporter: null, requestTimeout: 10000 });
    broker.createService({
      ...Router,
      settings: {
        ...Router.settings,
        dbPath: path.join(dir, 'state'),
        eventsDbPath: path.join(dir, 'events'),
        caseAuditDbPath: path.join(dir, 'case-audit'),
        knowledgeTimeoutMs: 10,
      },
    });
    broker.createService({
      ...Workbench,
      settings: {
        dbPath: path.join(dir, 'conversations'),
        identityDbPath: path.join(dir, 'identity'),
        deliveryDbPath: path.join(dir, 'delivery'),
        evidenceDbPath: path.join(dir, 'evidence'),
        turnMemoryDbPath: path.join(dir, 'turn-memory'),
        contextDbPath: path.join(dir, 'context'),
        playbookDbPath: path.join(dir, 'playbooks'),
        inboxDbPath: path.join(dir, 'inbox'),
        toolRunDbPath: path.join(dir, 'tool-runs'),
        mailAccountDbPath: path.join(dir, 'mail-accounts'),
      },
    });
    broker.createService({ name: 'hitl', actions: { create: (ctx) => hitlCreate(ctx.params) } });
    broker.createService({
      name: 'capability-broker',
      actions: { recommend: () => ({ recommendedCapabilities: [] }) },
    });
    broker.createService({
      name: 'agent-receipts',
      actions: { select: () => ({ data: { selected: false, diagnostics: { candidates: [] } } }) },
    });
    broker.createService({ name: 'knowledge-rag', actions: { query: () => ({ results: [] }) } });
    broker.createService({
      name: 'test-assistance',
      settings: { $noServiceNamePrefix: true },
      actions: {
        'personal-agent.collectWorkbenchEvidence': () => ({
          evidence: [],
          trace: [{ source: 'knowledge-gateway', called: true, status: sourceStatus, hitCount: 0 }],
        }),
        'personal-agent.answerDossier': () => ({ answer: 'Evidenz prüfen; unverbindlich.' }),
      },
    });
    await broker.start();
    await call('admin.tenantMappings.create', {
      client: 'open-webui',
      externalOrgId: 'ow-org',
      cetTenantId: 'tenant-a',
      defaultClientId: 'openwebui-tenant-a',
    });
    await call('admin.userMappings.create', {
      client: 'open-webui',
      externalOrgId: 'ow-org',
      externalUserId: 'ow-user',
      cetActorId: 'user-a',
      roles: ['ROLE_GRID_OPERATOR'],
      defaultClientId: 'openwebui-tenant-a',
    });
  });

  afterEach(async () => {
    await broker.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('gap, retries, one report, recovery in the same case', async () => {
    const message = 'Starte einen Fall: MSCONS fehlt, APERAK Z18 ist vorhanden';
    const turns = [];
    for (let index = 0; index < 4; index++) turns.push(await call('chat', chat(message)));
    const [first, , third, fourth] = turns;
    expect(first.cetCaseId).toBeTruthy();
    // The repeated message continues the same case; no duplicate case is created.
    expect(turns.slice(1).map((turn) => turn.usedOperation)).toEqual([
      'continue',
      'continue',
      'continue',
    ]);
    expect(new Set(turns.map((turn) => turn.cetCaseId)).size).toBe(1);
    expect((await call('cases.list', {}, userMeta)).items).toHaveLength(1);
    // Every turn of the gap shows the safe state with the German source name only.
    for (const turn of turns) {
      expect(turn.responseText).toContain(
        'Sicherer Zustand: Die Einschätzung ist vorläufig, weil Unternehmenswissen nicht ' +
          'erreichbar ist. Bis dahin ist ihre Konfidenz auf höchstens 0,6 (mittel) begrenzt, ' +
          'Einordnung und Route bleiben vorläufig, und nichts wird freigegeben oder versendet.'
      );
      expect(turn.responseText).not.toContain('knowledge-gateway');
      expect(turn.responseText).not.toMatch(/ROLE_[A-Z]/u);
    }
    // The case reports the capped confidence while the gap is open.
    const during = await call('cases.state', { caseId: first.cetCaseId }, userMeta);
    expect(during.envelope.confidence).toBe(0.6);
    expect(during.envelope.confidenceCap).toEqual({ max: 0.6, sources: ['Unternehmenswissen'] });
    expect(turns.map((turn) => turn.metadata.sourceOutages[0].attempts)).toEqual([1, 2, 3, 4]);
    // Reported once, at the third failed read, and said once.
    expect(hitlCreate).toHaveBeenCalledTimes(1);
    expect(hitlCreate.mock.calls[0][0]).toMatchObject({
      kind: 'source-outage',
      payload: { caseId: first.cetCaseId, source: 'Unternehmenswissen', attempts: 3 },
    });
    expect(JSON.stringify(hitlCreate.mock.calls[0][0])).not.toContain('MSCONS');
    expect(third.responseText).toContain(
      'an die zuständige Rolle (Mandantenverantwortung) gemeldet'
    );
    expect(fourth.responseText).not.toContain('gemeldet');
    // The source answers again: the same case goes on without the gap.
    sourceStatus = 'missing';
    const recovered = await call('chat', chat(message));
    expect(recovered.cetCaseId).toBe(first.cetCaseId);
    expect(recovered.responseText).not.toContain('Sicherer Zustand');
    expect(recovered.metadata.sourceOutages).toBeUndefined();
    const state = await call('cases.state', { caseId: first.cetCaseId }, userMeta);
    expect(state.sourceOutages).toEqual([]);
    // Recovered: the classification's own confidence counts again.
    expect(state.envelope.confidence).toBe(0.95);
    expect(state.envelope.confidenceCap).toBeUndefined();
    expect((await call('cases.list', {}, userMeta)).items).toHaveLength(1);
  });
});
