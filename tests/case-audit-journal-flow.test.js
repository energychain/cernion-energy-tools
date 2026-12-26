'use strict';

const path = require('node:path');
const { createCaseBroker } = require('./helpers/case-linking-broker');
const { applyCaseUpdate, createCaseState, readinessOf } = require('../src/case-state');
const { applyOrgRoute } = require('../src/org-routing');
const { requestDecision } = require('../src/routing-triage');
const { CASE_AUDIT_CATEGORIES } = require('../src/case-audit-journal');

// RFP FR-AUD-001 on a broker with the real domain router, workbench and HITL services: the
// synthetic case SYN-AUD-001 runs from its signal to its closing, and the journal shows every
// category in order with an intact chain.
const actor = (userId, roles) => ({
  tenantId: 'tenant-a',
  authUser: { userId, tenantId: 'tenant-a', roles },
});
const caseworker = actor('actor-a', ['ROLE_ALPHA']);
const reviewer = actor('actor-b', ['ROLE_BETA']);
const decider = actor('actor-c', ['ROLE_DECIDER']);

const orgRoute = {
  version: 3,
  primary: { function: 'Funktion A', rights: ['responsible', 'execute'] },
  acting: { function: 'Funktion A', as: 'primary', rights: ['responsible', 'execute'] },
  deputies: [],
  competences: [{ function: 'Funktion Entscheid', rights: ['decide', 'gate'] }],
  escalation: 'Funktion Entscheid',
  gaps: [],
};

describe('case audit journal flow (SYN-AUD-001)', () => {
  let app;
  const env = { ...process.env };
  beforeAll(async () => {
    process.env.CET_DECISION_ROLE = 'ROLE_DECIDER';
    app = await createCaseBroker();
    const hitl = require('../services/hitl.service');
    app.broker.createService({
      ...hitl,
      settings: { ...hitl.settings, dbPath: path.join(app.dir, 'hitl') },
    });
    app.broker.createService({ name: 'org-model', actions: { resolve: () => orgRoute } });
    await app.broker.start();
  });
  afterAll(async () => {
    await app.cleanup();
    process.env = env;
  });

  const caseState = (caseId) => app.workbench.store.getCaseState({ tenantId: 'tenant-a', caseId });
  async function until(check) {
    for (let attempt = 0; attempt < 50; attempt++) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('condition not reached');
  }

  test('signal to closing: gates block, the decision is written back, the chain verifies', async () => {
    // Turn with a decision need: the router journals signal, classification and routing.
    const created = await app.call(
      'domain-router.classify',
      {
        userRequest: 'SYN-AUD-001: Freigabe für Objekt Nord vorbereiten',
        disableKnowledgeRouting: true,
        knownContext: { identifiers: [{ kind: 'reference-a', value: 'SYN-AUD-001' }] },
      },
      caseworker
    );
    const caseId = created.cetCaseId;
    const opened = applyCaseUpdate(
      createCaseState(),
      {
        workIntent: { object: 'Objekt Nord', task: 'Freigabe vorbereiten', processFamily: 'P-A' },
        evidence: [{ ref: 'r', kind: 'source_observed', source: 'Liste', content: 'Wert 4' }],
        decisionUpdates: [{ statement: 'Freigabe Objekt Nord', status: 'open', evidenceRefs: [] }],
      },
      { turn: 1 }
    );
    const routed = await applyOrgRoute({ call: async () => orgRoute }, {}, opened);
    const decided = await requestDecision(
      { call: (name, params, options) => app.broker.call(name, params, options) },
      caseworker,
      { caseId, caseState: routed }
    );
    expect(decided.caseState.decisionRequest.itemId).toBeTruthy();
    expect(readinessOf(decided.caseState).level).toBe('decision');
    await app.workbench.store.saveCaseState({
      tenantId: 'tenant-a',
      caseId,
      caseState: decided.caseState,
    });

    await app.call(
      'workbench.cases.attachEvidence',
      {
        caseId,
        sourceType: 'manual_metadata',
        label: 'Liste SYN-AUD-001',
        fileHash: 'sha256:syn-aud-001',
      },
      caseworker
    );
    const corrected = await app.call(
      'workbench.cases.correct',
      {
        caseId,
        field: 'caseType',
        value: 'Falltyp B',
        reasonKind: 'misclassified',
        reason: 'Merkmale passen zu Falltyp B',
      },
      caseworker
    );
    // The correction is not yet reviewed: closing is refused.
    await expect(
      app.call('workbench.cases.close', { caseId, reason: 'erledigt' }, caseworker)
    ).rejects.toMatchObject({ code: 409, data: { blockers: expect.any(Array) } });
    await app.call(
      'workbench.cases.reviewCorrection',
      { caseId, correctionId: corrected.correction.id, decision: 'approved' },
      reviewer
    );
    // The decision gate is still open: closing is refused again, and journaled.
    const blocked = await app
      .call('workbench.cases.close', { caseId, reason: 'erledigt' }, caseworker)
      .catch((error) => error);
    expect(blocked.code).toBe(409);
    expect(blocked.data.blockers).toEqual([
      expect.objectContaining({ kind: 'gate_open', gate: 'decisionRequest' }),
    ]);

    await app.broker.call(
      'hitl.approve',
      { id: decided.caseState.decisionRequest.itemId, comment: 'Freigabe im Rahmen' },
      { meta: decider }
    );
    await until(async () => (await caseState(caseId))?.decisionRequest?.status);
    const written = await caseState(caseId);
    expect(written.decisionRequest).toMatchObject({
      status: 'approved',
      actorId: 'actor-c',
      reason: 'Freigabe im Rahmen',
      at: expect.any(String),
    });
    expect(readinessOf(written).level).not.toBe('decision');

    const closed = await app.call(
      'workbench.cases.close',
      { caseId, reason: 'Freigabe erteilt, Fall erledigt' },
      caseworker
    );
    expect(closed).toMatchObject({ closed: true });
    const summary = await app.call('workbench.cases.get', { caseId }, caseworker);
    expect(summary.status).toBe('closed');

    const audit = await app.call('workbench.cases.audit', { caseId }, caseworker);
    const categories = audit.entries.map((entry) => entry.category);
    expect(new Set(categories)).toEqual(new Set(CASE_AUDIT_CATEGORIES));
    expect(categories.filter((category) => category === 'closing_rejected')).toHaveLength(2);
    expect(audit.entries.map((entry) => entry.seq)).toEqual(categories.map((_, i) => i + 1));
    const times = audit.entries.map((entry) => entry.at);
    expect([...times].sort((a, b) => a.localeCompare(b))).toEqual(times);
    expect(audit.verify).toMatchObject({
      chainIntact: true,
      missingCategories: [],
      referencesResolvable: true,
    });
    const gate = audit.entries.find((entry) => entry.category === 'gate_decision');
    expect(gate).toMatchObject({
      actorId: 'actor-c',
      roles: expect.arrayContaining(['ROLE_DECIDER']),
      outcome: expect.objectContaining({ status: 'approved', reason: 'Freigabe im Rahmen' }),
    });
    const review = audit.entries.find((entry) => entry.category === 'correction_review');
    expect(review).toMatchObject({ actorId: 'actor-b', objectRef: 'correction:EC-1' });
    expect(audit.entries.every((entry) => entry.versions && entry.readinessRuleVersion)).toBe(true);
    expect(JSON.stringify(audit.entries)).not.toContain('Objekt Nord vorbereiten');

    // A repeated close changes nothing; a second resolved event writes nothing twice.
    await app.call('workbench.cases.close', { caseId, reason: 'nochmals' }, caseworker);
    const again = await app.call('workbench.cases.audit', { caseId }, caseworker);
    expect(again.entries).toHaveLength(audit.entries.length);
  });

  test('a gate resolved while its event was missed is reconciled at closing', async () => {
    const created = await app.call(
      'domain-router.classify',
      { userRequest: 'SYN-AUD-002: zweiter Fall', disableKnowledgeRouting: true },
      caseworker
    );
    const caseId = created.cetCaseId;
    const opened = applyCaseUpdate(
      createCaseState(),
      {
        workIntent: { object: 'Objekt Süd', task: 'Freigabe vorbereiten', processFamily: 'P-A' },
        evidence: [{ ref: 'r', kind: 'source_observed', source: 'Liste', content: 'Wert 5' }],
        decisionUpdates: [{ statement: 'Freigabe Objekt Süd', status: 'open', evidenceRefs: [] }],
      },
      { turn: 1 }
    );
    const routed = await applyOrgRoute({ call: async () => orgRoute }, {}, opened);
    const decided = await requestDecision(
      { call: (name, params, options) => app.broker.call(name, params, options) },
      caseworker,
      { caseId, caseState: routed }
    );
    // The resolved event arrives before the case state holds the request: nothing to write back.
    await app.broker.call(
      'hitl.approve',
      { id: decided.caseState.decisionRequest.itemId, comment: 'Freigabe' },
      { meta: decider }
    );
    await app.workbench.store.saveCaseState({
      tenantId: 'tenant-a',
      caseId,
      caseState: decided.caseState,
    });
    await app.call('workbench.cases.close', { caseId, reason: 'erledigt' }, caseworker);
    expect((await caseState(caseId)).decisionRequest.status).toBe('approved');
    const audit = await app.call('workbench.cases.audit', { caseId }, caseworker);
    expect(audit.entries.map((entry) => entry.category).slice(-2)).toEqual([
      'gate_decision',
      'closing',
    ]);
  });

  test('another tenant reads no journal', async () => {
    const created = await app.call(
      'domain-router.classify',
      { userRequest: 'SYN-AUD-003: dritter Fall', disableKnowledgeRouting: true },
      caseworker
    );
    await expect(
      app.call(
        'workbench.cases.audit',
        { caseId: created.cetCaseId },
        {
          tenantId: 'tenant-b',
          authUser: { userId: 'x', tenantId: 'tenant-b', roles: ['ROLE_ALPHA'] },
        }
      )
    ).rejects.toBeTruthy();
  });
});
