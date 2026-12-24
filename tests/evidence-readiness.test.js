'use strict';

// Release contract v1: the Evidence-Readiness result is built from the real case file only.
// Synthetic, invented values; no client, finance or market-partner data.
const { applyCaseUpdate, createCaseState } = require('../src/case-state');
const {
  evidenceReadinessResult,
  renderMarkdown,
  readableRole,
  recommendationOf,
} = require('../src/evidence-readiness');
const { createCaseBroker, auth } = require('./helpers/case-linking-broker');

const CRITERIA = ['Zahlungseingang verbucht'];
const note = (ref, content, kind = 'user_reported') => ({
  ref,
  kind,
  source: 'Nachricht der Person',
  content,
  timeRef: '',
  scope: '',
});
const core = (overrides) => ({
  lastSecuredStep: '',
  lastSecuredStepRefs: [],
  targetState: '',
  blockerClass: 'keiner',
  primaryNextAction: { action: '', ownerRole: '', reviewDay: '' },
  ...overrides,
});
const none = { kind: 'none', basis: '', reason: '' };
const doc = (state, updatedAt = '2027-01-12T09:00:00.000Z') => ({
  tenantId: 'tenant-syn',
  caseId: 'case-syn-1',
  createdAt: '2027-01-04T09:00:00.000Z',
  updatedAt,
  caseState: state,
});
const NOW = Date.parse('2027-01-14T10:00:00.000Z');

function invoiceSent() {
  return applyCaseUpdate(createCaseState(), {
    workIntent: {
      object: 'Rechnung SYN-R-1',
      task: 'Zahlung klären',
      processFamily: 'Abrechnung',
      primaryRoute: 'Buchhaltung',
    },
    evidence: [note('r1', 'Rechnung SYN-R-1 per E-Mail versendet.')],
    closureCriteria: CRITERIA,
    caseCore: core({
      targetState: 'Rechnung bezahlt und verbucht',
      blockerClass: 'rueckmeldung_extern',
      primaryNextAction: {
        action: 'Zahlungseingang prüfen',
        ownerRole: 'ROLE_TENANT_ADMIN',
        reviewDay: '2027-01-20',
      },
    }),
    lifecycleRequest: { kind: 'close', basis: 'Rechnung ist raus.', reason: '' },
  });
}

describe('evidence-readiness result from a case file', () => {
  test('a sent invoice stays open: payment evidence is missing, closure is not ready', () => {
    const result = evidenceReadinessResult(doc(invoiceSent()), { now: NOW, mode: 'synthetic' });
    expect(result).toMatchObject({
      format: 'evidence-readiness-result',
      mode: 'synthetic',
      state: { lifecycle: 'open', targetState: 'Rechnung bezahlt und verbucht' },
      blocker: { class: 'rueckmeldung_extern', label: 'wartet auf eine externe Rückmeldung' },
      nextAction: {
        action: 'Zahlungseingang prüfen',
        reviewDay: '2027-01-20',
        reviewDayKind: 'named',
      },
      aging: { openDays: 10, idleDays: 2, overdue: false },
      closure: { ready: false, criteria: [{ criterion: CRITERIA[0], evidenced: false }] },
      recommendation: { internal: true, value: 'park' },
      commercialBoundary: { legalAdvice: false, price: null, offer: null },
    });
    expect(result.evidence.missing).toContain('Beleg für: Zahlungseingang verbucht');
    expect(result.evidence.present[0]).toMatchObject({
      summary: 'Rechnung SYN-R-1 per E-Mail versendet.',
      origin: 'Nachricht der Person',
      reliability: 'user_reported',
    });
  });

  test('no internal role id and no tenant or case id reaches the result', () => {
    const result = evidenceReadinessResult(doc(invoiceSent()), { now: NOW });
    const json = JSON.stringify(result);
    expect(json).not.toMatch(/ROLE_/);
    expect(json).not.toMatch(/tenant-syn|case-syn-1/);
    expect(result.nextAction.role).toBe('Mandantenverantwortung');
    expect(result.reference.tenantRef).toMatch(/^t-[0-9a-f]{16}$/);
    expect(renderMarkdown(result)).not.toMatch(/ROLE_/);
  });

  test('payment evidence closes the case; a reversal reopens it with its reason in the history', () => {
    let state = invoiceSent();
    state = applyCaseUpdate(state, {
      evidence: [note('z1', 'Zahlungseingang zu SYN-R-1 verbucht.')],
      closureCriteria: CRITERIA,
      closureEvidence: [{ criterion: CRITERIA[0], evidenceRefs: ['z1'] }],
      caseCore: core({ lastSecuredStep: 'Zahlungseingang verbucht', lastSecuredStepRefs: ['z1'] }),
      lifecycleRequest: { kind: 'close', basis: 'Zahlung ist da.', reason: '' },
    });
    const closed = evidenceReadinessResult(doc(state), { now: NOW });
    expect(closed.state.lifecycle).toBe('closed');
    expect(closed.closure).toEqual({
      ready: true,
      criteria: [{ criterion: CRITERIA[0], evidenced: true }],
    });
    expect(closed.recommendation.value).toBe('park');
    state = applyCaseUpdate(state, {
      evidence: [note('b1', 'Bank meldet Rückbuchung zu SYN-R-1.')],
      closureCriteria: CRITERIA,
      caseCore: core({ blockerClass: 'rueckmeldung_extern' }),
      lifecycleRequest: { kind: 'reopen', basis: '', reason: 'Zahlung zurückgebucht' },
    });
    const reopened = evidenceReadinessResult(doc(state), { now: NOW });
    expect(reopened.state.lifecycle).toBe('reopened');
    expect(reopened.history.map((row) => row.event)).toEqual(
      expect.arrayContaining(['Status open → closed', 'Status closed → reopened'])
    );
    expect(reopened.history.find((row) => row.event.endsWith('reopened')).reason).toBe(
      'Zahlung zurückgebucht'
    );
    expect(reopened.audit.digest).not.toBe(closed.audit.digest);
    expect(reopened.audit.stateTurn).toBeGreaterThan(closed.audit.stateTurn);
  });

  test('an overdue review day turns waiting into continue and is marked overdue', () => {
    const result = evidenceReadinessResult(doc(invoiceSent()), {
      now: Date.parse('2027-01-25T10:00:00.000Z'),
    });
    expect(result.aging.overdue).toBe(true);
    expect(result.recommendation.value).toBe('continue');
  });

  test('a proposed review day is marked as proposed, never as a deadline', () => {
    const state = applyCaseUpdate(createCaseState(), {
      workIntent: { object: 'Lieferantenwechsel SYN-LW-2', task: 'prüfen' },
      evidence: [note('a1', 'Anmeldung SYN-LW-2 liegt vor.')],
      caseCore: core({
        blockerClass: 'angabe_fehlt',
        primaryNextAction: {
          action: 'Zählpunkt erfragen',
          ownerRole: 'Fachbearbeitung',
          reviewDay: '',
        },
      }),
      lifecycleRequest: none,
    });
    const result = evidenceReadinessResult(doc(state), { now: NOW });
    expect(result.nextAction.reviewDayKind).toBe('proposed');
    expect(result.nextAction.reviewDay).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(renderMarkdown(result)).toMatch(/Wiedervorlage: \d{4}-\d{2}-\d{2} \(vorgeschlagen\)/);
  });

  test('an empty case is recommended for kill, without inventing anything', () => {
    const result = evidenceReadinessResult(doc(createCaseState()), { now: NOW });
    expect(result.recommendation.value).toBe('kill');
    expect(result.evidence.present).toEqual([]);
    expect(result.nextAction).toEqual({
      action: null,
      role: null,
      reviewDay: null,
      reviewDayKind: 'none',
    });
    expect(result.purpose.summary).toBe('nicht benannt');
  });

  test('contradictions lead to pivot', () => {
    expect(
      recommendationOf({
        state: { workIntent: { task: 'prüfen' } },
        core: { lifecycle: { state: 'open' }, blockerClass: 'keiner' },
        evidence: { present: [{}], contradictions: ['Zählpunkt weicht ab'] },
        readiness: { level: 'review' },
        overdue: false,
      }).value
    ).toBe('pivot');
  });

  test('an unknown mode falls back to internal test data', () => {
    expect(evidenceReadinessResult(doc(invoiceSent()), { now: NOW, mode: 'productive' }).mode).toBe(
      'internal_test'
    );
  });

  test('the readable rendering carries the commercial boundary', () => {
    const md = renderMarkdown(
      evidenceReadinessResult(doc(invoiceSent()), { now: NOW, mode: 'synthetic' })
    );
    expect(md).toMatch(/keine Rechtsberatung, keine Freigabe eines Prozesses/);
    expect(md).toMatch(/keine produktiven Kundendaten/);
    expect(md).toMatch(/Abschlussbereit: nein/);
    expect(md).not.toMatch(/€|Preis|Angebot:/);
  });

  test('role labels: the most specific product role, else a neutral name', () => {
    expect(readableRole('ROLE_USER')).toBe('Fachbearbeitung');
    expect(readableRole('ROLE_PROCESS_OWNER')).toBe('Prozessverantwortung');
    expect(readableRole('Triage an ROLE_UNKNOWN_X')).toBe('Triage an zuständige Funktion');
    expect(readableRole('')).toBeNull();
  });
});

describe('GET /api/workbench/cases/:caseId/evidence-readiness', () => {
  let app;
  beforeAll(async () => {
    app = await createCaseBroker();
    await app.broker.start();
  });
  afterAll(() => app.cleanup());

  test('returns the result and its readable rendering for a visible case', async () => {
    const created = await app.create([{ kind: 'reference-a', value: 'ANON-ERR-1' }]);
    await app.workbench.store.saveCaseState({
      tenantId: 'tenant-a',
      caseId: created.cetCaseId,
      caseState: invoiceSent(),
    });
    const out = await app.call('workbench.cases.evidenceReadiness', {
      caseId: created.cetCaseId,
      mode: 'synthetic',
    });
    expect(out.result).toMatchObject({ format: 'evidence-readiness-result', mode: 'synthetic' });
    expect(out.result.aging.openDays).toBe(0);
    expect(out.markdown).toMatch(/^# Evidence-Readiness-Ergebnis/);
    expect(JSON.stringify(out)).not.toContain(created.cetCaseId);
  });

  test('another tenant does not read the result', async () => {
    const created = await app.create([{ kind: 'reference-a', value: 'ANON-ERR-2' }]);
    await app.workbench.store.saveCaseState({
      tenantId: 'tenant-a',
      caseId: created.cetCaseId,
      caseState: invoiceSent(),
    });
    await expect(
      app.call(
        'workbench.cases.evidenceReadiness',
        { caseId: created.cetCaseId },
        auth('actor-x', ['ROLE_ALPHA'], 'tenant-b')
      )
    ).rejects.toBeTruthy();
  });
});
