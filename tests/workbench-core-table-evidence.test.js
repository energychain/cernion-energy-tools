'use strict';

// REG-01 T03: in a running case of a core tenant, a table attached with a question that relates it
// to the case is evidence of the case answer, not a separate table answer without the case.
jest.mock('../src/workbench-capability-loop', () => ({
  ...jest.requireActual('../src/workbench-capability-loop'),
  allowsDataRead: jest.fn(() => true),
}));
jest.mock('../src/dataset-routing', () => ({
  ...jest.requireActual('../src/dataset-routing'),
  selectDatasetCandidates: jest.fn(async (records) => records),
}));
jest.mock('../src/workbench-project-manifest', () => ({
  ...jest.requireActual('../src/workbench-project-manifest'),
  supplementDatasetAnswer: jest.fn(async () => null),
}));
const conversation = require('../src/workbench-conversation');
const { incomingDatasetReply } = require('../src/workbench-content-turn');

const record = {
  id: 'ds-register',
  title: 'register.csv',
  version: 1,
  rowCount: 3,
  columns: [{ name: 'reference' }],
  semantic: {},
  quality: { controls: [] },
};
const call = jest.fn(async (name) => {
  if (name === 'datapoint.datasetCatalog') return [record];
  if (name === 'dataset.analyze')
    return { answer: 'REQ-A am 14.04.; REQ-B am 10.04.', provenance: 'Herkunft: register.csv' };
  throw new Error(`unexpected ${name}`);
});
const run = (pending, extra = {}) => {
  const envelope = {
    ...extra,
    userRequest: 'Gleiche den Registerauszug mit dem bisherigen Stand ab. Was ist belastbar?',
    conversationId: 'c',
    datasetIds: ['ds-register'],
    datasetConfirmations: ['Hab ich abgelegt: register.csv, Version 1.'],
  };
  return incomingDatasetReply(
    { conversationsDb: {}, logger: { info: jest.fn() } },
    { call, broker: { getLocalService: () => ({}), logger: { warn: jest.fn() } } },
    { p: { tenantId: 'tenant-core', actorId: 'a' }, envelope, pending, meta: {} }
  ).then((reply) => ({ reply, envelope }));
};

beforeEach(() => jest.spyOn(conversation, 'saveTurn').mockResolvedValue({}));
afterEach(() => {
  delete process.env.WORKBENCH_CONVERSATION_CORE;
  jest.restoreAllMocks();
});

test('in a running case of a core tenant the table read becomes evidence of the case answer', async () => {
  process.env.WORKBENCH_CONVERSATION_CORE = 'tenant-core';
  const { reply, envelope } = await run({ caseState: { turn: 2 } });
  expect(reply).toBeNull();
  expect(envelope.tableEvidence.map((hit) => hit.value).join(' ')).toContain('REQ-B am 10.04.');
  expect(conversation.saveTurn).toHaveBeenCalledWith(
    {},
    expect.anything(),
    envelope,
    expect.objectContaining({
      datasetContext: expect.objectContaining({ datasetIds: ['ds-register'] }),
    })
  );
});

test('without a running case or the core the table answers as before', async () => {
  process.env.WORKBENCH_CONVERSATION_CORE = 'tenant-core';
  expect((await run({})).reply.responseText).toContain('REQ-B am 10.04.');
  delete process.env.WORKBENCH_CONVERSATION_CORE;
  expect((await run({ caseState: { turn: 2 } })).reply.responseText).toContain('REQ-B am 10.04.');
});

test('the attached table text itself is evidence of the case answer', async () => {
  process.env.WORKBENCH_CONVERSATION_CORE = 'tenant-core';
  const { envelope } = await run(
    { caseState: { turn: 2 } },
    { attachedTables: [{ name: 'register.csv', text: 'record;reference\nREC-B1;REQ-B' }] }
  );
  expect(envelope.tableEvidence[0]).toMatchObject({
    source: 'register.csv',
    retrievalSource: 'documents',
    metadata: { ownConversation: true },
  });
  expect(envelope.tableEvidence[0].value).toContain('REC-B1;REQ-B');
});

// G1 T3/T6: an export or message sent without a question in a running case went to the dataset
// store with a storage receipt only; the case never saw it.
const receiptRun = (pending, extra = {}) => {
  const envelope = {
    userRequest: 'Dokument aufnehmen.',
    conversationId: 'c',
    datasetIds: ['ds-register'],
    datasetConfirmations: ['Hab ich abgelegt: register.csv, Version 1.'],
    attachedTables: [{ name: 'register.csv', text: 'record;reference\nREC-B1;REQ-B' }],
    ...extra,
  };
  return incomingDatasetReply(
    { conversationsDb: {}, logger: { info: jest.fn() } },
    { call, broker: { getLocalService: () => ({}), logger: { warn: jest.fn() } } },
    { p: { tenantId: 'tenant-core', actorId: 'a' }, envelope, pending, meta: {} }
  ).then((reply) => ({ reply, envelope }));
};

test('a table sent without a question in a running case is case material, not a receipt', async () => {
  process.env.WORKBENCH_CONVERSATION_CORE = 'tenant-core';
  const datasetRouting = require('../src/dataset-routing');
  datasetRouting.selectDatasetCandidates.mockImplementationOnce(async () => []);
  const { reply, envelope } = await receiptRun({ caseState: { turn: 2 } });
  expect(reply).toBeNull();
  expect(envelope.caseTableFiles.map((doc) => doc.name)).toEqual(['register.csv']);
  expect(envelope.tableEvidence[0].value).toContain('REC-B1;REQ-B');
  // The content turn's own call does not read the tables a second time.
  call.mockClear();
  expect(
    await incomingDatasetReply(
      { conversationsDb: {}, logger: { info: jest.fn() } },
      { call, broker: { getLocalService: () => ({}), logger: { warn: jest.fn() } } },
      {
        p: { tenantId: 'tenant-core', actorId: 'a' },
        envelope,
        pending: { caseState: {} },
        meta: {},
      }
    )
  ).toBeNull();
  expect(call).not.toHaveBeenCalled();
});

test('without a running case or the core a table without a question keeps its receipt', async () => {
  const tenantEvidence = require('../src/workbench-tenant-evidence');
  jest.spyOn(tenantEvidence, 'uploadCaseProposal').mockResolvedValue(null);
  process.env.WORKBENCH_CONVERSATION_CORE = 'tenant-core';
  const datasetRouting = require('../src/dataset-routing');
  datasetRouting.selectDatasetCandidates.mockImplementation(async () => []);
  expect((await receiptRun({})).reply.responseText).toContain('Hab ich abgelegt');
  delete process.env.WORKBENCH_CONVERSATION_CORE;
  const { reply, envelope } = await receiptRun({ caseState: { turn: 2 } });
  expect(reply.responseText).toContain('Hab ich abgelegt');
  expect(envelope.caseTableFiles).toBeUndefined();
  datasetRouting.selectDatasetCandidates.mockImplementation(async (records) => records);
});
