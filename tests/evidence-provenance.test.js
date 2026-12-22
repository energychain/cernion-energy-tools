'use strict';

const { createCaseBroker, auth } = require('./helpers/case-linking-broker');
const {
  applyCaseUpdate,
  createCaseState,
  provenanceOf,
  readinessOf,
  reviewEvidenceItem,
  withStoredCorrections,
} = require('../src/case-state');

// RFP FR-EVI-003: every evidence item carries source, capture time, validity scope, reliability
// and responsible role; a missing part is named, never invented.
const intent = {
  workIntent: { object: 'Vorgang A', task: 'einordnen', primaryRoute: 'Funktion A' },
};
const seen = (extra = {}) => ({
  ref: 'n1',
  kind: 'source_observed',
  source: 'Dokument A',
  content: 'Wert 12 im Zeitraum 1',
  timeRef: 'Zeitraum 1',
  scope: 'Objekt A',
  ...extra,
});

describe('evidence provenance in the case record (FR-EVI-003)', () => {
  test('the capture time is set once and kept when later turns update the case', () => {
    let state = applyCaseUpdate(
      createCaseState(),
      { ...intent, evidence: [seen()] },
      { turn: 1, at: '2026-12-22T08:00:00.000Z', actorId: 'actor-a' }
    );
    state = applyCaseUpdate(
      state,
      { evidence: [seen({ ref: 'n2', content: 'Wert 13' })] },
      { turn: 2, at: '2026-12-22T09:00:00.000Z', actorId: 'actor-a' }
    );
    expect(state.evidence[0]).toMatchObject({
      capturedAt: '2026-12-22T08:00:00.000Z',
      capturedBy: 'actor-a',
    });
    expect(state.evidence[1].capturedAt).toBe('2026-12-22T09:00:00.000Z');
    // Without a given time the clock of the update is used.
    const now = applyCaseUpdate(createCaseState(), { evidence: [seen()] }, { turn: 1 });
    expect(Number.isNaN(Date.parse(now.evidence[0].capturedAt))).toBe(false);
  });

  test('an older item without capture time shows its turn and null, never an invented time', () => {
    const state = applyCaseUpdate(
      createCaseState(),
      { ...intent, evidence: [seen()] },
      { turn: 1 }
    );
    delete state.evidence[0].capturedAt;
    const [item] = provenanceOf(state).evidence;
    expect(item).toMatchObject({ turn: 1, capturedAt: null, status: 'incomplete' });
    expect(item.missing).toContain('capturedAt');
  });

  test('scope, reliability and responsible role are in the view; the role comes from the route', () => {
    const state = applyCaseUpdate(
      createCaseState(),
      {
        ...intent,
        evidence: [
          seen(),
          { ref: 'n2', kind: 'user_reported', source: 'Nachricht', content: 'gesagt', scope: 'B' },
          { ref: 'n3', kind: 'derived', source: 'Ableitung', content: 'gefolgert', scope: 'C' },
        ],
      },
      { turn: 1, at: '2026-12-22T08:00:00.000Z' }
    );
    const [document, message, inference] = provenanceOf(state).evidence;
    expect(document).toMatchObject({
      source: 'Dokument A',
      capturedAt: '2026-12-22T08:00:00.000Z',
      timeRef: 'Zeitraum 1',
      scope: 'Objekt A',
      reliability: 'source_observed',
      responsibleRole: 'Funktion A',
      responsibleRoleBasis: 'case_route',
      status: 'complete',
      missing: [],
      supportsReadiness: true,
    });
    expect(message).toMatchObject({ reliability: 'user_reported', supportsReadiness: false });
    expect(inference).toMatchObject({ reliability: 'derived', supportsReadiness: false });
  });

  test('without a named responsibility the role stays empty and is listed as missing', () => {
    const state = applyCaseUpdate(
      createCaseState(),
      { workIntent: { object: 'Vorgang A', task: 'einordnen' }, evidence: [seen()] },
      { turn: 1, at: '2026-12-22T08:00:00.000Z' }
    );
    const [item] = provenanceOf(state).evidence;
    expect(item).toMatchObject({ responsibleRole: null, status: 'incomplete' });
    expect(item.missing).toEqual(['responsibleRole']);
  });

  test('an item without scope or with an unknown kind is incomplete and names what is missing', () => {
    const state = applyCaseUpdate(
      createCaseState(),
      { ...intent, evidence: [seen({ scope: '' })] },
      { turn: 1, at: '2026-12-22T08:00:00.000Z' }
    );
    state.evidence.push({ ...state.evidence[0], id: 'E2', kind: 'other', scope: 'Objekt A' });
    const [unscoped, unknown] = provenanceOf(state).evidence;
    expect(unscoped).toMatchObject({ status: 'incomplete', missing: ['scope'] });
    expect(unscoped.supportsReadiness).toBe(false);
    expect(unknown).toMatchObject({ reliability: 'unknown', missing: ['reliability'] });
  });
});

describe('readiness counts only complete evidence (FR-EVI-003)', () => {
  test('a seen item without validity scope does not lift the case out of review', () => {
    const state = applyCaseUpdate(
      createCaseState(),
      { ...intent, evidence: [seen({ scope: '' })] },
      { turn: 1 }
    );
    const readiness = readinessOf(state);
    expect(readiness.level).toBe('review');
    expect(readiness.missing).toContain(
      'der Gültigkeitsbereich der gesehenen oder bestätigten Belege'
    );
    expect(readiness.met).not.toContain('Beleg in einer Quelle gesehen oder bestätigt');
  });

  test('one complete item keeps the level although other items lack their scope', () => {
    const state = applyCaseUpdate(
      createCaseState(),
      { ...intent, evidence: [seen({ scope: '' }), seen({ ref: 'n2', content: 'Wert 14' })] },
      { turn: 1 }
    );
    expect(readinessOf(state).level).toBe('processing');
  });

  test('a rejected item no longer counts; a confirmed statement of a person does', () => {
    let state = applyCaseUpdate(
      createCaseState(),
      { ...intent, evidence: [seen()] },
      { turn: 1, actorId: 'actor-a' }
    );
    expect(readinessOf(state).level).toBe('processing');
    state = reviewEvidenceItem(state, {
      evidenceId: 'E1',
      decision: 'rejected',
      reason: 'Falsches Dokument',
      actorId: 'actor-b',
      roles: ['ROLE_B'],
    });
    expect(readinessOf(state).level).toBe('review');
    expect(provenanceOf(state).evidence[0]).toMatchObject({ reliability: 'rejected' });

    let told = applyCaseUpdate(
      createCaseState(),
      {
        ...intent,
        evidence: [
          { ref: 'n1', kind: 'user_reported', source: 'Nachricht', content: 'X', scope: 'A' },
        ],
      },
      { turn: 1, actorId: 'actor-a' }
    );
    expect(readinessOf(told).level).toBe('review');
    told = reviewEvidenceItem(told, {
      evidenceId: 'E1',
      decision: 'confirmed',
      reason: 'Im System nachgesehen',
      actorId: 'actor-b',
      roles: ['ROLE_B'],
    });
    expect(readinessOf(told).level).toBe('processing');
  });
});

describe('confirmation of one evidence item (FR-EVI-003)', () => {
  const base = () =>
    applyCaseUpdate(
      createCaseState(),
      { ...intent, evidence: [seen()] },
      { turn: 1, at: '2026-12-22T08:00:00.000Z', actorId: 'actor-a' }
    );

  test('is its own event with actor, roles, time and fingerprint; the item stays unchanged', () => {
    const state = reviewEvidenceItem(base(), {
      evidenceId: 'E1',
      decision: 'confirmed',
      reason: 'Original geprüft',
      actorId: 'actor-b',
      roles: ['ROLE_B', 'ROLE_C'],
      role: 'ROLE_C',
      at: '2026-12-22T10:00:00.000Z',
    });
    const provenance = provenanceOf(state);
    expect(provenance.evidenceReviews).toEqual([
      {
        id: 'ER-1',
        evidenceId: 'E1',
        fingerprint: provenance.evidence[0].fingerprint,
        decision: 'confirmed',
        reason: 'Original geprüft',
        actorId: 'actor-b',
        roles: ['ROLE_B', 'ROLE_C'],
        role: 'ROLE_C',
        at: '2026-12-22T10:00:00.000Z',
        turn: 1,
      },
    ]);
    expect(provenance.evidence[0]).toMatchObject({
      kind: 'source_observed',
      layer: 'extraction',
      reliability: 'confirmed',
      responsibleRole: 'ROLE_C',
      responsibleRoleBasis: 'confirmation',
      reviewId: 'ER-1',
      capturedAt: '2026-12-22T08:00:00.000Z',
    });
  });

  test('needs another person, a reason and a known item', () => {
    const input = { evidenceId: 'E1', decision: 'confirmed', reason: 'geprüft' };
    expect(() => reviewEvidenceItem(base(), { ...input, actorId: 'actor-a' })).toThrow(
      expect.objectContaining({ code: 'EVIDENCE_SAME_REVIEWER' })
    );
    expect(() => reviewEvidenceItem(base(), { ...input, actorId: 'actor-b', reason: '' })).toThrow(
      expect.objectContaining({ code: 'EVIDENCE_REASON_MISSING' })
    );
    expect(() =>
      reviewEvidenceItem(base(), { ...input, evidenceId: 'E9', actorId: 'actor-b' })
    ).toThrow(expect.objectContaining({ code: 'EVIDENCE_NOT_FOUND' }));
    expect(() =>
      reviewEvidenceItem(base(), { ...input, decision: 'maybe', actorId: 'actor-b' })
    ).toThrow(expect.objectContaining({ code: 'EVIDENCE_DECISION_INVALID' }));
  });

  test('a review made while a turn was pending is carried over into that turn', () => {
    const pending = base();
    const stored = reviewEvidenceItem(pending, {
      evidenceId: 'E1',
      decision: 'confirmed',
      reason: 'geprüft',
      actorId: 'actor-b',
    });
    const carried = withStoredCorrections(pending, stored);
    expect(carried.evidenceReviews).toHaveLength(1);
    expect(withStoredCorrections(pending, base())).toBe(pending);
  });
});

describe('POST /api/workbench/cases/:caseId/evidence/:evidenceId/review', () => {
  let app;
  const previous = process.env.CET_EVIDENCE_REVIEW_ROLES;
  beforeAll(async () => {
    app = await createCaseBroker();
    await app.broker.start();
  });
  afterAll(() => app.cleanup());
  afterEach(() => {
    if (previous === undefined) delete process.env.CET_EVIDENCE_REVIEW_ROLES;
    else process.env.CET_EVIDENCE_REVIEW_ROLES = previous;
  });

  async function storedCase(value) {
    const created = await app.create([{ kind: 'reference-a', value }]);
    await app.workbench.store.saveCaseState({
      tenantId: 'tenant-a',
      caseId: created.cetCaseId,
      caseState: applyCaseUpdate(
        createCaseState(),
        { ...intent, evidence: [seen()] },
        { turn: 1, at: '2026-12-22T08:00:00.000Z', actorId: 'actor-a' }
      ),
    });
    return created.cetCaseId;
  }

  test('records the confirmation and shows it in the case state export', async () => {
    const caseId = await storedCase('ANON-EVI3-1');
    const input = { caseId, evidenceId: 'E1', decision: 'confirmed', reason: 'Original geprüft' };
    await expect(app.call('workbench.cases.reviewEvidence', input)).rejects.toMatchObject({
      type: 'EVIDENCE_SAME_REVIEWER',
    });
    const done = await app.call(
      'workbench.cases.reviewEvidence',
      input,
      auth('actor-b', ['ROLE_ALPHA'], 'tenant-a')
    );
    expect(done.review).toMatchObject({ id: 'ER-1', actorId: 'actor-b', roles: ['ROLE_ALPHA'] });
    expect(done.evidence).toMatchObject({
      reliability: 'confirmed',
      responsibleRole: 'ROLE_ALPHA',
    });
    const { provenance } = await app.call('workbench.cases.state', { caseId });
    expect(provenance.evidence[0]).toMatchObject({
      scope: 'Objekt A',
      capturedAt: '2026-12-22T08:00:00.000Z',
      reliability: 'confirmed',
      status: 'complete',
    });
    expect(provenance.evidenceReviews[0]).toMatchObject({ decision: 'confirmed' });
  });

  test('a role outside the configured list may not review', async () => {
    const caseId = await storedCase('ANON-EVI3-2');
    process.env.CET_EVIDENCE_REVIEW_ROLES = 'ROLE_REVIEW';
    await expect(
      app.call(
        'workbench.cases.reviewEvidence',
        { caseId, evidenceId: 'E1', decision: 'rejected', reason: 'falsch' },
        auth('actor-b', ['ROLE_ALPHA'], 'tenant-a')
      )
    ).rejects.toMatchObject({ code: 403 });
    const done = await app.call(
      'workbench.cases.reviewEvidence',
      { caseId, evidenceId: 'E1', decision: 'rejected', reason: 'falsch' },
      auth('actor-c', ['ROLE_ALPHA', 'ROLE_REVIEW'], 'tenant-a')
    );
    expect(done.review).toMatchObject({ decision: 'rejected', role: 'ROLE_REVIEW' });
  });

  test('another tenant can neither review nor read the item', async () => {
    const caseId = await storedCase('ANON-EVI3-3');
    await expect(
      app.call(
        'workbench.cases.reviewEvidence',
        { caseId, evidenceId: 'E1', decision: 'confirmed', reason: 'geprüft' },
        auth('actor-x', ['ROLE_ALPHA'], 'tenant-b')
      )
    ).rejects.toBeTruthy();
    const { provenance } = await app.call('workbench.cases.state', { caseId });
    expect(provenance.evidenceReviews).toEqual([]);
  });

  test('an unknown item is not found', async () => {
    const caseId = await storedCase('ANON-EVI3-4');
    await expect(
      app.call(
        'workbench.cases.reviewEvidence',
        { caseId, evidenceId: 'E7', decision: 'confirmed', reason: 'geprüft' },
        auth('actor-b', ['ROLE_ALPHA'], 'tenant-a')
      )
    ).rejects.toMatchObject({ code: 404, type: 'EVIDENCE_NOT_FOUND' });
  });
});
