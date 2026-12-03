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
