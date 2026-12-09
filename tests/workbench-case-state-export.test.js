'use strict';

const { createCaseBroker, auth } = require('./helpers/case-linking-broker');
const { applyCaseUpdate, createCaseState, correctEnvelope } = require('../src/case-state');

// RFP FR-INT-003, AI-002, FR-EVI-004/005, FR-UI-004: the stored case state is readable as an
// audit export for a visible case, and only for it.
describe('GET /api/workbench/cases/:caseId/state', () => {
  let app;
  beforeAll(async () => {
    app = await createCaseBroker();
    await app.broker.start();
  });
  afterAll(() => app.cleanup());

  test('returns envelope with corrections, readiness and versions of a visible case', async () => {
    const created = await app.create([{ kind: 'reference-a', value: 'ANON-STATE-1' }]);
    let state = applyCaseUpdate(
      createCaseState(),
      { workIntent: { object: 'Zählpunkt ZP-SYN-1', task: 'prüfen', processFamily: 'Messwesen' } },
      { turn: 1 }
    );
    state = correctEnvelope(state, {
      field: 'organisationRole',
      value: 'Messstellenbetreiber',
      actorId: 'actor-a',
      roles: ['ROLE_ALPHA'],
      at: '2026-12-09T08:00:00.000Z',
    });
    await app.workbench.store.saveCaseState({
      tenantId: 'tenant-a',
      caseId: created.cetCaseId,
      caseState: state,
    });
    const result = await app.call('workbench.cases.state', { caseId: created.cetCaseId });
    expect(result.envelope).toMatchObject({
      organisationRole: 'Messstellenbetreiber',
      origin: expect.objectContaining({ organisationRole: 'human' }),
    });
    expect(result.envelope.corrections[0]).toMatchObject({
      field: 'organisationRole',
      roles: ['ROLE_ALPHA'],
      at: '2026-12-09T08:00:00.000Z',
    });
    expect(result.readiness).toMatchObject({ ruleVersion: 'readiness-1' });
    expect(result.readiness.computedAt).toBeTruthy();
    expect(result.versions[0]).toMatchObject({ since: 1, orgModel: 'nicht verwendet' });
  });

  test('another tenant does not read the case state', async () => {
    const created = await app.create([{ kind: 'reference-a', value: 'ANON-STATE-2' }]);
    await app.workbench.store.saveCaseState({
      tenantId: 'tenant-a',
      caseId: created.cetCaseId,
      caseState: createCaseState(),
    });
    await expect(
      app.call(
        'workbench.cases.state',
        { caseId: created.cetCaseId },
        auth('actor-x', ['ROLE_ALPHA'], 'tenant-b')
      )
    ).rejects.toBeTruthy();
  });
});
