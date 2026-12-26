'use strict';

const { applyCaseUpdate, createCaseState, readinessOf } = require('../src/case-state');
const {
  OWNER_GAP,
  RESTRICTED,
  UNKNOWN,
  presentCaseCoreStatus,
  restrictedCaseCoreStatus,
} = require('../src/case-core-status');

const NOW = Date.UTC(2026, 11, 1, 10);
const FACTS = ['status', 'route', 'deadline', 'evidenceGaps', 'nextStep', 'reviewBoundary'];

function routedCase() {
  const state = applyCaseUpdate(
    createCaseState(),
    {
      workIntent: {
        object: 'Zählpunkt ZP-SYN-100',
        task: 'Messwert prüfen',
        processFamily: 'Messwesen',
        organisationRole: 'Messstellenbetreiber',
        caseType: 'Prüfung',
        primaryRoute: 'Funktion Messwesen',
        confidence: 0.9,
        deadline: '2026-12-04',
      },
      evidence: [{ ref: 'e1', kind: 'source_observed', source: 'Dokument SYN-1', content: 'x' }],
      nextActions: [
        {
          action: 'Messwert gegen Lastgang abgleichen',
          role: 'Funktion Messwesen',
          kind: 'reversible_check',
        },
      ],
    },
    { turn: 1 }
  );
  state.decisionRequest = { itemId: 'hitl-1', role: 'ROLE_LEAD' };
  return state;
}

// RFP FR-UI-002: the work list carries seven core facts per case.
describe('presentCaseCoreStatus', () => {
  test('carries the seven core facts derived from the detail-view helpers', () => {
    const state = routedCase();
    const core = presentCaseCoreStatus(state, { now: NOW });
    for (const fact of FACTS) expect(core[fact].label).toEqual(expect.any(String));
    expect(core.line).toEqual(expect.any(String));
    const readiness = readinessOf(state);
    expect(core.status).toMatchObject({
      level: readiness.level,
      allowedUse: readiness.allowedUse,
      label: `bereit für ${readiness.allowedUse}`,
      ruleVersion: readiness.ruleVersion,
    });
    expect(core.route).toMatchObject({
      label: 'Funktion Messwesen',
      responsibleFunction: 'Funktion Messwesen',
      ownerGap: false,
    });
    expect(core.deadline).toMatchObject({
      known: true,
      value: '2026-12-04',
      daysLeft: 3,
      label: '2026-12-04 (Frist in 3 Tagen)',
    });
    expect(core.evidenceGaps.count).toBe(readiness.missing.length);
    expect(core.nextStep).toMatchObject({
      source: 'task',
      label: 'Messwert gegen Lastgang abgleichen (Funktion: Funktion Messwesen)',
    });
    expect(core.reviewBoundary.pending).toEqual([
      expect.objectContaining({ kind: 'decision-escalation', role: 'ROLE_LEAD' }),
    ]);
    expect(core.reviewBoundary.blocked).toEqual(readiness.blocked);
    expect(core.line).toContain('Zuständig: Funktion Messwesen');
    expect(core.line).toContain('Frist: 2026-12-04');
  });

  test('names an unknown deadline and an owner gap explicitly instead of omitting them', () => {
    const state = applyCaseUpdate(
      createCaseState(),
      { workIntent: { object: 'Rechnung SYN-RE-7', task: 'prüfen' } },
      { turn: 1 }
    );
    const core = presentCaseCoreStatus(state, { now: NOW });
    expect(core.deadline).toMatchObject({ label: UNKNOWN, known: false, daysLeft: null });
    expect(core.route).toMatchObject({
      label: OWNER_GAP,
      responsibleFunction: OWNER_GAP,
      ownerGap: true,
    });
    expect(core.status.level).toBe('triage');
    expect(core.evidenceGaps.labels).toContain('eine benannte zuständige Stelle');
    expect(core.nextStep).toMatchObject({ source: 'readiness' });
    expect(core.line).toContain('Frist: ungeklärt');
    expect(core.line).toContain('Owner Gap');
  });

  test('a case without stored state still lists every fact as unknown', () => {
    const core = presentCaseCoreStatus(null, { now: NOW });
    expect(core.caseStateAvailable).toBe(false);
    expect(core.route.label).toBe(UNKNOWN);
    expect(core.deadline.label).toBe(UNKNOWN);
    for (const fact of FACTS) expect(core[fact].label).toBeTruthy();
  });

  test('a deadline without a fixed date stays text', () => {
    const state = applyCaseUpdate(
      createCaseState(),
      { workIntent: { object: 'Vorgang SYN-3', task: 'prüfen', deadline: 'Ende des Quartals' } },
      { turn: 1 }
    );
    expect(presentCaseCoreStatus(state, { now: NOW }).deadline).toMatchObject({
      known: true,
      daysLeft: null,
      label: 'Ende des Quartals (ohne festes Datum)',
    });
  });

  test('a summary-only viewer gets every content fact as not visible', () => {
    const state = routedCase();
    const core = presentCaseCoreStatus(state, { contentAllowed: false });
    expect(core).toEqual(restrictedCaseCoreStatus());
    expect(core.contentVisible).toBe(false);
    for (const fact of FACTS) expect(core[fact].label).toBe(RESTRICTED);
    const serialized = JSON.stringify(core);
    for (const secret of ['Messwesen', '2026-12-04', 'Lastgang', 'ROLE_LEAD', 'ZP-SYN-100'])
      expect(serialized).not.toContain(secret);
  });

  test('200 synthetic cases stay within a list budget', () => {
    const states = Array.from({ length: 200 }, (_, index) => {
      const state = routedCase();
      state.workIntent.object = `Zählpunkt ZP-SYN-${index}`;
      return state;
    });
    const started = performance.now();
    const cores = states.map((state) => presentCaseCoreStatus(state, { now: NOW }));
    const elapsed = performance.now() - started;
    expect(cores).toHaveLength(200);
    // Measured about 25-45 ms locally for 200 rows; the bound only catches an N-fold regression.
    expect(elapsed).toBeLessThan(1500);
  });
});
