'use strict';

// CET v1.0.0, synthetic end-to-end scenarios through the Workbench service: each turn is the case
// update the understanding would propose; the code decides, and the product surfaces (case state,
// backlog, Evidence-Readiness result and its rendering) are read back as a client reads them.
// Invented values only; no client, finance or market-partner data.
const { applyCaseUpdate, createCaseState } = require('../src/case-state');
const { createCaseBroker, auth } = require('./helpers/case-linking-broker');

const note = (ref, content) => ({
  ref,
  kind: 'user_reported',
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
const manager = auth('actor-lead', ['ROLE_USER', 'ROLE_PROCESS_OWNER']);

// What a client sees must never carry an internal role id or a commercial statement.
function expectClean(out) {
  const text = JSON.stringify(out);
  expect(text).not.toMatch(/ROLE_[A-Z]/);
  expect(out.result.commercialBoundary).toEqual(
    expect.objectContaining({ legalAdvice: false, price: null, offer: null })
  );
  expect(out.markdown).toMatch(/keine Rechtsberatung/i);
}

describe('v1 end-to-end scenarios (synthetic)', () => {
  let app;
  beforeAll(async () => {
    app = await createCaseBroker();
    await app.broker.start();
  });
  afterAll(() => app.cleanup());

  async function caseWith(reference) {
    const created = await app.create([{ kind: 'reference-a', value: reference }]);
    let state = createCaseState();
    const turn = async (delta) => {
      state = applyCaseUpdate(state, delta);
      await app.workbench.store.saveCaseState({
        tenantId: 'tenant-a',
        caseId: created.cetCaseId,
        caseState: state,
      });
      const read = { caseId: created.cetCaseId };
      return {
        state: await app.call('workbench.cases.state', read),
        readiness: await app.call('workbench.cases.evidenceReadiness', {
          ...read,
          mode: 'synthetic',
        }),
      };
    };
    return { caseId: created.cetCaseId, turn };
  }

  test('scenario A: a sent invoice is not done; the payment closes; a charge-back reopens with its reason', async () => {
    const CRITERIA = ['Zahlungseingang verbucht'];
    const { caseId, turn } = await caseWith('SYN-E2E-A');

    const sent = await turn({
      workIntent: {
        object: 'Rechnung SYN-A-1',
        task: 'Zahlung klären',
        processFamily: 'Abrechnung',
        primaryRoute: 'Buchhaltung',
      },
      evidence: [note('r1', 'Rechnung SYN-A-1 per E-Mail versendet.')],
      closureCriteria: CRITERIA,
      caseCore: core({
        lastSecuredStep: 'Rechnung versendet',
        targetState: 'Rechnung bezahlt und verbucht',
        blockerClass: 'rueckmeldung_extern',
        primaryNextAction: {
          action: 'Zahlungseingang prüfen',
          ownerRole: 'ROLE_TENANT_ADMIN',
          reviewDay: '',
        },
      }),
      lifecycleRequest: {
        kind: 'close',
        basis: 'Rechnung ist raus, damit ist das erledigt.',
        reason: '',
      },
    });
    expect(sent.state.core.lifecycle.state).toBe('open');
    expect(sent.readiness.result.closure.ready).toBe(false);
    expect(sent.readiness.result.evidence.missing).toContain('Beleg für: Zahlungseingang verbucht');
    expect(sent.readiness.result.blocker.class).toBe('rueckmeldung_extern');
    expect(sent.readiness.result.nextAction).toMatchObject({
      action: 'Zahlungseingang prüfen',
      reviewDayKind: 'proposed',
    });
    expect(sent.readiness.result.nextAction.role).toBe('Mandantenverantwortung');
    expectClean(sent.readiness);

    const backlog = await app.call('workbench.caseBacklog', {}, manager);
    const row = backlog.cases.find((item) => item.caseId === caseId);
    expect(row).toMatchObject({ state: 'open', blockerClass: 'rueckmeldung_extern' });
    expect(JSON.stringify(backlog)).not.toMatch(/actor-|@/);

    const paid = await turn({
      evidence: [note('z1', 'Zahlungseingang zu SYN-A-1 verbucht.')],
      closureCriteria: CRITERIA,
      closureEvidence: [{ criterion: CRITERIA[0], evidenceRefs: ['z1'] }],
      caseCore: core({ lastSecuredStep: 'Zahlungseingang verbucht', lastSecuredStepRefs: ['z1'] }),
      lifecycleRequest: { kind: 'close', basis: 'Zahlung ist da, Fall kann zu.', reason: '' },
    });
    expect(paid.state.core.lifecycle.state).toBe('closed');
    expect(paid.readiness.result.closure.ready).toBe(true);
    expect(paid.readiness.result.recommendation.value).toBe('park');
    expectClean(paid.readiness);

    const reopenedWithout = await turn({
      evidence: [],
      closureCriteria: CRITERIA,
      caseCore: core({}),
      lifecycleRequest: { kind: 'reopen', basis: '', reason: '' },
    });
    expect(reopenedWithout.state.core.lifecycle.state).toBe('closed');

    const reopened = await turn({
      evidence: [note('b1', 'Bank meldet Rückbuchung der Zahlung zu SYN-A-1.')],
      closureCriteria: CRITERIA,
      caseCore: core({ blockerClass: 'rueckmeldung_extern' }),
      lifecycleRequest: { kind: 'reopen', basis: '', reason: 'Zahlung zu SYN-A-1 zurückgebucht' },
    });
    expect(reopened.state.core.lifecycle.state).toBe('reopened');
    const lifecycle = reopened.state.core.lifecycle.history.filter(
      (entry) => entry.kind === 'lifecycle'
    );
    expect(lifecycle.map((entry) => entry.to)).toEqual(['closed', 'reopened']);
    expect(lifecycle.at(-1).reason).toBe('Zahlung zu SYN-A-1 zurückgebucht');
    expect(reopened.readiness.result.state.lifecycle).toBe('reopened');
    expectClean(reopened.readiness);
  });

  test('scenario B: a market communication case shows evidence, gap, contradiction and one next action', async () => {
    const CRITERIA = ['Bestätigung des Lieferbeginns durch den Netzbetreiber liegt vor'];
    const { turn } = await caseWith('SYN-E2E-B');

    const out = await turn({
      workIntent: {
        object: 'Lieferantenwechsel Marktlokation SYN-MALO-1',
        task: 'Lieferbeginn klären',
        processFamily: 'Marktkommunikation',
        primaryRoute: 'Marktkommunikation',
      },
      evidence: [
        note('m1', 'Anmeldung zur Marktlokation SYN-MALO-1 mit Lieferbeginn 01.02. versendet.'),
        note('m2', 'Antwort des Netzbetreibers nennt Lieferbeginn 01.03. für SYN-MALO-1.'),
      ],
      crossEvidence: [
        {
          leftRef: 'm1',
          rightRef: 'm2',
          relation: 'contradicts',
          difference: 'Lieferbeginn 01.02. gegen 01.03.',
          consequence: 'Belieferung ab 01.02. ungesichert',
          clarification: 'Welcher Lieferbeginn gilt für SYN-MALO-1?',
        },
      ],
      closureCriteria: CRITERIA,
      caseCore: core({
        lastSecuredStep: 'Anmeldung versendet',
        lastSecuredStepRefs: ['m1'],
        targetState: 'Lieferbeginn bestätigt',
        blockerClass: 'datenfehler',
        primaryNextAction: {
          action: 'Lieferbeginn mit dem Netzbetreiber abstimmen',
          ownerRole: 'Marktkommunikation',
          reviewDay: '',
        },
      }),
      lifecycleRequest: none,
    });
    const { result, markdown } = out.readiness;
    expect(result.evidence.present.length).toBeGreaterThanOrEqual(2);
    expect(result.evidence.contradictions).toEqual(['Welcher Lieferbeginn gilt für SYN-MALO-1?']);
    expect(result.evidence.missing).toContain(`Beleg für: ${CRITERIA[0]}`);
    expect(result.blocker.class).toBe('datenfehler');
    expect(result.nextAction).toMatchObject({
      action: 'Lieferbeginn mit dem Netzbetreiber abstimmen',
      role: 'Marktkommunikation',
    });
    expect(result.recommendation).toEqual(
      expect.objectContaining({ internal: true, value: 'pivot' })
    );
    expect(result.closure.ready).toBe(false);
    expect(result.audit.digest).toMatch(/^sha256:[\da-f]{64}$/);
    expect(markdown).toMatch(/Welcher Lieferbeginn gilt/);
    expectClean(out.readiness);
  });
});
