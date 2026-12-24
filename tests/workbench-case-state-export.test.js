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
    // RFP AI-001: the processing record of the turn is part of the export.
    require('../src/processing-record').keepProcessing(state, 1, {
      steps: [{ step: 'Regelprüfung', method: 'regelbasiert', component: 'src/case-state.js' }],
      omitted: 0,
    });
    await app.workbench.store.saveCaseState({
      tenantId: 'tenant-a',
      caseId: created.cetCaseId,
      caseState: state,
    });
    const result = await app.call('workbench.cases.state', { caseId: created.cetCaseId });
    expect(result.processing).toEqual([
      {
        turn: 1,
        steps: [{ step: 'Regelprüfung', method: 'regelbasiert', component: 'src/case-state.js' }],
      },
    ]);
    expect(result.envelope).toMatchObject({
      organisationRole: 'Messstellenbetreiber',
      origin: expect.objectContaining({ organisationRole: 'human' }),
    });
    expect(result.envelope.corrections[0]).toMatchObject({
      field: 'organisationRole',
      roles: ['ROLE_ALPHA'],
      at: '2026-12-09T08:00:00.000Z',
    });
    expect(result.readiness).toMatchObject({ ruleVersion: 'readiness-2' });
    expect(result.readiness.computedAt).toBeTruthy();
    expect(result.versions[0]).toMatchObject({ since: 1, orgModel: 'nicht verwendet' });
  });

  test('keeps original, extraction, interpretation, human addition and correction apart (FR-INT-004)', async () => {
    const created = await app.create([{ kind: 'reference-a', value: 'ANON-STATE-INT4' }]);
    const original = 'Rechnung SYN-RE-4004 Betrag 1.240,00';
    let state = applyCaseUpdate(
      createCaseState(),
      {
        workIntent: { object: 'Rechnung SYN-RE-4004', task: 'prüfen' },
        evidence: [
          {
            ref: 'd1',
            kind: 'source_observed',
            source: 'Dokument SYN-RE-4004.txt',
            content: original,
          },
          {
            ref: 'p1',
            kind: 'user_reported',
            source: 'Person',
            content: 'Anzahlung 240,00 telefonisch',
          },
        ],
        claims: [{ statement: 'Der Betrag ist netto.', basis: 'derived', evidenceRefs: ['d1'] }],
      },
      { turn: 1 }
    );
    state = applyCaseUpdate(
      state,
      {
        claims: [
          {
            statement: 'Der Betrag ist brutto.',
            basis: 'user_reported',
            evidenceRefs: ['p2'],
            replacesClaimId: 'C1',
          },
        ],
        evidence: [
          { ref: 'p2', kind: 'user_reported', source: 'Person', content: 'brutto, nicht netto' },
        ],
        corrections: [
          {
            subject: 'Steuerstatus des Betrags',
            value: 'brutto',
            replaces: 'netto',
            correctedBy: 'Person',
          },
        ],
      },
      { turn: 2 }
    );
    await app.workbench.store.saveCaseState({
      tenantId: 'tenant-a',
      caseId: created.cetCaseId,
      caseState: state,
    });
    const { provenance } = await app.call('workbench.cases.state', { caseId: created.cetCaseId });
    const [document, payment, correction] = provenance.evidence;
    expect(document).toMatchObject({
      layer: 'extraction',
      kind: 'source_observed',
      content: original,
      turn: 1,
    });
    expect(document.fingerprint).toBe(
      require('node:crypto').createHash('sha256').update(original).digest('hex').slice(0, 16)
    );
    expect(payment).toMatchObject({ layer: 'human_addition', kind: 'user_reported' });
    expect(correction).toMatchObject({ layer: 'human_addition', turn: 2 });
    expect(provenance.claims).toEqual([
      expect.objectContaining({
        id: 'C1',
        layer: 'interpretation',
        replacedBy: 'C2',
        evidenceIds: ['E1'],
      }),
      expect.objectContaining({
        id: 'C2',
        basis: 'user_reported',
        layer: 'human_addition',
        replacedBy: '',
      }),
    ]);
    expect(provenance.corrections).toEqual([
      expect.objectContaining({
        value: 'brutto',
        replaces: 'netto',
        layer: 'human_correction',
        turn: 2,
      }),
    ]);
    // Correcting the interpretation leaves the original's extraction as it was.
    expect(provenance.evidence[0].content).toBe(original);
  });

  test('a newer document version replacing a value is a source correction, not a human one (FR-INT-004)', async () => {
    const created = await app.create([{ kind: 'reference-a', value: 'ANON-STATE-INT4B' }]);
    let state = applyCaseUpdate(
      createCaseState(),
      {
        evidence: [
          { ref: 'd1', kind: 'source_observed', source: 'Dokument v1', content: 'Betrag 1.240,00' },
        ],
      },
      { turn: 1 }
    );
    state = applyCaseUpdate(
      state,
      {
        evidence: [
          {
            ref: 'd2',
            kind: 'source_observed',
            source: 'Dokument v2',
            content: 'Version 2 Betrag 1.420,00',
          },
        ],
        corrections: [
          {
            subject: 'Rechnungsbetrag',
            value: '1.420,00',
            replaces: '1.240,00',
            correctedBy: 'Dokument v2',
            evidenceRefs: ['d2'],
          },
        ],
      },
      { turn: 2 }
    );
    await app.workbench.store.saveCaseState({
      tenantId: 'tenant-a',
      caseId: created.cetCaseId,
      caseState: state,
    });
    const { provenance } = await app.call('workbench.cases.state', { caseId: created.cetCaseId });
    expect(provenance.corrections).toEqual([
      expect.objectContaining({
        value: '1.420,00',
        layer: 'source_correction',
        evidenceIds: ['E2'],
      }),
    ]);
    const [v1, v2] = provenance.evidence;
    expect(v1).toMatchObject({ layer: 'extraction', content: 'Betrag 1.240,00' });
    expect(v2).toMatchObject({ layer: 'extraction', turn: 2 });
    expect(v2.fingerprint).not.toBe(v1.fingerprint);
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

  test('a correction has a reason, a preview, and a second review by another person (FR-UI-004)', async () => {
    const created = await app.create([{ kind: 'reference-a', value: 'ANON-STATE-3' }]);
    const state = applyCaseUpdate(
      createCaseState(),
      {
        workIntent: {
          object: 'Synthetischer Fall',
          task: 'prüfen',
          processFamily: 'Prozessfamilie A',
          caseType: 'Falltyp A',
          confidence: 0.68,
        },
      },
      { turn: 1 }
    );
    await app.workbench.store.saveCaseState({
      tenantId: 'tenant-a',
      caseId: created.cetCaseId,
      caseState: state,
    });
    const input = {
      caseId: created.cetCaseId,
      field: 'caseType',
      value: 'Falltyp B',
      reasonKind: 'misclassified',
      reason: 'Merkmale passen zu Falltyp B',
    };
    const preview = await app.call('workbench.cases.correct', { ...input, preview: true });
    expect(preview).toMatchObject({ preview: true, saved: false });
    expect(preview.consequences.bindingAction).toBe(false);
    let read = await app.call('workbench.cases.state', { caseId: created.cetCaseId });
    expect(read.envelope.caseType).toBe('Falltyp A');

    await expect(
      app.call('workbench.cases.correct', { ...input, reason: '' })
    ).rejects.toBeTruthy();
    const done = await app.call('workbench.cases.correct', input);
    expect(done.correction).toMatchObject({
      id: 'EC-1',
      previous: 'Falltyp A',
      learning: 'unreleased',
      reason: { kind: 'misclassified' },
    });
    read = await app.call('workbench.cases.state', { caseId: created.cetCaseId });
    expect(read.envelope).toMatchObject({ caseType: 'Falltyp B' });

    const review = { caseId: created.cetCaseId, correctionId: 'EC-1', decision: 'approved' };
    await expect(app.call('workbench.cases.reviewCorrection', review)).rejects.toMatchObject({
      type: 'CORRECTION_SAME_REVIEWER',
    });
    const receipt = await app.call(
      'workbench.cases.reviewCorrection',
      review,
      auth('actor-b', ['ROLE_ALPHA'], 'tenant-a')
    );
    expect(receipt.correction.learning).toBe('released');
    expect(receipt.receipt).toMatchObject({ decision: 'approved', actorId: 'actor-b' });
  });
});
