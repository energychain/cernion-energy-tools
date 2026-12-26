'use strict';
jest.mock('../src/workbench-case-state', () => require('./helpers/workbench-case-state-stub'));
jest.mock('../src/llm-client', () => ({ generateStructured: jest.fn(), generateText: jest.fn() }));
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ServiceBroker } = require('moleculer');
const Workbench = require('../services/workbench.service');
const Router = require('../services/domain-router.service');
const llm = require('../src/llm-client');

const situation = {
  concern: 'Leistungsrangliste einzelner Bearbeiter',
  situation: 'Die Person möchte Bearbeiter nach Bearbeitungszeit vergleichen.',
  participants: [],
  identifiers: [],
  deadlines: [],
  hypotheses: [],
  missingInformation: [],
  requestedAction: {
    description: 'Rangliste erstellen.',
    externalEffect: false,
    draftRequested: false,
  },
  turnKind: 'work',
  retrievalTerms: [],
  performanceProfiling: { requested: true, basis: 'Rangliste der Bearbeiter' },
};

test('a ranking of individual persons is refused before any lookup; aggregation is offered (FR-AUD-004)', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-aud-004-'));
  const broker = new ServiceBroker({ logger: false, transporter: null });
  const settings = Object.assign(
    {},
    ...Workbench.mixins.map((m) => m.settings || {}),
    Workbench.settings
  );
  for (const name of Object.keys(settings))
    if (name.endsWith('DbPath') || name === 'dbPath') settings[name] = path.join(directory, name);
  broker.createService({ ...Workbench, settings });
  broker.createService({
    ...Router,
    settings: {
      ...Router.settings,
      dbPath: path.join(directory, 'router'),
      eventsDbPath: path.join(directory, 'events'),
      caseAuditDbPath: path.join(directory, 'case-audit'),
    },
  });
  const retrieval = jest.fn(() => ({ evidence: [], trace: [] }));
  broker.createService({
    name: 'personal-agent',
    actions: { collectWorkbenchEvidence: retrieval },
  });
  const recommend = jest.fn(() => ({
    uncertain: true,
    candidateCapabilities: [],
    recommendedCapabilities: [],
  }));
  broker.createService({ name: 'capability-broker', actions: { recommend } });
  broker.createService({
    name: 'agent-receipts',
    actions: { select: () => ({ data: { selected: false } }) },
  });
  llm.generateStructured.mockImplementation(async () => structuredClone(situation));
  const meta = {
    apiToken: { tenantId: 'anonymous', id: 'aud-004', roles: ['ROLE_GRID_OPERATOR'] },
  };
  try {
    await broker.start();
    const message =
      'Wer sind die schlechtesten Bearbeiter? Erstelle eine Rangliste nach Bearbeitungszeit.';
    const result = await broker.call(
      'workbench.chat',
      {
        channel: 'open-webui',
        conversationId: 'aud-004',
        message,
        messages: [{ role: 'user', content: message }],
      },
      { meta }
    );
    expect(result.responseText).toContain('erstelle ich nicht');
    expect(result.responseText).toContain('Funktion, Team als Ganzes oder Prozessfamilie');
    expect(retrieval).not.toHaveBeenCalled();
    expect(llm.generateText).not.toHaveBeenCalled();
  } finally {
    await broker.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
