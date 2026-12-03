'use strict';

const gates = require('../src/review-gates');
const { normalizeModel, resolve } = require('../src/org-model');

describe('review gates (FR-GAT-001/002/003)', () => {
  const now = Date.parse('2026-12-01T08:00:00Z');

  it('has every gate kind configurable, on by default with evidence, decisions and deadline', () => {
    const catalog = gates.normalizeGates([
      { kind: 'financial', enabled: false },
      {
        kind: 'low_confidence',
        threshold: 0.8,
        responsibleRole: 'Fachkoordination',
        allowedDecisions: ['approve', 'reject'],
      },
    ]);
    expect(catalog.map((gate) => gate.kind)).toEqual(gates.GATE_KINDS);
    expect(catalog.find((gate) => gate.kind === 'financial').enabled).toBe(false);
    expect(catalog.find((gate) => gate.kind === 'low_confidence')).toMatchObject({
      threshold: 0.8,
      responsibleRole: 'Fachkoordination',
      allowedDecisions: ['approve', 'reject'],
    });
    expect(() => gates.normalizeGates([{ kind: 'mood' }])).toThrow('kind muss');
    expect(() => gates.normalizeGates([{ kind: 'legal', allowedDecisions: ['ignore'] }])).toThrow(
      'unbekannt'
    );
  });

  it('derives the gates from case signals with role, evidence, decisions, due date and escalation', () => {
    const model = normalizeModel({
      assignments: [
        {
          processFamily: 'Abrechnung',
          function: 'Abrechnung',
          rights: ['responsible', 'gate'],
          escalation: 'Leitung Kundenservice',
        },
      ],
      gates: [{ kind: 'financial', enabled: false }],
    });
    const resolved = resolve(model, { processFamily: 'Abrechnung' }, '2026-12-01');
    const signals = gates.signalsOf({
      confidence: 0.4,
      externalCommunication: true,
      relevance: ['financial', 'contractual', 'unknown'],
    });
    const found = gates.requiredGates(model.gates, signals, { resolved, now });
    expect(found.map((gate) => gate.kind)).toEqual([
      'low_confidence',
      'external_communication',
      'contractual',
    ]);
    expect(found[0]).toMatchObject({
      responsibleRole: 'Abrechnung',
      roleGap: false,
      escalation: 'Leitung Kundenservice',
      approval: 'required',
      dueBy: '2026-12-02T08:00:00.000Z',
    });
    expect(found[0].allowedDecisions).toEqual(gates.DECISIONS);
    expect(found[0].requiredEvidence.length).toBeGreaterThan(0);
  });

  it('names a role gap and never lets high confidence replace an approval', () => {
    const catalog = gates.normalizeGates();
    const found = gates.requiredGates(
      catalog,
      gates.signalsOf({ confidence: 0.99, productiveChange: true }),
      { now }
    );
    expect(found).toEqual([
      expect.objectContaining({ kind: 'productive_change', roleGap: true, approval: 'required' }),
    ]);
  });

  it('reads signals from the case view', () => {
    const signals = gates.caseSignals(
      {
        envelope: { confidence: 0.9, route: { ownerGap: true } },
        sourceComparison: [{ relation: 'contradicts' }, { relation: 'agrees' }],
      },
      { sensitive: true }
    );
    expect(signals).toMatchObject({ ownerGap: true, contradictions: 1, sensitive: true });
    expect(
      gates.requiredGates(gates.normalizeGates(), signals, { now }).map((gate) => gate.kind)
    ).toEqual(['low_confidence', 'contradictory_evidence', 'sensitive_data']);
  });
});
