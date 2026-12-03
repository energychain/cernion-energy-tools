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
