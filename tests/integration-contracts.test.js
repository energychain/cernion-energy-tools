'use strict';

// RFP IR-002: an integration runs within its machine-readable contract (UAT-IR-002, synthetic
// mock CRM through the inline connector; no connection to any system).

const { ServiceBroker } = require('moleculer');
const contracts = require('../src/integration-contracts');
const DatasourceRegistryService = require('../services/datasource-registry.service');
const DatasourceConnectorService = require('../services/datasource-connector.service');
const DatasourceCacheService = require('../services/datasource-cache.service');

const TICKETS = [
  {
    ticket_ref: 'T-SYN-2002',
    status: 'offen',
    category: 'Abschlag',
    customer_note: 'SYN Freitext, nicht vereinbart',
  },
];

const contract = (overrides = {}) => ({
  leadingSystem: 'Mock-CRM',
  responsibleRole: 'CRM-Integration-Owner',
  objects: [
    { name: 'ticket', fields: ['ticket_ref', 'status', 'category'] },
    { name: 'draft_note', fields: ['ticket_ref', 'text'] },
  ],
  read: { direction: 'source_to_cet', objects: ['ticket'] },
  write: { mode: 'disabled', objects: [] },
  errorBehaviour: {
    onFailure: 'sichtbarer Fehler, kein Ersatzwert',
    retry: 'nach Behebung erneut lesen',
    escalation: 'CRM-Integration-Owner',
  },
  ...overrides,
});

describe('integration contract rules', () => {
  test('a contract without a role or with a contradictory write direction is not accepted', () => {
    expect(contracts.contractProblems(contract())).toEqual([]);
    expect(contracts.contractProblems(contract({ responsibleRole: '' }))).toContain(
      'Die verantwortliche Rolle fehlt.'
    );
    expect(
      contracts.contractProblems(contract({ write: { mode: 'disabled', objects: ['draft_note'] } }))
    ).toContain('Schreiben ist deaktiviert, nennt aber Datenobjekte.');
    expect(
      contracts.contractProblems(
        contract({
          write: { mode: 'enabled', direction: 'source_to_cet', objects: ['draft_note'] },
        })
      )
    ).toContain('Die Schreibrichtung kann nur cet_to_source sein.');
    expect(contracts.contractProblems(contract({ errorBehaviour: {} }))).toEqual(
      expect.arrayContaining(['Das Fehlerverhalten fehlt.'])
    );
    expect(() => contracts.activateContract(contract({ responsibleRole: ' ' }))).toThrow(
      expect.objectContaining({ code: 422, type: 'INTEGRATION_CONTRACT_INVALID' })
    );
  });
});

describe('contracted datasource (mock CRM)', () => {
  let broker;
  let sourceId;

  beforeAll(async () => {
    broker = new ServiceBroker({ logger: false, transporter: null });
    broker.createService(DatasourceRegistryService);
    broker.createService(DatasourceConnectorService);
    broker.createService(DatasourceCacheService);
    await broker.start();
    const created = await broker.call('datasource-registry.create', {
      name: 'SYN Mock-CRM',
      connectorType: 'inline',
      connectorConfig: { rows: TICKETS },
      integrationContract: contract(),
    });
    sourceId = created.data.id;
  });

  afterAll(() => broker.stop());

  test('the contract is stored with its version and exported machine-readably', async () => {
    const { data } = await broker.call('datasource-registry.integrationContracts');
    expect(data).toEqual([
      expect.objectContaining({
        sourceId,
        leadingSystem: 'Mock-CRM',
        responsibleRole: 'CRM-Integration-Owner',
        read: { direction: 'source_to_cet', objects: ['ticket'] },
        write: { mode: 'disabled', direction: 'cet_to_source', objects: [] },
        errorBehaviour: expect.objectContaining({ escalation: 'CRM-Integration-Owner' }),
        version: 1,
      }),
    ]);
  });

  test('only the agreed fields are read, each row marked with the leading system', async () => {
    const result = await broker.call('datasource-connector.read', {
      sourceId,
      connectorType: 'inline',
      connectorConfig: { rows: TICKETS },
    });
    expect(result.rows).toEqual([
      {
        ticket_ref: 'T-SYN-2002',
        status: 'offen',
        category: 'Abschlag',
        _provenance: { leadingSystem: 'Mock-CRM', object: 'ticket', contractVersion: 1 },
      },
    ]);
    expect(result.droppedFields).toEqual(['customer_note']);
    expect(result.provenance.responsibleRole).toBe('CRM-Integration-Owner');
    expect(result.inferredSchema.fields.map((field) => field.name)).not.toContain('customer_note');

    await broker.call('datasource-cache.refresh', { sourceId });
    const cached = await broker.call('datasource-cache.query', {
      sourceId,
      privacyContext: 'internal',
    });
    expect(JSON.stringify(cached)).not.toContain('customer_note');
  });

  test('a non-approved object and a wrong direction are refused before the source is read', async () => {
    await expect(
      broker.call('datasource-connector.read', {
        sourceId,
        connectorType: 'inline',
        connectorConfig: { rows: TICKETS },
        options: { object: 'draft_note' },
      })
    ).rejects.toMatchObject({
      type: 'INTEGRATION_OBJECT_NOT_APPROVED',
      data: expect.objectContaining({
        responsibleRole: 'CRM-Integration-Owner',
        escalation: 'CRM-Integration-Owner',
      }),
    });
    await expect(
      broker.call('datasource-connector.read', {
        sourceId,
        connectorType: 'inline',
        connectorConfig: { rows: TICKETS, method: 'POST' },
      })
    ).rejects.toMatchObject({ type: 'INTEGRATION_DIRECTION_DENIED' });
  });

  test('the disabled write path fails visibly and changes nothing', async () => {
    await expect(
      broker.call('datasource-connector.write', {
        sourceId,
        object: 'draft_note',
        record: { ticket_ref: 'T-SYN-2002', text: 'SYN Entwurf' },
      })
    ).rejects.toMatchObject({
      type: 'INTEGRATION_WRITE_DISABLED',
      data: expect.objectContaining({ retry: 'nach Behebung erneut lesen' }),
    });
    expect(TICKETS).toHaveLength(1);
    const { data } = await broker.call('datasource-registry.get', { id: sourceId });
    expect(data.connectorConfig.rows).toEqual(TICKETS);
  });

  test('a contract update is checked first and keeps the previous version', async () => {
    await expect(
      broker.call('datasource-registry.update', {
        id: sourceId,
        integrationContract: contract({ responsibleRole: '' }),
      })
    ).rejects.toMatchObject({ type: 'INTEGRATION_CONTRACT_INVALID' });
    const updated = await broker.call('datasource-registry.update', {
      id: sourceId,
      integrationContract: contract({ write: { mode: 'enabled', objects: ['draft_note'] } }),
    });
    expect(updated.data.integrationContract.version).toBe(2);
    expect(updated.data.integrationContractHistory.map((item) => item.version)).toEqual([1]);
    // The inline connector has no write path: the enabled write is refused as unsupported.
    await expect(
      broker.call('datasource-connector.write', {
        sourceId,
        object: 'draft_note',
        record: { ticket_ref: 'T-SYN-2002', text: 'SYN Entwurf' },
      })
    ).rejects.toMatchObject({ type: 'INTEGRATION_WRITE_UNSUPPORTED' });
  });

  test('a write without a contract is refused', async () => {
    const plain = await broker.call('datasource-registry.create', {
      name: 'SYN ohne Vertrag',
      connectorType: 'inline',
      connectorConfig: { rows: [] },
    });
    await expect(
      broker.call('datasource-connector.write', { sourceId: plain.data.id, record: {} })
    ).rejects.toMatchObject({ type: 'INTEGRATION_CONTRACT_MISSING' });
  });
});
