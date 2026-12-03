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
