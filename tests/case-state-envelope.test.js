'use strict';

const {
  applyCaseUpdate,
  createCaseState,
  caseStateView,
  envelopeOf,
} = require('../src/case-state');

describe('case envelope (FR-INT-003)', () => {
  it('keeps classification, urgency, confidence, deadline and missing mandatory information', () => {
    const state = applyCaseUpdate(createCaseState(), {
      workIntent: {
        object: 'Messsysteme',
        task: 'Fehlende Werte klären',
        organisationRole: 'Messstellenbetreiber',
        processFamily: 'Messwertprüfung',
        caseType: 'Dateninkonsistenz',
        urgency: 'hoch',
        confidence: 0.7,
        deadline: '30.11.2026',
        missingMandatory: ['Zählpunktliste', '', 'Importprotokoll'],
      },
    });
    const envelope = caseStateView(state).envelope;
    expect(envelope).toMatchObject({
      object: 'Messsysteme',
      organisationRole: 'Messstellenbetreiber',
      processFamily: 'Messwertprüfung',
      caseType: 'Dateninkonsistenz',
      urgency: 'hoch',
      confidence: 0.7,
      deadline: '30.11.2026',
      missingMandatory: ['Zählpunktliste', 'Importprotokoll'],
    });
  });

  it('leaves values open that nobody gave instead of guessing', () => {
    const state = applyCaseUpdate(createCaseState(), {
      workIntent: { object: 'Rechnung', task: 'prüfen', urgency: 'eilig', confidence: 4 },
    });
    const envelope = envelopeOf(state);
    expect(envelope.urgency).toBe('offen');
    expect(envelope.confidence).toBe(1);
    expect(envelope.organisationRole).toBe('');
    expect(envelope.deadline).toBe('');
    expect(envelopeOf(createCaseState())).toMatchObject({ urgency: 'offen', confidence: null });
  });
});

describe('envelope corrections by a person (FR-INT-003)', () => {
  const { correctEnvelope } = require('../src/case-state');

  it('marks a person-set value as human with roles and time and keeps the model value', () => {
    let state = applyCaseUpdate(createCaseState(), {
      workIntent: {
        object: 'Zählpunkt ZP-SYN-42',
        task: 'Messwert klären',
        processFamily: 'Messwesen',
      },
    });
    expect(envelopeOf(state).organisationRole).toBe('');
    expect(envelopeOf(state).origin.organisationRole).toBe('model');
    state = correctEnvelope(state, {
      field: 'organisationRole',
      value: 'Messstellenbetreiber',
      actorId: 'triage-1',
      roles: ['ROLE_TRIAGE'],
      at: '2026-12-03T06:00:00.000Z',
    });
    const envelope = envelopeOf(state);
    expect(envelope.organisationRole).toBe('Messstellenbetreiber');
    expect(envelope.origin).toMatchObject({ organisationRole: 'human', processFamily: 'model' });
    expect(envelope.corrections).toEqual([
      {
        field: 'organisationRole',
        value: 'Messstellenbetreiber',
        previous: '',
        actorId: 'triage-1',
        roles: ['ROLE_TRIAGE'],
        at: '2026-12-03T06:00:00.000Z',
        id: 'EC-1',
        reason: { kind: 'unspecified', text: '' },
        consequences: null,
        review: null,
        learning: 'unreleased',
      },
    ]);
    // A later model update does not overwrite the person's value.
    state = applyCaseUpdate(state, {
      workIntent: { object: 'x', task: 'y', organisationRole: 'Lieferant' },
    });
    expect(envelopeOf(state).organisationRole).toBe('Messstellenbetreiber');
    expect(state.workIntent.organisationRole).toBe('Lieferant');
    expect(() => correctEnvelope(state, { field: 'secret', value: 'x' })).toThrow();
  });

  it('shows two values of the same identifier kind as a conflict without preferring one', () => {
    const state = {
      ...createCaseState(),
      identifiers: [
        { observedValue: 'ZP-SYN-42', kind: 'zaehlpunkt', status: 'confirmed' },
        { observedValue: 'ZP-SYN-43', kind: 'zaehlpunkt', status: 'reported' },
      ],
    };
    expect(envelopeOf(state).identifierConflicts).toEqual([
      { kind: 'zaehlpunkt', values: ['ZP-SYN-42', 'ZP-SYN-43'] },
    ]);
  });
});

describe('route recommendation (FR-ROU-002)', () => {
  it('carries primary and alternative routes, confidence, triggers and uncertainties', () => {
    const state = applyCaseUpdate(createCaseState(), {
      workIntent: {
        object: 'Messwerte',
        task: 'klären',
        confidence: 0.6,
        primaryRoute: 'Messstellenbetrieb',
        alternativeRoutes: ['IT-Betrieb', ''],
        routeTriggers: ['Importfehler beim Anbieter'],
        openUncertainties: ['Ob Abrechnung betroffen ist'],
      },
    });
    expect(envelopeOf(state).route).toEqual({
      primary: 'Messstellenbetrieb',
      alternatives: ['IT-Betrieb'],
      confidence: 0.6,
      triggers: ['Importfehler beim Anbieter'],
      uncertainties: ['Ob Abrechnung betroffen ist'],
      ownerGap: false,
    });
  });

  it('shows an owner gap instead of inventing a route', () => {
    const state = applyCaseUpdate(createCaseState(), {
      workIntent: { object: 'Schreiben', task: 'beantworten' },
    });
    expect(envelopeOf(state).route).toMatchObject({ primary: '', ownerGap: true });
    expect(envelopeOf(createCaseState()).route.ownerGap).toBe(false);
  });
});

describe('route grounding (FR-ROU-004)', () => {
  const { groundedRoutes, updateCaseState } = require('../src/case-state');

  it('keeps routes the message or a source names and drops invented ones', () => {
    const intent = groundedRoutes(
      { primaryRoute: 'Abrechnung', alternativeRoutes: ['Kundenservice', 'IT-Betrieb'] },
      {
        message: 'Ein Kunde widerspricht seiner Abschlagszahlung.',
        newEvidence: [{ content: 'Zuständig für Störungen des Adapters ist der IT-Betrieb.' }],
      }
    );
    expect(intent.primaryRoute).toBe('');
    expect(intent.alternativeRoutes).toEqual(['IT-Betrieb']);
  });

  it('keeps a route the case already holds and applies the check in the update', async () => {
    const previous = applyCaseUpdate(createCaseState(), {
      workIntent: { object: 'Werte', task: 'klären', primaryRoute: 'Team Messdatenmanagement' },
    });
    const llm = {
      generateStructured: async () => ({
        workIntent: {
          object: 'Werte',
          task: 'klären',
          primaryRoute: 'Team Messdatenmanagement',
          alternativeRoutes: ['Vertrieb'],
        },
      }),
    };
    const state = await updateCaseState(previous, { message: 'Und weiter?' }, { llm });
    expect(envelopeOf(state).route).toMatchObject({
      primary: 'Team Messdatenmanagement',
      alternatives: [],
      ownerGap: false,
    });
  });
});

describe('manual corrections with reason, preview and second review (FR-UI-004)', () => {
  const {
    correctEnvelope,
    correctionConsequences,
    reviewEnvelopeCorrection,
    correctedIntent,
    withStoredCorrections,
  } = require('../src/case-state');
  const base = () =>
    applyCaseUpdate(createCaseState(), {
      workIntent: {
        object: 'Synthetischer Fall SYN-UI-004',
        task: 'Klassifikation prüfen',
        processFamily: 'Prozessfamilie A',
        caseType: 'Falltyp A',
        confidence: 0.68,
        primaryRoute: 'Funktion A',
      },
    });

  it('keeps the original, records reason and consequences, and needs another person to release it', () => {
    const original = base();
    const corrected = correctEnvelope(original, {
      field: 'caseType',
      value: 'Falltyp B',
      actorId: 'fach-1',
      roles: ['ROLE_USER'],
      reason: { kind: 'misclassified', text: 'Merkmale passen zu Falltyp B' },
      at: '2026-12-10T08:00:00.000Z',
    });
    const consequences = correctionConsequences(original, {
      ...corrected,
      workIntent: { ...corrected.workIntent, primaryRoute: '' },
    });
    expect(consequences.bindingAction).toBe(false);
    expect(consequences.changed).toEqual(expect.arrayContaining(['route', 'readiness']));
    expect(consequences.before.route.primary).toBe('Funktion A');

    const entry = envelopeOf(corrected).corrections[0];
    expect(entry).toMatchObject({
      id: 'EC-1',
      value: 'Falltyp B',
      previous: 'Falltyp A',
      reason: { kind: 'misclassified', text: 'Merkmale passen zu Falltyp B' },
      learning: 'unreleased',
    });
    expect(corrected.workIntent.caseType).toBe('Falltyp A');
    expect(correctedIntent(corrected).caseType).toBe('Falltyp B');

    expect(() =>
      reviewEnvelopeCorrection(corrected, { id: 'EC-1', decision: 'approved', actorId: 'fach-1' })
    ).toThrow(expect.objectContaining({ code: 'CORRECTION_SAME_REVIEWER' }));
    const approved = reviewEnvelopeCorrection(corrected, {
      id: 'EC-1',
      decision: 'approved',
      actorId: 'review-2',
      roles: ['ROLE_MANAGEMENT_READ'],
      at: '2026-12-10T09:00:00.000Z',
    });
    expect(envelopeOf(approved).corrections[0]).toMatchObject({
      learning: 'released',
      review: { decision: 'approved', actorId: 'review-2' },
    });
    expect(() =>
      reviewEnvelopeCorrection(approved, { id: 'EC-1', decision: 'rejected', actorId: 'x' })
    ).toThrow(expect.objectContaining({ code: 'CORRECTION_ALREADY_REVIEWED' }));
  });

  it('a rejected correction stops applying and stays in the history', () => {
    const corrected = correctEnvelope(base(), {
      field: 'caseType',
      value: 'Falltyp B',
      actorId: 'fach-1',
      reason: { kind: 'misclassified', text: 'Begründung' },
    });
    const rejected = reviewEnvelopeCorrection(corrected, {
      id: 'EC-1',
      decision: 'rejected',
      actorId: 'review-2',
    });
    const envelope = envelopeOf(rejected);
    expect(envelope.caseType).toBe('Falltyp A');
    expect(envelope.origin.caseType).toBe('model');
    expect(envelope.corrections[0].learning).toBe('rejected');
  });

  it('a pending turn takes over corrections and reviews from the stored case', () => {
    const pending = base();
    const stored = reviewEnvelopeCorrection(
      correctEnvelope(pending, {
        field: 'caseType',
        value: 'Falltyp B',
        actorId: 'fach-1',
        reason: { kind: 'misclassified', text: 'Begründung' },
      }),
      { id: 'EC-1', decision: 'approved', actorId: 'review-2' }
    );
    const merged = withStoredCorrections(pending, stored);
    expect(envelopeOf(merged)).toMatchObject({ caseType: 'Falltyp B' });
    expect(envelopeOf(merged).corrections[0].learning).toBe('released');
  });
});
