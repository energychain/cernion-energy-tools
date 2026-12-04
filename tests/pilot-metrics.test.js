'use strict';

const { pilotMetrics, caseFacts } = require('../src/pilot-metrics');

const env = { CET_METRICS_MIN_GROUP: '3' };
const doc = ({
  family = 'Abrechnung',
  route = '',
  basis = '',
  corrections = [],
  triage = false,
  minutes = null,
  violations = [],
} = {}) => ({
  createdAt: '2026-12-04T08:00:00.000Z',
  firstRoutedAt:
    minutes == null
      ? null
      : new Date(Date.parse('2026-12-04T08:00:00.000Z') + minutes * 60000).toISOString(),
  caseState: {
    workIntent: { object: 'Rechnung', task: 'prüfen', processFamily: family, primaryRoute: route },
    envelopeCorrections: corrections.map((field) => ({ field })),
    triageRequest: triage ? { id: 'h1' } : undefined,
    violations: violations.map((rule) => ({ rule })),
    routeBasis: basis,
  },
});

describe('pilot metrics', () => {
  it('reports nothing below the minimum group size', () => {
    const out = pilotMetrics([doc(), doc()], { env });
    expect(out).toMatchObject({ suppressed: true, minGroupSize: 3, groups: [] });
  });

  it('aggregates per process family without persons', () => {
    const docs = [
      doc({ route: 'Abrechnung', minutes: 10 }),
      doc({ route: 'Abrechnung', minutes: 30, corrections: ['processFamily'] }),
      doc({ triage: true, violations: ['silent_task_drop'] }),
      doc({ family: 'Messwesen', route: 'Messwesen', minutes: 5 }),
    ];
    const out = pilotMetrics(docs, { env });
    expect(out.suppressed).toBe(false);
    expect(out.total).toMatchObject({
      cases: 4,
      routed: 3,
      routingCoverage: 0.75,
      openResponsibility: 1,
      handedToTriage: 1,
      casesWithCorrection: 1,
    });
    expect(out.total.medianHandoverMinutes).toBe(10);
    expect(out.total.correctionsByField).toEqual({ processFamily: 1 });
    expect(out.total.preventedViolations).toEqual({ silent_task_drop: 1 });
    const families = out.groups.map((row) => row.processFamily);
    expect(families).toContain('Abrechnung');
    expect(families).not.toContain('Messwesen');
    expect(out.groups.find((row) => row.cases === null)).toBeTruthy();
    expect(JSON.stringify(out)).not.toMatch(/actor|userId|user_id/);
  });

  it('derives facts from a stored case', () => {
    expect(caseFacts(doc({ route: 'Abrechnung', minutes: 2 }))).toMatchObject({
      routed: true,
      ownerGap: false,
      handoverMs: 120000,
    });
  });
});
