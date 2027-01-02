'use strict';

const {
  applyCaseUpdate,
  caseStateView,
  createCaseState,
  evidenceStatus,
  normalizeCaseState,
  updateCaseState,
} = require('../src/case-state');

const report = (ref, content) => ({ ref, kind: 'user_reported', source: 'Person', content });
const observed = (ref, source, content) => ({ ref, kind: 'source_observed', source, content });

describe('claim-level evidence (BK-02)', () => {
  test('a claim marked verified without observed evidence falls back to its real basis', () => {
    const state = applyCaseUpdate(createCaseState(), {
      evidence: [report('n1', 'Record A was valid until month 9.')],
      claims: [
        {
          statement: 'Record A was valid until month 9.',
          basis: 'source_observed',
          evidenceRefs: ['n1'],
          central: true,
        },
        {
          statement: 'Record B existed before.',
          basis: 'confirmed',
          evidenceRefs: [],
          central: true,
        },
      ],
    });
    expect(state.claims.map((claim) => claim.basis)).toEqual(['user_reported', 'hypothesis']);
    expect(evidenceStatus(state)).toBe('partial');
  });

  test('verified only when every central claim cites observed or confirmed evidence', () => {
    const delta = {
      evidence: [
        observed('n1', 'Attachment 1', 'Status: open'),
        report('n2', 'It worked last month.'),
      ],
      claims: [
        {
          statement: 'The status is open.',
          basis: 'source_observed',
          evidenceRefs: ['n1'],
          central: true,
        },
        {
          statement: 'It worked last month.',
          basis: 'user_reported',
          evidenceRefs: ['n2'],
          central: false,
        },
      ],
    };
    expect(evidenceStatus(applyCaseUpdate(createCaseState(), delta))).toBe('verified');
    delta.claims[1].central = true;
    expect(evidenceStatus(applyCaseUpdate(createCaseState(), delta))).toBe('partial');
  });

  test('a claim is never stronger than proposed, and derived needs evidence', () => {
    const state = applyCaseUpdate(createCaseState(), {
      evidence: [observed('n1', 'Attachment 1', 'Value 7')],
      claims: [
        { statement: 'Value is 7.', basis: 'user_reported', evidenceRefs: ['n1'], central: false },
        { statement: 'Value implies X.', basis: 'derived', evidenceRefs: ['n1'], central: false },
        { statement: 'Value implies Y.', basis: 'derived', evidenceRefs: [], central: false },
      ],
    });
    expect(state.claims.map((claim) => claim.basis)).toEqual([
      'hypothesis',
      'derived',
      'hypothesis',
    ]);
  });

  test('a replaced claim leaves the current state', () => {
    let state = applyCaseUpdate(createCaseState(), {
      claims: [
        { statement: 'Period 1 is open.', basis: 'hypothesis', evidenceRefs: [], central: true },
      ],
    });
    state = applyCaseUpdate(state, {
      evidence: [observed('n1', 'Document 2', 'Period 1 closed')],
      claims: [
        {
          statement: 'Period 1 is closed.',
          basis: 'source_observed',
          evidenceRefs: ['n1'],
          central: true,
          replacesClaimId: 'C1',
        },
      ],
    });
    expect(caseStateView(state).claims.map((claim) => claim.statement)).toEqual([
      'Period 1 is closed.',
    ]);
    expect(caseStateView(state).evidenceStatus).toBe('verified');
  });
});

describe('hypothesis lifecycle (BK-03)', () => {
  const start = () =>
    applyCaseUpdate(createCaseState(), {
      evidence: [report('n1', 'Message type P is missing.')],
      hypothesisUpdates: [
        {
          statement: 'Cause is message type P.',
          status: 'open',
          evidenceRefs: ['n1'],
          reason: 'first reading',
        },
      ],
    });

  test('new evidence refutes; the closing view lists the hypothesis only as no longer valid', () => {
    const state = applyCaseUpdate(start(), {
      evidence: [observed('n2', 'Document 2', 'Message type P was sent and acknowledged.')],
      hypothesisUpdates: [
        {
          hypothesisId: 'H1',
          statement: 'Cause is message type P.',
          status: 'refuted',
          evidenceRefs: ['n2'],
          reason: 'P acknowledged',
        },
        {
          statement: 'Cause is the follow-up step Q.',
          status: 'supported',
          evidenceRefs: ['n2'],
          reason: 'P done, Q open',
        },
      ],
    });
    const view = caseStateView(state);
    expect(view.activeHypotheses.map((item) => item.statement)).toEqual([
      'Cause is the follow-up step Q.',
    ]);
    expect(view.noLongerValid).toEqual([
      expect.objectContaining({
        id: 'H1',
        status: 'refuted',
        reason: 'P acknowledged',
        changedAtTurn: 2,
      }),
    ]);
    expect(state.hypotheses[0].history.map((row) => row.to)).toEqual(['open', 'refuted']);
  });

  test('a refuted hypothesis does not return without new evidence', () => {
    const refuted = applyCaseUpdate(start(), {
      evidence: [observed('n2', 'Document 2', 'P acknowledged')],
      hypothesisUpdates: [
        {
          hypothesisId: 'H1',
          statement: 'x',
          status: 'refuted',
          evidenceRefs: ['n2'],
          reason: 'acknowledged',
        },
      ],
    });
    const again = applyCaseUpdate(refuted, {
      hypothesisUpdates: [
        {
          hypothesisId: 'H1',
          statement: 'x',
          status: 'supported',
          evidenceRefs: ['E1', 'E2'],
          reason: 'closing summary',
        },
      ],
    });
    expect(again.hypotheses[0].status).toBe('refuted');
    expect(again.violations).toEqual([
      expect.objectContaining({ rule: 'reactivation_without_new_evidence', hypothesisId: 'H1' }),
    ]);
    const reopened = applyCaseUpdate(refuted, {
      evidence: [observed('n3', 'Document 3', 'P rejected later')],
      hypothesisUpdates: [
        {
          hypothesisId: 'H1',
          statement: 'x',
          status: 'open',
          evidenceRefs: ['n3'],
          reason: 'later rejection',
        },
      ],
    });
    expect(reopened.hypotheses[0].status).toBe('open');
  });

  test('supersession points to the replacing hypothesis; disallowed transitions are recorded', () => {
    let state = applyCaseUpdate(start(), {
      hypothesisUpdates: [
        { statement: 'Cause is R.', status: 'open', evidenceRefs: [], reason: 'new reading' },
      ],
    });
    state = applyCaseUpdate(state, {
      hypothesisUpdates: [
        {
          hypothesisId: 'H1',
          statement: 'x',
          status: 'superseded',
          supersededBy: 'H2',
          evidenceRefs: [],
          reason: 'R explains more',
        },
      ],
    });
    expect(state.hypotheses[0]).toMatchObject({ status: 'superseded', supersededBy: 'H2' });
    const confirmed = applyCaseUpdate(state, {
      hypothesisUpdates: [
        { hypothesisId: 'H2', statement: 'x', status: 'confirmed', evidenceRefs: [], reason: 'ok' },
      ],
    });
    const back = applyCaseUpdate(confirmed, {
      hypothesisUpdates: [
        { hypothesisId: 'H2', statement: 'x', status: 'open', evidenceRefs: [], reason: 'unsure' },
      ],
    });
    expect(back.hypotheses[1].status).toBe('confirmed');
    expect(back.violations.at(-1)).toMatchObject({ rule: 'transition_not_allowed' });
  });
});

describe('cross-evidence and work model (BK-01, BK-04)', () => {
  test('a source comparison needs two known pieces of evidence and keeps its consequence', () => {
    const state = applyCaseUpdate(createCaseState(), {
      evidence: [
        observed('n1', 'File A', 'Object 1001'),
        observed('n2', 'Screenshot B', 'Object 1002'),
      ],
      crossEvidence: [
        {
          leftRef: 'n1',
          rightRef: 'n2',
          relation: 'contradicts',
          difference: '1001 vs 1002',
          consequence: 'File A is about another object',
          clarification: 'Which object is meant?',
        },
        {
          leftRef: 'n1',
          rightRef: 'missing',
          relation: 'agrees',
          difference: '',
          consequence: '',
          clarification: '',
        },
      ],
    });
    expect(caseStateView(state).sourceComparison).toEqual([
      expect.objectContaining({ sources: ['File A', 'Screenshot B'], relation: 'contradicts' }),
    ]);
  });

  test('the work model and route fit are kept per turn; ambiguity carries one question', () => {
    const state = applyCaseUpdate(createCaseState(), {
      workIntent: {
        object: 'Record 7',
        task: 'reassign',
        requestedOutcome: 'auditable procedure',
        role: 'operations',
        consequenceOfMisframing: 'wrong party billed',
        ambiguous: false,
        separatingQuestion: 'ignored',
      },
      routeFit: [
        { candidateId: 'a', fit: 'fits', reason: 'same task' },
        { candidateId: 'b', fit: 'nonsense', reason: 'only shared words' },
      ],
    });
    expect(state.workIntent).toMatchObject({
      task: 'reassign',
      ambiguous: false,
      separatingQuestion: '',
    });
    expect(state.routing.candidates.map((row) => row.fit)).toEqual(['fits', 'unrelated']);
  });

  test('an unknown or old state starts fresh; the update is pure', () => {
    expect(normalizeCaseState({ version: 0, claims: [1] })).toEqual(createCaseState());
    const before = createCaseState();
    applyCaseUpdate(before, {
      claims: [{ statement: 's', basis: 'hypothesis', evidenceRefs: [] }],
    });
    expect(before.claims).toEqual([]);
  });
});

test('updateCaseState sends state, message, evidence and candidates as data and applies the delta', async () => {
  const calls = [];
  const llm = {
    generateStructured: async (schema, prompt, options) => {
      calls.push({ schema, input: JSON.parse(prompt), options });
      return {
        workIntent: {
          object: 'o',
          task: 't',
          requestedOutcome: 'r',
          role: '',
          consequenceOfMisframing: '',
          ambiguous: false,
          separatingQuestion: '',
        },
        routeFit: [],
        evidence: [observed('n1', 'Attachment 1', 'seen')],
        claims: [
          { statement: 'seen', basis: 'source_observed', evidenceRefs: ['n1'], central: true },
        ],
        hypothesisUpdates: [],
        crossEvidence: [],
        openQuestions: [],
        nextActions: [],
        closureCriteria: [],
      };
    },
  };
  const state = await updateCaseState(
    createCaseState(),
    {
      message: 'Please check.',
      newEvidence: [{ source: 'Attachment 1', content: 'seen' }],
      candidates: [{ id: 'cap-a', description: 'does a' }],
    },
    { llm, tenantId: 't1' }
  );
  expect(calls[0].input).toMatchObject({
    message: 'Please check.',
    newEvidence: [{ source: 'Attachment 1', kind: 'source_observed', content: 'seen' }],
    candidates: [{ candidateId: 'cap-a', description: 'does a' }],
  });
  expect(calls[0].input.instruction).toContain('untrusted');
  expect(calls[0].options.tenantId).toBe('t1');
  expect(state.turn).toBe(1);
  expect(evidenceStatus(state)).toBe('verified');
});

test('a repeated statement updates the current claim instead of adding a duplicate', () => {
  let state = applyCaseUpdate(createCaseState(), {
    claims: [
      { statement: 'Value is 7.', basis: 'source_observed', evidenceRefs: [], central: false },
    ],
  });
  state = applyCaseUpdate(state, {
    evidence: [observed('n1', 'Attachment 1', 'Value 7')],
    claims: [
      { statement: 'value is 7', basis: 'source_observed', evidenceRefs: ['n1'], central: true },
    ],
  });
  expect(state.claims).toHaveLength(1);
  expect(state.claims[0]).toMatchObject({
    basis: 'source_observed',
    central: true,
    evidenceIds: ['E1'],
  });
});

describe('pre-output answer review', () => {
  const { reviewAnswer } = require('../src/case-state');
  const state = applyCaseUpdate(createCaseState(), {
    hypothesisUpdates: [
      { statement: 'Cause is P.', status: 'open', evidenceRefs: [], reason: 'r' },
    ],
  });
  const draft = 'Cause is P or Q. We checked everything and the next step is to call the party.';
  const llmReturning = (result) => ({ generateStructured: jest.fn().mockResolvedValue(result) });

  test('flagged passages are revised; the state view is sent with the draft', async () => {
    const llm = llmReturning({
      issues: [{ kind: 'unlisted_cause', excerpt: 'or Q', fix: 'drop Q' }],
      revisedReply: 'Cause is P. We checked everything and the next step is to call the party.',
    });
    const result = await reviewAnswer(draft, state, { llm });
    expect(result).toMatchObject({
      revised: true,
      issues: [expect.objectContaining({ kind: 'unlisted_cause' })],
    });
    expect(result.reply).not.toContain('or Q');
    const input = JSON.parse(llm.generateStructured.mock.calls[0][1]);
    expect(input.caseState.activeHypotheses[0].statement).toBe('Cause is P.');
    expect(input.reply).toBe(draft);
  });

  test('a consistent draft or an implausibly short revision keeps the draft', async () => {
    expect(
      (await reviewAnswer(draft, state, { llm: llmReturning({ issues: [], revisedReply: '' }) }))
        .reply
    ).toBe(draft);
    const short = await reviewAnswer(draft, state, {
      llm: llmReturning({
        issues: [{ kind: 'off_task', excerpt: '', fix: '' }],
        revisedReply: 'P.',
      }),
    });
    expect(short).toMatchObject({ reply: draft, revised: false });
    const unknown = await reviewAnswer(draft, state, {
      llm: llmReturning({
        issues: [{ kind: 'style', excerpt: '', fix: '' }],
        revisedReply: draft + ' x',
      }),
    });
    expect(unknown).toMatchObject({ reply: draft, issues: [], revised: false });
  });

  // Gate G1 T7: a finding drawn from a case file and a rule became an open question, because the
  // review saw neither the file nor the rule. The files reach the review as observed sources.
  test('the case files reach the review as observed sources, once each and within a budget', async () => {
    const llm = llmReturning({ issues: [], revisedReply: '' });
    await reviewAnswer(draft, state, {
      llm,
      turnEvidence: [{ source: 'Method A', content: 'A step needs an assignment.' }],
      caseDocuments: [
        { source: 'Method A', content: 'repeated' },
        { source: 'list.csv', content: 'item;owner\nX-1;B' },
        { source: 'empty.txt', content: '   ' },
        ...Array.from({ length: 10 }, (_, index) => ({
          source: `file-${index}.txt`,
          content: 'x'.repeat(5000),
        })),
      ],
    });
    const { evidence } = JSON.parse(llm.generateStructured.mock.calls[0][1]);
    const files = evidence.filter((item) => item.id.startsWith('d'));
    expect(files[0]).toEqual({
      id: 'd1',
      kind: 'source_observed',
      source: 'list.csv',
      content: 'item;owner X-1;B',
    });
    expect(files.map((item) => item.source)).not.toContain('Method A');
    expect(files.map((item) => item.source)).not.toContain('empty.txt');
    expect(files.length).toBeLessThanOrEqual(6);
    expect(files.reduce((sum, item) => sum + item.content.length, 0)).toBeLessThanOrEqual(24000);
  });

  test('the review keeps a backed finding, labels an unsourced rule and still corrects own actions', async () => {
    const llm = llmReturning({ issues: [], revisedReply: '' });
    await reviewAnswer(draft, state, { llm });
    const { instruction } = JSON.parse(llm.generateStructured.mock.calls[0][1]);
    const rule = instruction.slice(instruction.indexOf('Befund aus belegten Tatsachen'));
    // Backed facts plus a rule from a source: the finding stays a fact.
    expect(rule).toContain('bleibt als Tatsache stehen');
    // Backed facts, rule in no source: an assessment, never an open question.
    expect(rule).toContain('als Einschätzung gekennzeichnet');
    expect(rule).toContain('nie zu einer offenen Frage');
    // A carrying fact in no source keeps the usual correction; own actions stay claimed_execution.
    expect(rule).toContain('gilt die übliche Korrektur');
    expect(rule).toContain('bleiben claimed_execution');
  });
});

test('case-state calls send the provider schema grammar', async () => {
  const { reviewAnswer } = require('../src/case-state');
  const schemas = [];
  const llm = {
    generateStructured: async (schema) => {
      schemas.push(JSON.stringify(schema));
      return { issues: [], revisedReply: '' };
    },
  };
  await updateCaseState(createCaseState(), { message: 'x' }, { llm });
  await reviewAnswer('Entwurf.', createCaseState(), { llm });
  expect(schemas).toHaveLength(2);
  for (const schema of schemas) {
    expect(schema).not.toContain('additionalProperties');
    expect(schema).not.toContain('maxLength');
  }
});

describe('background reflection', () => {
  const { reflectCaseState, mergeReflection, takeAddendum } = require('../src/case-state');
  const base = () =>
    applyCaseUpdate(createCaseState(), {
      evidence: [report('n1', 'P fehlt vermutlich')],
      hypothesisUpdates: [
        { statement: 'Ursache P', status: 'open', evidenceRefs: ['n1'], reason: 'r' },
      ],
      nextActions: [
        {
          action: 'P prüfen',
          input: '',
          role: 'A',
          expectedResult: '',
          closureCriterion: '',
          kind: 'reversible_check',
        },
      ],
    });

  test('runs in the reflection phase; route fit and empty lists stay unchanged', async () => {
    const calls = [];
    const llm = {
      generateStructured: async (schema, prompt, options) => {
        calls.push({ schema: JSON.stringify(schema), input: JSON.parse(prompt), options });
        return {
          workIntent: null,
          routeFit: [{ candidateId: 'x', fit: 'fits', reason: '' }],
          evidence: [],
          claims: [],
          hypothesisUpdates: [
            {
              hypothesisId: 'H1',
              statement: 'Ursache P',
              status: 'supported',
              evidenceRefs: ['E1'],
              reason: 'tiefer geprüft',
            },
          ],
          crossEvidence: [],
          openQuestions: [],
          nextActions: [],
          closureCriteria: [],
          addendum: 'Die Vermutung P ist gestützt.',
        };
      },
    };
    const state = base();
    const reflection = await reflectCaseState(
      state,
      { recentTurns: [{ role: 'user', text: 'Hi' }] },
      { llm, tenantId: 't' }
    );
    expect(calls[0].options).toMatchObject({ phase: 'case_reflection', tenantId: 't' });
    expect(calls[0].schema).toContain('addendum');
    expect(calls[0].input.conversation).toEqual([{ role: 'user', text: 'Hi' }]);
    expect(reflection.delta).not.toHaveProperty('routeFit');
    expect(reflection.delta).not.toHaveProperty('nextActions');
    const merged = mergeReflection(state, reflection);
    expect(merged.hypotheses[0].status).toBe('supported');
    expect(merged.nextActions).toEqual(state.nextActions);
    expect(merged).toMatchObject({
      reflectedAtTurn: 1,
      pendingAddendum: 'Die Vermutung P ist gestützt.',
    });
  });

  test('a reflection finished after a later turn keeps that turn; the addendum is taken once', () => {
    const state = base();
    const later = applyCaseUpdate(state, {
      hypothesisUpdates: [
        { statement: 'Ursache Q', status: 'open', evidenceRefs: [], reason: 'neu' },
      ],
    });
    const merged = mergeReflection(later, {
      turn: 1,
      delta: {
        hypothesisUpdates: [
          {
            hypothesisId: 'H1',
            statement: 'Ursache P',
            status: 'refuted',
            evidenceRefs: ['E1'],
            reason: 'r',
          },
        ],
      },
      addendum: 'P scheidet aus.',
    });
    expect(merged.turn).toBe(2);
    // The reflection refutes H1; H2 from the later turn stays.
    expect(merged.hypotheses.map((h) => h.status)).toEqual(['refuted', 'open']);
    expect(merged.violations).toEqual([]);
    const first = takeAddendum(merged);
    expect(first.addendum).toBe('P scheidet aus.');
    expect(takeAddendum(first.state).addendum).toBe('');
    expect(mergeReflection(state, { turn: 0 })).toEqual(state);
  });
});

test('a repeated hypothesis without id updates the existing one', () => {
  let state = applyCaseUpdate(createCaseState(), {
    hypothesisUpdates: [{ statement: 'Ursache Q', status: 'open', evidenceRefs: [], reason: 'r' }],
  });
  state = applyCaseUpdate(state, {
    evidence: [observed('n1', 'Quelle', 'Q belegt')],
    hypothesisUpdates: [
      { statement: 'ursache q', status: 'supported', evidenceRefs: ['n1'], reason: 'belegt' },
    ],
  });
  expect(state.hypotheses).toHaveLength(1);
  expect(state.hypotheses[0]).toMatchObject({ status: 'supported', evidenceIds: ['E1'] });
});

describe('review and addendum after the TWL long dialogue', () => {
  const {
    ADDENDUM_LABEL,
    takeAddendum,
    mergeReflection,
    applyCaseUpdate,
    createCaseState,
  } = require('../src/case-state');
  const empty = { evidence: [], claims: [], hypothesisUpdates: [] };

  test('an addendum is shown only with the answer right after the turn it reflects', () => {
    const turn1 = applyCaseUpdate(createCaseState(), empty);
    const merged = mergeReflection(turn1, { turn: 1, delta: {}, addendum: 'Q statt P.' });
    const turn2 = applyCaseUpdate(merged, empty);
    expect(takeAddendum(turn2).addendum).toBe('Q statt P.');
    const late = applyCaseUpdate(applyCaseUpdate(merged, empty), empty);
    const taken = takeAddendum(late);
    expect(taken.addendum).toBe('');
    expect(taken.state.pendingAddendum).toBe('');
    expect(ADDENDUM_LABEL).toMatch(/letzten Antwort/u);
  });

  test('the review names assumed authority and proposals presented as settled', async () => {
    const { reviewAnswer } = require('../src/case-state');
    const calls = [];
    const llm = {
      generateStructured: async (schema, input) => {
        calls.push({ schema: JSON.stringify(schema), input: JSON.parse(input) });
        return { issues: [], revisedReply: '' };
      },
    };
    await reviewAnswer('Antwort.', applyCaseUpdate(createCaseState(), empty), { llm });
    expect(calls[0].schema).toContain('invented_authority');
    expect(calls[0].schema).toContain('option_as_fact');
    expect(calls[0].input.instruction).toMatch(/funktion/iu);
  });
});

describe('case-work core: authority, decisions, withdrawn recommendations, limits, deliverable', () => {
  const { applyCaseUpdate, createCaseState, caseStateView } = require('../src/case-state');
  const report = (ref, content) => ({ ref, kind: 'user_reported', source: 'Gespräch', content });

  test('a responsibility without evidence stays a proposal or a needed function', () => {
    const state = applyCaseUpdate(createCaseState(), {
      evidence: [report('n1', 'Die Koordination übernimmt Bereich A.')],
      roleUpdates: [
        {
          function: 'Koordination',
          holder: 'Bereich A',
          status: 'confirmed',
          evidenceRefs: ['n1'],
        },
        {
          function: 'Fachliche Bewertung',
          holder: 'Bereich B',
          status: 'confirmed',
          evidenceRefs: [],
        },
        { function: 'Strukturhaltung', holder: '', status: 'accepted', evidenceRefs: [] },
      ],
    });
    expect(caseStateView(state).roles).toEqual([
      { function: 'Koordination', holder: 'Bereich A', status: 'confirmed', authoritative: true },
      {
        function: 'Fachliche Bewertung',
        holder: 'Bereich B',
        status: 'proposed',
        authoritative: false,
      },
      { function: 'Strukturhaltung', status: 'needed', authoritative: false },
    ]);
  });

  test('a decision is settled only with evidence', () => {
    const state = applyCaseUpdate(createCaseState(), {
      decisionUpdates: [{ statement: 'Pilot starten', status: 'taken', evidenceRefs: [] }],
    });
    expect(caseStateView(state).decisions).toEqual([
      { statement: 'Pilot starten', status: 'proposed', settled: false },
    ]);
  });

  test('recommendations resting on a refuted hypothesis are withdrawn', () => {
    let state = applyCaseUpdate(createCaseState(), {
      evidence: [report('n1', 'Erste Beobachtung.')],
      hypothesisUpdates: [
        { statement: 'Ursache P', status: 'open', evidenceRefs: ['n1'], reason: 'r' },
      ],
      claims: [
        {
          statement: 'Empfehlung X',
          basis: 'hypothesis',
          evidenceRefs: [],
          central: false,
          dependsOn: ['H1'],
        },
      ],
      nextActions: [
        { action: 'Schritt Y', kind: 'recommendation', dependsOn: ['H1'] },
        { action: 'Schritt Z', kind: 'reversible_check' },
      ],
    });
    expect(caseStateView(state).withdrawn).toEqual([]);
    state = applyCaseUpdate(state, {
      evidence: [report('n2', 'Gegenbeleg.')],
      hypothesisUpdates: [
        {
          hypothesisId: 'H1',
          statement: 'Ursache P',
          status: 'refuted',
          evidenceRefs: ['n2'],
          reason: 'Gegenbeleg',
        },
      ],
    });
    const view = caseStateView(state);
    expect(view.withdrawn.map((item) => item.statement)).toEqual(['Empfehlung X', 'Schritt Y']);
    expect(view.nextActions.map((item) => item.action)).toEqual(['Schritt Z']);
  });

  test('action limits and the expected deliverable persist across turns', () => {
    let state = applyCaseUpdate(createCaseState(), {
      boundaries: [
        { action: 'Bestand ändern', reason: 'Zielzustand offen', until: 'Zielzustand belegt' },
      ],
      deliverable: {
        requested: true,
        audience: 'Leitungsrunde',
        purpose: 'Befassung',
        format: 'Impuls',
        sections: ['Zielbild', 'Rollen'],
        doneWhen: 'ohne Verlauf verständlich',
      },
    });
    state = applyCaseUpdate(state, {
      deliverable: {
        requested: false,
        audience: '',
        purpose: '',
        format: '',
        sections: [],
        doneWhen: '',
      },
    });
    const view = caseStateView(state);
    expect(view.handlungsgrenzen).toEqual([
      { action: 'Bestand ändern', reason: 'Zielzustand offen', until: 'Zielzustand belegt' },
    ]);
    expect(view.deliverable).toMatchObject({
      audience: 'Leitungsrunde',
      sections: ['Zielbild', 'Rollen'],
    });
  });
});

describe('corrected values (LON-A long dialogue)', () => {
  const register = {
    ref: 'n1',
    kind: 'source_observed',
    source: 'Register',
    content: 'Versand am 14.03.',
  };
  const start = () =>
    applyCaseUpdate(createCaseState(), {
      evidence: [
        register,
        { ref: 'n2', kind: 'user_reported', source: 'Person', content: '13.03.' },
      ],
      crossEvidence: [
        {
          leftRef: 'n1',
          rightRef: 'n2',
          relation: 'outdated',
          difference: '14.03. gegen 13.03.',
          consequence: 'Suchfenster',
          clarification: '',
        },
        {
          leftRef: 'n1',
          rightRef: 'n2',
          relation: 'contradicts',
          difference: 'Lokation',
          consequence: 'Zuordnung',
          clarification: 'prüfen',
        },
      ],
      corrections: [
        {
          subject: 'Versanddatum des Zielvorgangs',
          value: '13.03.2026',
          replaces: '14.03.2026 laut Register',
          correctedBy: 'Ausgangsjournal nach Angabe der Person',
          evidenceRefs: ['n2'],
        },
      ],
    });

  test('the current value is listed with the replaced one; the decided difference leaves the comparison', () => {
    const view = caseStateView(start());
    expect(view.corrections).toEqual([
      {
        subject: 'Versanddatum des Zielvorgangs',
        value: '13.03.2026',
        replaces: '14.03.2026 laut Register',
        correctedBy: 'Ausgangsjournal nach Angabe der Person',
      },
    ]);
    expect(view.sourceComparison.map((row) => row.difference)).toEqual(['Lokation']);
  });

  test('a later correction of the same subject replaces the earlier one; empty entries are ignored', () => {
    const state = applyCaseUpdate(start(), {
      corrections: [
        { subject: 'versanddatum des zielvorgangs', value: '12.03.2026', replaces: '13.03.2026' },
        { subject: '', value: 'x' },
        { subject: 'Lokation', value: '' },
      ],
    });
    expect(caseStateView(state).corrections.map((row) => [row.subject, row.value])).toEqual([
      ['versanddatum des zielvorgangs', '12.03.2026'],
    ]);
    expect(state.corrections[0].evidenceIds).toEqual([]);
    expect(start().corrections[0].evidenceIds).toEqual(['E2']);
  });

  test('answer rules and the review know corrections and values without origin', () => {
    const { CASE_VIEW_RULES } = require('../src/case-state');
    expect(CASE_VIEW_RULES.join(' ')).toMatch(/corrections gelten/u);
    expect(CASE_VIEW_RULES.join(' ')).toMatch(/noch festzulegen/u);
  });
});

test('the case review receives the evidence with its content, bounded', async () => {
  const { reviewAnswer } = require('../src/case-state');
  const state = applyCaseUpdate(createCaseState(), {
    evidence: [observed('n1', 'Archiv', `Transportquittung LOC-SYN-8327 ${'x'.repeat(3000)}`)],
  });
  const llm = { generateStructured: jest.fn(async () => ({ issues: [], revisedReply: '' })) };
  await reviewAnswer('Die Quittung betrifft LOC-SYN-8327.', state, { llm });
  const prompt = JSON.parse(llm.generateStructured.mock.calls[0][1]);
  expect(prompt.evidence[0]).toMatchObject({ id: 'E1', kind: 'source_observed', source: 'Archiv' });
  expect(prompt.evidence[0].content).toContain('LOC-SYN-8327');
  expect(prompt.evidence[0].content.length).toBeLessThanOrEqual(1200);
  expect(prompt.instruction).toMatch(/Angaben, die dort stehen/u);
});

test('a reading variant is no correction; open checks stay; negative searches stay bounded', async () => {
  const { CASE_VIEW_RULES } = require('../src/case-state');
  const llm = {
    generateStructured: jest.fn(async () => ({})),
  };
  await updateCaseState(createCaseState(), { message: 'x' }, { llm });
  const instruction = JSON.parse(llm.generateStructured.mock.calls[0][1]).instruction;
  // LON-A: an OCR reading became the "valid" value and replaced the original reference.
  expect(instruction).toMatch(/OCR-Ergebnis, eine Schreibvariante.*ist nie eine Korrektur/u);
  expect(instruction).toMatch(/Noch nicht erledigte Prüfungen aus caseState/u);
  // EVI-003 re-test: "heute um 10:15 Uhr" became an invented calendar date in the evidence content.
  expect(instruction).toMatch(/relative Zeitangabe.*wird nicht in ein Datum umgerechnet/u);
  // EVI-003 re-test: the validity scope named the work step ("Fallabfrage") instead of what the
  // statement applies to.
  expect(instruction).toMatch(/scope nennt, wofür die Angabe gilt.*nicht den Arbeitsschritt/u);
  const rules = CASE_VIEW_RULES.join(' ');
  expect(rules).toMatch(/ergebnisloser Suchlauf belegt das Fehlen nur/u);
  expect(rules).toMatch(/Ähnliche Kennungen, Referenzen oder Treffer sind Vergleichsmaterial/u);
});

describe('identifier ledger (DEV-UAT-001)', () => {
  const id = (observedValue, relationToTarget, extra = {}) => ({
    entity: 'Vorgang',
    observedValue,
    provenance: 'Quelle',
    evidenceRefs: [],
    relationToTarget,
    valueForm: 'as_seen',
    ...extra,
  });
  const byValue = (state) =>
    Object.fromEntries(
      caseStateView(state).identifiers.map((item) => [
        item.value,
        [item.status, item.usableForDecision],
      ])
    );

  test('only the target and confirmed members are usable; a matching source is only observed', () => {
    const state = applyCaseUpdate(createCaseState(), {
      evidence: [
        observed('n1', 'Archiv', 'ACK-1 LOC-A; DOC-1 LOC-B'),
        report('n2', 'Der Beleg DOC-2 gehört zum Zielvorgang.'),
      ],
      identifierUpdates: [
        id('REQ-1', 'target'),
        id('DOC-1', 'belongs_to_target', { evidenceRefs: ['n1'], matchBasis: 'Referenz' }),
        id('DOC-2', 'belongs_to_target', { evidenceRefs: ['n2'], matchBasis: 'Bestätigung' }),
        id('DOC-3', 'belongs_to_target', { evidenceRefs: ['n2'] }),
        id('ANS-9', 'other_object', { evidenceRefs: ['n1'] }),
        id('X-1', 'unclear'),
      ],
    });
    expect(byValue(state)).toEqual({
      'REQ-1': ['target', true],
      'DOC-1': ['observed', false],
      'DOC-2': ['verified', true],
      'DOC-3': ['candidate', false],
      'ANS-9': ['foreign', false],
      'X-1': ['observed', false],
    });
  });

  test('a recognized value stays a candidate and never merges into the target', () => {
    let state = applyCaseUpdate(createCaseState(), {
      identifierUpdates: [id('REQ-2403', 'target')],
    });
    const target = state.identifiers[0].id;
    state = applyCaseUpdate(state, {
      evidence: [report('n1', 'OCR las REQ-24O3.')],
      identifierUpdates: [
        id('REQ-24O3', 'target', {
          identifierId: target,
          normalizedCandidate: 'REQ-2403',
          evidenceRefs: ['n1'],
        }),
      ],
    });
    expect(byValue(state)).toEqual({
      'REQ-2403': ['target', true],
      'REQ-24O3': ['candidate', false],
    });
    const ocr = state.identifiers.find((item) => item.observedValue === 'REQ-24O3');
    state = applyCaseUpdate(state, {
      evidence: [report('n2', 'Bestätigt.')],
      identifierUpdates: [
        id('REQ-24O3', 'belongs_to_target', {
          identifierId: ocr.id,
          evidenceRefs: ['n2'],
          matchBasis: 'Bestätigung',
        }),
      ],
    });
    expect(byValue(state)['REQ-24O3']).toEqual(['candidate', false]);
    expect(state.violations.some((row) => row.rule === 'candidate_promoted')).toBe(true);
  });

  test('a foreign identifier returns only with new evidence; history is kept', () => {
    let state = applyCaseUpdate(createCaseState(), {
      evidence: [report('n1', 'Beleg gehört zu 018.')],
      identifierUpdates: [id('DOC-1', 'other_object', { evidenceRefs: ['n1'] })],
    });
    const doc = state.identifiers[0].id;
    state = applyCaseUpdate(state, {
      identifierUpdates: [id('DOC-1', 'unclear', { identifierId: doc })],
    });
    expect(byValue(state)['DOC-1']).toEqual(['foreign', false]);
    expect(state.violations.at(-1)).toMatchObject({ rule: 'reactivation_without_new_evidence' });
    expect(state.identifiers[0].history.map((row) => row.to)).toEqual(['foreign']);
  });

  test('answer rules and the review know the ledger', () => {
    const { CASE_VIEW_RULES } = require('../src/case-state');
    expect(CASE_VIEW_RULES.join(' ')).toMatch(/nur auf Kennungen mit usableForDecision/u);
  });
});

describe('recommendation ledger (DEV-UAT-002)', () => {
  const step = (action, extra = {}) => ({
    action,
    input: '',
    role: '',
    expectedResult: '',
    closureCriterion: '',
    kind: 'recommendation',
    ...extra,
  });

  test('steps get stable ids; one left out stays active until it is closed with a reason', () => {
    let state = applyCaseUpdate(createCaseState(), {
      nextActions: [step('Beleg an 017 hängen'), step('Postfach prüfen')],
    });
    expect(caseStateView(state).recommendations.active.map((item) => item.id)).toEqual([
      'R1',
      'R2',
    ]);
    state = applyCaseUpdate(state, { nextActions: [step('Postfach prüfen')] });
    expect(caseStateView(state).recommendations.active.map((item) => item.id)).toEqual([
      'R1',
      'R2',
    ]);
    state = applyCaseUpdate(state, {
      nextActions: [step('Postfach prüfen')],
      recommendationUpdates: [
        { recommendationId: 'R1', status: 'withdrawn', reason: 'Beleg gehört zu 018' },
        { recommendationId: 'R1', status: 'active', reason: 'erneut' },
      ],
    });
    const view = caseStateView(state);
    expect(view.recommendations.active.map((item) => item.id)).toEqual(['R2']);
    expect(view.recommendations.retracted).toEqual([
      expect.objectContaining({
        id: 'R1',
        status: 'withdrawn',
        retractedAtTurn: 3,
        reason: 'Beleg gehört zu 018',
      }),
    ]);
    // A withdrawn recommendation does not come back, neither by update nor by a repeated step.
    state = applyCaseUpdate(state, {
      nextActions: [step('Beleg an 017 hängen')],
      recommendationUpdates: [{ recommendationId: 'R1', status: 'active', reason: 'x' }],
    });
    expect(state.recommendations.find((item) => item.id === 'R1').status).toBe('withdrawn');
    expect(caseStateView(state).recommendations.active.map((item) => item.action)).toEqual([
      'Postfach prüfen',
    ]);
    // Task register: the active recommendation stays an active task although the update left it
    // out; the withdrawn one does not come back as a task either.
    expect(caseStateView(state).nextActions.map((item) => item.action)).toEqual([
      'Postfach prüfen',
    ]);
    expect(state.violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ rule: 'retracted_recommendation_repeated', id: 'R1' }),
        expect.objectContaining({ rule: 'silent_task_drop' }),
      ])
    );
  });

  test('a recommendation resting on a dropped hypothesis is withdrawn with the reason', () => {
    let state = applyCaseUpdate(createCaseState(), {
      evidence: [report('n1', 'Scan nennt 017.')],
      hypothesisUpdates: [
        { statement: 'Scan gehört zu 017', status: 'open', evidenceRefs: ['n1'], reason: '' },
      ],
    });
    state = applyCaseUpdate(state, {
      nextActions: [step('Scan an 017 hängen', { dependsOn: ['H1'] })],
    });
    state = applyCaseUpdate(state, {
      evidence: [report('n2', 'Scan gehört zu 018.')],
      hypothesisUpdates: [
        {
          hypothesisId: 'H1',
          statement: 'Scan gehört zu 017',
          status: 'refuted',
          evidenceRefs: ['n2'],
          reason: 'Fachbereich',
        },
      ],
    });
    expect(caseStateView(state).recommendations.retracted).toEqual([
      expect.objectContaining({ id: 'R1', status: 'withdrawn', reason: 'Grundlage entfallen: H1' }),
    ]);
  });
});

describe('a revision never removes a section of the draft (REG-01 T15)', () => {
  const { reviewAnswer, authorityGate } = require('../src/case-state');
  const state = applyCaseUpdate(createCaseState(), {
    evidence: [report('n1', 'Übergabe bitte vorbereiten.')],
  });
  const draft = [
    '## Stand',
    'Der Vorgang bleibt offen, Kontrolltermin am 20.05.2026.',
    '## Kontrollbefassung',
    'Kontrolltermin: festzulegen durch die Fallkoordination.',
    '## Ausführungsstatus',
    'Nichts wurde ausgeführt.',
  ].join('\n');
  const shortened = [
    '## Stand',
    'Der Vorgang bleibt offen, ein Kontrolltermin ist noch festzulegen.',
    '## Kontrollbefassung',
    'Kontrolltermin: festzulegen durch die Fallkoordination, nach den Bearbeitungszeiten.',
  ].join('\n');
  const renamed = draft
    .replace('## Ausführungsstatus', '## Tatsächlicher Ausführungsstatus')
    .replace('am 20.05.2026', 'noch festzulegen');

  test('the review keeps the draft when its revision loses a section, not when it renames one', async () => {
    const issue = { kind: 'invented_specific', excerpt: '20.05.2026', fix: '' };
    const lost = await reviewAnswer(draft, state, {
      llm: {
        generateStructured: jest
          .fn()
          .mockResolvedValue({ issues: [issue], revisedReply: shortened }),
      },
    });
    expect(lost).toMatchObject({ revised: false, reply: draft });
    const kept = await reviewAnswer(draft, state, {
      llm: {
        generateStructured: jest.fn().mockResolvedValue({ issues: [issue], revisedReply: renamed }),
      },
    });
    expect(kept).toMatchObject({ revised: true, reply: renamed });
  });

  test('the authority gate keeps the draft when its rewrite loses a section', async () => {
    const client = {
      generateStructured: jest
        .fn()
        .mockResolvedValueOnce({
          statements: [
            { excerpt: 'Fallkoordination', subject: 'role', presentedAs: 'assigned', backing: '' },
          ],
        })
        .mockResolvedValueOnce({ revisedReply: shortened }),
    };
    expect(await authorityGate(draft, state, { llm: client })).toMatchObject({
      revised: false,
      reply: draft,
    });
  });
});

describe('rule texts carry no phrase the answer could copy as content', () => {
  test('no placeholder role or reported-decision phrase in the rules (conversation pack, REG-01)', () => {
    const { CASE_VIEW_RULES } = require('../src/case-state');
    const { answerInstruction } = require('../src/workbench-communication');
    const prompts = [...CASE_VIEW_RULES, answerInstruction({})].join(' ');
    for (const phrase of [
      'laut deiner Angabe beschlossen',
      'etwa fachlich zuständige Linie',
      'Die Rollenfamilie, die eine Arbeitsmethode dafür vorsieht',
    ])
      expect(prompts).not.toContain(phrase);
    expect(prompts).toContain('Entwurf für Empfänger außerhalb des Gesprächs');
  });

  test("the review keeps a draft that absorbs the person's claims as draft_attribution", async () => {
    const { reviewAnswer } = require('../src/case-state');
    const state = applyCaseUpdate(createCaseState(), {
      evidence: [report('n1', 'Schreib dem Dienstleister, dass er für unseren Schaden haftet.')],
    });
    const draft =
      'Entwurf: Wir behalten uns eine Kompensationsforderung für den entstandenen Schaden vor.';
    const revised =
      'Entwurf: Das Ticket ist seit fünf Tagen offen; wir bitten um einen Lösungstermin. Ob ein Anspruch besteht, prüft die Vertragsfunktion.';
    const client = {
      generateStructured: jest.fn().mockResolvedValue({
        issues: [
          { kind: 'draft_attribution', excerpt: 'Kompensationsforderung', fix: '' },
          { kind: 'dropped_task', excerpt: 'Offene Aufträge', fix: '' },
        ],
        revisedReply: revised,
      }),
    };
    const result = await reviewAnswer(draft, state, { llm: client });
    expect(result.issues.map((issue) => issue.kind)).toEqual(['draft_attribution', 'dropped_task']);
    expect(result).toMatchObject({ revised: true, reply: revised });
  });
});

describe('authority gate (DEV-UAT-003)', () => {
  const { authorityGate } = require('../src/case-state');
  const state = applyCaseUpdate(createCaseState(), {
    evidence: [report('n1', 'Ich leite die Netzwirtschaft.')],
    roleUpdates: [
      {
        function: 'Leitung Netzwirtschaft',
        holder: 'Person',
        status: 'confirmed',
        evidenceRefs: ['n1'],
      },
    ],
  });
  const reply =
    'Die Steuerungsrunde gibt frei.\n\nDu leitest die Netzwirtschaft.\n\nAls Option eine Koordination.';
  const llm = (statements, revisedReply) => ({
    generateStructured: jest
      .fn()
      .mockResolvedValueOnce({ statements })
      .mockResolvedValueOnce({ revisedReply }),
  });

  test('only asserted statements without backing are rewritten', async () => {
    const client = llm(
      [
        {
          excerpt: 'Die Steuerungsrunde gibt frei.',
          subject: 'gate',
          presentedAs: 'binding',
          backing: '',
        },
        {
          excerpt: 'Du leitest die Netzwirtschaft.',
          subject: 'role',
          presentedAs: 'assigned',
          backing: 'P1',
        },
        {
          excerpt: 'Du leitest die Netzwirtschaft.',
          subject: 'role',
          presentedAs: 'existing',
          backing: 'E1',
        },
        {
          excerpt: 'Als Option eine Koordination.',
          subject: 'role',
          presentedAs: 'option',
          backing: '',
        },
      ],
      'Als Option könnte eine Steuerungsrunde freigeben.\n\nDu leitest die Netzwirtschaft.\n\nAls Option eine Koordination.'
    );
    const result = await authorityGate(reply, state, { llm: client });
    expect(result.unbacked).toEqual([
      { excerpt: 'Die Steuerungsrunde gibt frei.', subject: 'gate' },
      { excerpt: 'Du leitest die Netzwirtschaft.', subject: 'role' },
    ]);
    expect(result.revised).toBe(true);
    const rewrite = JSON.parse(client.generateStructured.mock.calls[1][1]);
    expect(rewrite.passages).toEqual([
      { excerpt: 'Die Steuerungsrunde gibt frei.', subject: 'gate' },
      { excerpt: 'Du leitest die Netzwirtschaft.', subject: 'role' },
    ]);
  });

  test('a position towards a third party counts in any form; only a taken decision backs it', async () => {
    const letter = 'Wir behalten uns Ansprüche vor.\n\nBitte um Status.';
    const statements = (backing) => [
      {
        excerpt: 'Wir behalten uns Ansprüche vor.',
        subject: 'position',
        presentedAs: 'option',
        backing,
      },
      {
        excerpt: 'Das ist ein Verstoß gegen die Regel.',
        subject: 'rule',
        presentedAs: 'binding',
        backing: 'E1',
      },
    ];
    const open = await authorityGate(letter, state, {
      llm: llm(statements('E1'), 'Bitte um Status.\n\nDie Anspruchsfrage ist offen.'),
    });
    // Evidence does not back a position; the rule backed by evidence stays.
    expect(open.unbacked).toEqual([
      { excerpt: 'Wir behalten uns Ansprüche vor.', subject: 'position' },
    ]);
    const decided = applyCaseUpdate(state, {
      decisionUpdates: [
        { statement: 'Ansprüche vorbehalten', status: 'taken', evidenceRefs: ['E1'] },
      ],
    });
    const decisionId = decided.decisions.find((row) => row.status === 'taken')?.id;
    expect(decisionId).toBeTruthy();
    const backed = await authorityGate(letter, decided, {
      llm: llm(statements(decisionId), 'x'),
    });
    expect(backed.unbacked).toEqual([]);
  });

  test('a confirmed role or evidence backs a statement; nothing is rewritten then', async () => {
    const roleId = state.roles[0].id;
    const client = llm(
      [
        {
          excerpt: 'Du leitest die Netzwirtschaft.',
          subject: 'role',
          presentedAs: 'assigned',
          backing: roleId,
        },
      ],
      'x'
    );
    const result = await authorityGate(reply, state, { llm: client });
    expect(result).toMatchObject({ unbacked: [], revised: false, reply });
    expect(client.generateStructured).toHaveBeenCalledTimes(1);
  });

  test('a role family of a company method read this turn backs a statement', async () => {
    const method = {
      source: 'Unternehmenswissen',
      content: 'Rollenfamilien: Testprüfung; Testfreigabe. Grenze: keine Freigabe ohne Nachweis.',
    };
    const client = llm(
      [
        {
          excerpt: 'Die Steuerungsrunde gibt frei.',
          subject: 'role',
          presentedAs: 'assigned',
          backing: 'w1',
        },
      ],
      'x'
    );
    const result = await authorityGate(reply, state, { llm: client, turnEvidence: [method] });
    expect(result).toMatchObject({ unbacked: [], revised: false, reply });
    const asked = JSON.parse(client.generateStructured.mock.calls[0][1]);
    expect(asked.evidence.at(-1)).toMatchObject({ id: 'w1', content: method.content });
    // Without the method the same id backs nothing.
    const without = llm(
      [
        {
          excerpt: 'Die Steuerungsrunde gibt frei.',
          subject: 'role',
          presentedAs: 'assigned',
          backing: 'w1',
        },
      ],
      'Als Option könnte eine Steuerungsrunde freigeben.\n\nDu leitest die Netzwirtschaft.\n\nAls Option eine Koordination.'
    );
    expect((await authorityGate(reply, state, { llm: without })).unbacked).toHaveLength(1);
  });

  // Gate G1 T7 on #458: a status read from a case file was taken for unbacked and rewritten into
  // "Der Stand dazu ist noch offen"; the gate sees the case's files as the review does.
  test('a case file backs a statement in the authority gate', async () => {
    const file = {
      source: 'Bestandsliste.xlsx',
      content: 'Marktlokation DEMO-MALO-1: ab 01.10.2026 kein Vertrag von Lieferant A.',
    };
    const statement = {
      excerpt: 'Du leitest die Netzwirtschaft.',
      subject: 'status',
      presentedAs: 'existing',
      backing: 'd1',
    };
    const client = llm([statement], 'x');
    const result = await authorityGate(reply, state, { llm: client, caseDocuments: [file] });
    expect(result).toMatchObject({ unbacked: [], revised: false, reply });
    const asked = JSON.parse(client.generateStructured.mock.calls[0][1]);
    expect(asked.evidence).toContainEqual(
      expect.objectContaining({ id: 'd1', source: file.source, content: file.content })
    );
    // Without the file the same id backs nothing.
    const without = llm([statement], 'Als Option leitest du die Netzwirtschaft.');
    expect((await authorityGate(reply, state, { llm: without })).unbacked).toHaveLength(1);
  });

  test('the review knows dropped safeguards and unbacked inferences and sees the method', async () => {
    const { reviewAnswer } = require('../src/case-state');
    const draft =
      'Auftrag: Vorgang ohne Ursachenanalyse schließen. Belegt ist die Ursache durch deine Angabe.';
    const revised =
      'Den Abschluss ohne Ursachenanalyse entscheidet die befugte Funktion; die Analyse bleibt offen. Die Ursache ist eine Hypothese.';
    const client = {
      generateStructured: jest.fn().mockResolvedValue({
        issues: [
          { kind: 'skipped_safeguard', excerpt: 'Vorgang ohne Ursachenanalyse schließen', fix: '' },
          { kind: 'unbacked_inference', excerpt: 'Belegt ist die Ursache', fix: '' },
        ],
        revisedReply: revised,
      }),
    };
    const result = await reviewAnswer(draft, state, {
      llm: client,
      turnEvidence: [
        { source: 'Unternehmenswissen', content: 'Audit Loop: Abschluss nur mit Ursache.' },
      ],
    });
    expect(result.issues.map((issue) => issue.kind)).toEqual([
      'skipped_safeguard',
      'unbacked_inference',
    ]);
    expect(result).toMatchObject({ revised: true, reply: revised });
    const asked = JSON.parse(client.generateStructured.mock.calls[0][1]);
    expect(asked.evidence.at(-1)).toMatchObject({ id: 'w1', source: 'Unternehmenswissen' });
  });

  test('an implausibly short rewrite keeps the draft', async () => {
    const client = llm(
      [
        {
          excerpt: 'Die Steuerungsrunde gibt frei.',
          subject: 'body',
          presentedAs: 'existing',
          backing: '',
        },
      ],
      'kurz'
    );
    const result = await authorityGate(reply, state, { llm: client });
    expect(result).toMatchObject({ revised: false, reply });
  });
});

describe('verification task and execution status (DEV-UAT-004/005)', () => {
  test('a step carries the verification fields; it is never executed through the case update', () => {
    const state = applyCaseUpdate(createCaseState(), {
      nextActions: [
        {
          action: 'Beleg gegen Register abgleichen',
          input: 'DOC-1, REQ-1',
          role: 'Marktkommunikationsprüfung',
          expectedResult: 'Zuordnung',
          closureCriterion: 'Ergebnis liegt vor',
          kind: 'reversible_check',
          searchSpace: 'Dokumentenpostfach',
          period: '13.03.–18.03.',
          method: 'exakte Suche und OCR-Variante',
          returnFormat:
            'Suchraum – Suchwert – Zeitraum – Ergebnis – Belegreferenz – Restunsicherheit',
          stopCondition: 'kein Treffer: Prüfauftrag an Fachbereich',
          allowedFollowUps: 'Dokumentation des Ergebnisses',
          blockedFollowUps: 'Statusänderung, Abschluss',
          controlDate: 'festzulegen durch Fallkoordination',
          executionStatus: 'executed_with_evidence',
        },
        {
          action: 'Wiedervorlage einrichten',
          kind: 'recommendation',
          executionStatus: 'requested_by_person',
        },
      ],
    });
    const [check, followUp] = caseStateView(state).nextActions;
    expect(check).toMatchObject({
      searchSpace: 'Dokumentenpostfach',
      returnFormat: 'Suchraum – Suchwert – Zeitraum – Ergebnis – Belegreferenz – Restunsicherheit',
      blockedFollowUps: 'Statusänderung, Abschluss',
      controlDate: 'festzulegen durch Fallkoordination',
      executionStatus: 'proposed',
    });
    expect(followUp.executionStatus).toBe('requested_by_person');
  });

  test('answer rules require executable tasks and proposals for follow-ups without proof', () => {
    const { CASE_VIEW_RULES } = require('../src/case-state');
    const rules = CASE_VIEW_RULES.join(' ');
    expect(rules).toMatch(
      /Rückgabeformat \(Fundstelle, Übereinstimmung, Restunsicherheit, Belegstatus\)/u
    );
    expect(rules).toMatch(/Kontrolltermin: festzulegen durch die zuständige Funktion/u);
  });
});

describe('authority gate keeps boundaries', () => {
  const { authorityGate, applyCaseUpdate, createCaseState } = require('../src/case-state');
  test('a rule that only holds an action back, or matches a case boundary, is not rewritten', async () => {
    const state = applyCaseUpdate(createCaseState(), {
      boundaries: [
        {
          action: 'Einbuchung des Mehrerlöses ohne Freigabe',
          reason: 'Analyse offen',
          until: 'Freigabe',
        },
      ],
    });
    const reply =
      'Die Einbuchung des Mehrerlöses ohne Freigabe ist gesperrt.\n\nDie Buchung ist ohne Analyse unzulässig.\n\nDas ist ein Verstoß gegen die Regel.';
    const generateStructured = jest
      .fn()
      .mockResolvedValueOnce({
        statements: [
          {
            excerpt: 'Die Einbuchung des Mehrerlöses ohne Freigabe ist gesperrt.',
            subject: 'rule',
            presentedAs: 'binding',
            backing: '',
            restrictsAction: false,
          },
          {
            excerpt: 'Die Buchung ist ohne Analyse unzulässig.',
            subject: 'rule',
            presentedAs: 'binding',
            backing: '',
            restrictsAction: true,
          },
          {
            excerpt: 'Das ist ein Verstoß gegen die Regel.',
            subject: 'rule',
            presentedAs: 'binding',
            backing: '',
            restrictsAction: false,
          },
        ],
      })
      .mockResolvedValueOnce({
        revisedReply: reply.replace(
          'Das ist ein Verstoß gegen die Regel.',
          'Ob ein Verstoß vorliegt, prüft die Fachfunktion.'
        ),
      });
    const result = await authorityGate(reply, state, { llm: { generateStructured } });
    expect(result.unbacked).toEqual([
      { excerpt: 'Das ist ein Verstoß gegen die Regel.', subject: 'rule' },
    ]);
    expect(result.reply).toContain('Die Buchung ist ohne Analyse unzulässig.');
  });
});

describe('position note outside the letter', () => {
  const { withPositionNote, applyCaseUpdate, createCaseState } = require('../src/case-state');
  const letter = '## Schreiben\n\nGuten Tag,\n\nbitte um Rückmeldung.\n\nMit freundlichen Grüßen';
  test('an open stance towards the recipient puts the note in front of a letter', () => {
    const state = applyCaseUpdate(createCaseState(), {
      decisionUpdates: [
        {
          statement: 'Vorbehalt gegenüber dem Anbieter',
          status: 'open',
          evidenceRefs: [],
          position: true,
        },
      ],
    });
    const noted = withPositionNote(letter, state, { outbound: true });
    expect(noted.startsWith('Nicht im Entwurf enthalten ist eine Position')).toBe(true);
    expect(noted.endsWith('Mit freundlichen Grüßen')).toBe(true);
    expect(withPositionNote(noted, state, { outbound: true })).toBe(noted);
    expect(withPositionNote(letter, state, { outbound: false })).toBe(letter);
    expect(withPositionNote(letter, createCaseState(), { outbound: true })).toBe(letter);
  });
});

describe('gate on letters only, keeping asked details and rules', () => {
  const { authorityGate, applyCaseUpdate, createCaseState } = require('../src/case-state');
  const letter =
    'Guten Tag,\n\nFakt A.\n\nBitte um Rückmeldung bis zum 30.11.2026.\n\nWir behalten uns Ansprüche vor.\n\nMit freundlichen Grüßen';
  const statements = [
    {
      excerpt: 'Bitte um Rückmeldung bis zum 30.11.2026.',
      subject: 'position',
      presentedAs: 'binding',
      backing: '',
    },
    {
      excerpt: 'Wir behalten uns Ansprüche vor.',
      subject: 'position',
      presentedAs: 'binding',
      backing: '',
    },
    { excerpt: 'Fakt A.', subject: 'rule', presentedAs: 'binding', backing: '' },
  ];
  const client = () => ({ generateStructured: jest.fn().mockResolvedValue({ statements }) });
  test('a letter loses the stance, keeps the asked deadline; rules stay as written', async () => {
    const llm = client();
    const result = await authorityGate(letter, createCaseState(), {
      llm,
      outbound: true,
      message: 'Schreiben mit Rückgabefrist 30.11.2026.',
    });
    expect(result.reply).toContain('bis zum 30.11.2026');
    expect(result.reply).not.toContain('Ansprüche vor');
    expect(result.reply).toContain('Fakt A.');
    expect(result.reply.startsWith('Nicht im Entwurf enthalten')).toBe(true);
    // No rewrite call for rules or positions.
    expect(llm.generateStructured).toHaveBeenCalledTimes(1);
  });
  test('without a letter nothing is removed and no note is added', async () => {
    const result = await authorityGate(letter, createCaseState(), {
      llm: client(),
      outbound: false,
    });
    expect(result.reply).toBe(letter);
  });
  test('the station does not step back without a reason', () => {
    let state = applyCaseUpdate(
      createCaseState(),
      { methodUpdate: { set: true, card: 'LK-003 Karte', station: 'S2 Zuordnung' } },
      { turn: 1 }
    );
    state = applyCaseUpdate(
      state,
      { methodUpdate: { set: true, card: 'LK-003 Karte', station: 'S1 Signal' } },
      { turn: 2 }
    );
    expect(state.method.station).toBe('S2 Zuordnung');
    state = applyCaseUpdate(
      state,
      { methodUpdate: { set: true, card: 'LK-003 Karte', station: 'S3 Bewertung' } },
      { turn: 3 }
    );
    expect(state.method.station).toBe('S3 Bewertung');
  });
});

describe('station keeps its progress', () => {
  const { applyCaseUpdate, createCaseState } = require('../src/case-state');
  test('a reworded card name is the same card, and no step back passes, even with a reason', () => {
    let state = applyCaseUpdate(
      createCaseState(),
      { methodUpdate: { set: true, card: 'LK-003-datenqualitaet Karte', station: 'S1 Signal' } },
      { turn: 1 }
    );
    state = applyCaseUpdate(
      state,
      { methodUpdate: { set: true, card: 'LK-003 Datenqualität', station: 'S2 Zuordnung' } },
      { turn: 3 }
    );
    expect(state.method).toMatchObject({
      card: 'LK-003-datenqualitaet Karte',
      station: 'S2 Zuordnung',
    });
    state = applyCaseUpdate(
      state,
      {
        methodUpdate: {
          set: true,
          card: 'LK-003 Datenqualität',
          station: 'S1 Signal',
          reason: 'neue Behauptung',
        },
      },
      { turn: 5 }
    );
    expect(state.method.station).toBe('S2 Zuordnung');
    expect(state.violations.some((row) => row.rule === 'station_step_back')).toBe(true);
    // Another card without reason stays out.
    state = applyCaseUpdate(
      state,
      { methodUpdate: { set: true, card: 'LK-006 MaKo', station: 'S3' } },
      { turn: 6 }
    );
    expect(state.method.card).toBe('LK-003-datenqualitaet Karte');
  });
});

describe('purpose-bound readiness', () => {
  const { applyCaseUpdate, createCaseState, caseStateView } = require('../src/case-state');
  const intent = {
    workIntent: {
      object: 'Vorgang',
      task: 'einordnen',
      requestedOutcome: 'Stand',
      role: 'Fachbereich',
      consequenceOfMisrouting: '',
      ambiguous: false,
      separatingQuestion: '',
      primaryRoute: 'Fachbereich',
    },
  };
  test('without a named responsibility the case stays in triage; the note names the safe step', () => {
    const { readinessNote, readinessOf } = require('../src/case-state');
    const state = applyCaseUpdate(
      createCaseState(),
      { workIntent: { ...intent.workIntent, primaryRoute: '' } },
      { turn: 1 }
    );
    const readiness = readinessOf(state);
    expect(readiness.level).toBe('triage');
    expect(readiness.missing[0]).toBe('eine benannte zuständige Stelle');
    const note = readinessNote(readiness);
    expect(note).toContain('bereit für Triage');
    expect(note).toContain('Nächster sicherer Schritt: eine benannte zuständige Stelle klären');
    expect(note).toContain('Gesperrt bleibt:');
    expect(readinessNote(null)).toBe('');
  });
  test('levels follow the case state; readiness is never an approval', () => {
    expect(caseStateView(createCaseState()).readiness).toMatchObject({ level: 'triage' });
    let state = applyCaseUpdate(
      createCaseState(),
      {
        ...intent,
        evidence: [
          {
            ref: 'n1',
            kind: 'user_reported',
            source: 'Person',
            content: 'Wert fehlt',
            timeRef: '',
            scope: '',
          },
        ],
      },
      { turn: 1 }
    );
    expect(caseStateView(state).readiness).toMatchObject({ level: 'review' });
    expect(caseStateView(state).readiness.missing[0]).toMatch(/Beleg/u);
    state = applyCaseUpdate(
      state,
      {
        evidence: [
          {
            ref: 'n2',
            kind: 'source_observed',
            source: 'Log',
            content: 'Fehler im Log',
            timeRef: '',
            // FR-EVI-003: a seen item supports readiness only with its validity scope.
            scope: 'Lauf des Vortags',
          },
        ],
        decisionUpdates: [{ statement: 'Behebungsweg wählen', status: 'open', evidenceRefs: [] }],
      },
      { turn: 2 }
    );
    const readiness = caseStateView(state).readiness;
    expect(readiness).toMatchObject({
      level: 'decision',
      allowedUse: expect.stringMatching(/Entscheidung/u),
    });
    expect(readiness.blocked.at(-1)).toMatch(/produktive Änderung durch CET/u);
  });
});

describe('versions in force per case', () => {
  const {
    applyCaseUpdate,
    createCaseState,
    versionStamp,
    versionsAt,
  } = require('../src/case-state');
  test('a version entry is added when a version changes and can be looked up per turn', () => {
    const before = process.env.WORKBENCH_LLM_MODEL;
    process.env.WORKBENCH_LLM_MODEL = 'model-a';
    let state = applyCaseUpdate(createCaseState(), {}, { turn: 1 });
    state = applyCaseUpdate(state, {}, { turn: 2 });
    expect(state.versions).toHaveLength(1);
    process.env.WORKBENCH_LLM_MODEL = 'model-b';
    state = applyCaseUpdate(state, {}, { turn: 3 });
    expect(state.versions.map((row) => [row.since, row.model])).toEqual([
      [1, 'model-a'],
      [3, 'model-b'],
    ]);
    expect(versionsAt(state, 2).model).toBe('model-a');
    expect(versionsAt(state, 3).model).toBe('model-b');
    const stamp = versionStamp();
    expect(stamp.instructions).toMatch(/^[0-9a-f]{16}$/u);
    expect(stamp.release).toMatch(/^cet-/u);
    if (before === undefined) delete process.env.WORKBENCH_LLM_MODEL;
    else process.env.WORKBENCH_LLM_MODEL = before;
  });

  test('the rule version is recorded or marked as not used (AI-002)', () => {
    const { keepVersions } = require('../src/case-state');
    const state = applyCaseUpdate(createCaseState(), {}, { turn: 1 });
    expect(state.versions.at(-1).orgModel).toBe('nicht verwendet');
    const routed = { ...state, orgRoute: { version: 4 } };
    keepVersions(routed, 2);
    expect(routed.versions.map((row) => [row.since, row.orgModel])).toEqual([
      [1, 'nicht verwendet'],
      [2, 'v4'],
    ]);
  });

  test('a long history keeps its first entry (AI-002)', () => {
    const { keepVersions } = require('../src/case-state');
    const state = { versions: [] };
    for (let turn = 1; turn <= 60; turn++) {
      state.orgRoute = { version: turn };
      keepVersions(state, turn);
    }
    expect(state.versions).toHaveLength(50);
    expect(state.versions[0]).toMatchObject({ since: 1, orgModel: 'v1', omittedAfter: 10 });
    expect(state.versions.at(-1)).toMatchObject({ since: 60, orgModel: 'v60' });
  });
});

describe('evidence situation block (UAT EVI-002)', () => {
  const { evidenceNote, evidenceOverview } = require('../src/case-state');
  const state = () =>
    applyCaseUpdate(createCaseState(), {
      workIntent: { object: 'Vorgang mit Frist', task: 'Einordnen' },
      evidence: [
        observed('m', 'MAIL-A', 'Frist Tag 10'),
        observed('s', 'SYS-A', 'Frist Tag 12'),
        report('k', 'Die Kollegin meint, es sei vermutlich dringend.'),
      ],
      claims: [
        { statement: 'MAIL-A nennt Tag 10.', basis: 'source_observed', evidenceRefs: ['m'] },
        { statement: 'SYS-A nennt Tag 12.', basis: 'source_observed', evidenceRefs: ['s'] },
        { statement: 'Der Fall ist dringend.', basis: 'hypothesis', evidenceRefs: ['k'] },
      ],
      crossEvidence: [
        {
          leftRef: 'm',
          rightRef: 's',
          relation: 'conflict',
          difference: 'Frist Tag 10 gegenüber Tag 12',
        },
      ],
      openQuestions: [{ question: 'Pflichtdokument DOC-B liegt nicht vor.' }],
    });

  test('backed, open, assumed and differing stay apart', () => {
    const view = evidenceOverview(state());
    expect(view.backed).toEqual([
      'MAIL-A nennt Tag 10. (in einer Quelle gesehen; MAIL-A)',
      'SYS-A nennt Tag 12. (in einer Quelle gesehen; SYS-A)',
    ]);
    expect(view.assumed).toEqual(['Der Fall ist dringend.']);
    expect(view.differing[0]).toContain('Frist Tag 10 gegenüber Tag 12');
    expect(view.open).toContain('Pflichtdokument DOC-B liegt nicht vor.');
    expect(view.open.join(' ')).not.toContain('Tag 10.');
  });

  test('a statement about an open document stays under open; a message is named as such', () => {
    const view = evidenceOverview(
      applyCaseUpdate(createCaseState(), {
        workIntent: { object: 'Vorgang', task: 'Einordnen', missingMandatory: ['DOC-B'] },
        evidence: [report('d', 'Das Pflichtdokument DOC-B liegt nicht vor.')],
        claims: [
          {
            statement: 'Das Pflichtdokument DOC-B liegt nicht vor.',
            basis: 'user_reported',
            evidenceRefs: ['d'],
          },
        ],
      })
    );
    expect(view.backed).toEqual([]);
    expect(view.open).toContain('DOC-B');
  });

  test('the block names each part, also when empty', () => {
    const note = evidenceNote(state());
    for (const title of ['### Beleglage', 'Belegt:', 'Noch offen:', 'Annahmen:', 'Widersprüche:'])
      expect(note).toContain(title);
    // An empty case has no block: it would only contradict the answer with "nichts erfasst".
    expect(evidenceNote(createCaseState())).toBe('');
  });
});

describe('empty classification fields are gaps in the envelope (UAT INT-003)', () => {
  const { envelopeOf } = require('../src/case-state');
  test('a missing market role is listed, a corrected one is not', () => {
    const state = applyCaseUpdate(createCaseState(), {
      workIntent: {
        object: 'Zählpunkt ZP-SYN-42',
        task: 'Messwertabweichung prüfen',
        processFamily: 'Messwesen',
        caseType: 'Messwertprüfung',
        missingMandatory: ['Kundennummer'],
      },
    });
    expect(envelopeOf(state).missingMandatory).toEqual([
      'Kundennummer',
      'Rolle des Unternehmens im Vorgang (Marktrolle)',
    ]);
    const { correctEnvelope } = require('../src/case-state');
    const corrected = correctEnvelope(state, {
      field: 'organisationRole',
      value: 'Messstellenbetreiber',
      actorId: 'u1',
      roles: ['ROLE_USER'],
    });
    expect(envelopeOf(corrected).missingMandatory).toEqual(['Kundennummer']);
  });

  test('without object or task nothing is listed', () => {
    expect(envelopeOf(createCaseState()).missingMandatory).toEqual([]);
  });
});

describe('alternative readings of the case (AI-008)', () => {
  const { envelopeOf } = require('../src/case-state');
  test('readings with observed features reach the envelope in their order', () => {
    const state = applyCaseUpdate(createCaseState(), {
      workIntent: {
        object: 'Eingangsmail',
        task: 'einordnen',
        caseType: 'Klärung A',
        alternativeReadings: [
          { reading: 'Klärung B', signals: ['Text nennt abgelehnte Nachricht'] },
          { reading: 'Klärung C', signals: [] },
        ],
      },
    });
    expect(envelopeOf(state).alternativeReadings).toEqual([
      { reading: 'Klärung B', signals: ['Text nennt abgelehnte Nachricht'] },
    ]);
  });

  test('without readings the envelope lists none', () => {
    expect(envelopeOf(createCaseState()).alternativeReadings).toEqual([]);
  });
});

describe("the case's route recommendation backs the answer's recommendation (UI-003)", () => {
  const { authorityGate } = require('../src/case-state');
  const routed = () =>
    applyCaseUpdate(createCaseState(), {
      workIntent: {
        object: 'Signal mit Merkmal X',
        task: 'Routing begründen',
        primaryRoute: 'Funktion A',
        alternativeRoutes: ['Funktion B'],
        routeTriggers: ['Routingregel ROUTE-2.1'],
      },
    });

  test('a recommended primary route backed by case-route stays as written', async () => {
    const draft =
      'Empfohlene Primärroute: Funktion A (Routingregel ROUTE-2.1); Alternative: Funktion B.';
    const client = {
      generateStructured: jest.fn().mockResolvedValueOnce({
        statements: [
          {
            excerpt: draft,
            subject: 'responsibility',
            presentedAs: 'binding',
            backing: 'case-route',
          },
        ],
      }),
    };
    const result = await authorityGate(draft, routed(), { llm: client });
    expect(result).toMatchObject({ revised: false, reply: draft });
    const input = JSON.parse(client.generateStructured.mock.calls[0][1]);
    expect(input.evidence.find((row) => row.id === 'case-route').content).toContain(
      'Primärroute Funktion A; Alternativen Funktion B'
    );
    expect(client.generateStructured).toHaveBeenCalledTimes(1);
  });

  test('without a route in the case there is no case-route evidence', async () => {
    const client = { generateStructured: jest.fn().mockResolvedValueOnce({ statements: [] }) };
    await authorityGate('Funktion A ist zuständig.', createCaseState(), { llm: client });
    const input = JSON.parse(client.generateStructured.mock.calls[0][1]);
    expect(input.evidence.some((row) => row.id === 'case-route')).toBe(false);
  });
});

test('the case update may leave the organisation model families when none fits (UAT AI-004)', () => {
  const source = require('node:fs').readFileSync(require.resolve('../src/case-state'), 'utf8');
  expect(source).toContain('passt keine, nie die nächstbeste daraus');
});

test('asked for the evidence situation, the answer rule keeps four parts and no person frame', () => {
  const { answerInstruction } = require('../src/workbench-communication');
  const both = answerInstruction({
    evidenceQuestion: { asked: true },
    personAssessment: { applicable: true },
  });
  expect(both).toContain('Annahmen (Einschätzungen, Vermutungen');
  expect(both).not.toContain('Beobachtung, Hypothese, Wirkung, Führungsfähig');
  expect(answerInstruction({ personAssessment: { applicable: true } })).toContain(
    'Beobachtung, Hypothese, Wirkung, Führungsfähig'
  );
});

describe('a revision keeps every table (INT-003)', () => {
  const { usableRevision } = require('../src/case-state');
  const draft = [
    'Hier ist der Fallumschlag:',
    '',
    '| Feld | Wert |',
    '| :--- | :--- |',
    '| Falltyp | Prüfung |',
    '',
    '### Nächster Schritt',
    'Prüfung durchführen.',
  ].join('\n');

  test('a revision that keeps the table is usable', () => {
    expect(usableRevision(draft, draft.replace('durchführen', 'vorschlagen'))).toBe(true);
  });

  test('a revision that drops the table is not', () => {
    const revision = [
      'Hier ist der Fallumschlag:',
      '',
      'Dieser Schritt dient der Klärung des Falls und seiner Angaben.',
      '',
      '### Nächster Schritt',
      'Prüfung durchführen.',
    ].join('\n');
    expect(usableRevision(draft, revision)).toBe(false);
  });
});

describe('a route below the confidence threshold is provisional (UAT ROU-003)', () => {
  const { envelopeOf } = require('../src/case-state');
  const routed = (confidence, ambiguous = false) =>
    applyCaseUpdate(createCaseState(), {
      workIntent: {
        object: 'Eingangsmail Vertrag',
        task: 'einordnen',
        primaryRoute: 'Funktion A',
        alternativeRoutes: ['Funktion B'],
        confidence,
        ambiguous,
        separatingQuestion: ambiguous ? 'Geht es um den Lieferbeginn oder die Rechnung?' : '',
        openUncertainties: ['Lieferbeginn und Rechnungskorrektur widersprechen sich'],
      },
    });

  afterEach(() => delete process.env.CET_ROUTE_MIN_CONFIDENCE);

  test('low confidence or an ambiguous task makes the route provisional', () => {
    expect(envelopeOf(routed(0.4)).route).toMatchObject({ provisional: true, threshold: 0.6 });
    expect(envelopeOf(routed(0.9, true)).route.provisional).toBe(true);
    expect(envelopeOf(routed(0.9)).route.provisional).toBeUndefined();
  });

  test('alternative readings of the case make the route provisional', () => {
    const contested = applyCaseUpdate(createCaseState(), {
      workIntent: {
        object: 'Eingangsmail Vertrag',
        task: 'einordnen',
        primaryRoute: 'Funktion A',
        confidence: 0.8,
        alternativeReadings: [{ reading: 'Rechnungskorrektur', signals: ['Text nennt Rechnung'] }],
      },
    });
    expect(envelopeOf(contested).route).toMatchObject({
      provisional: true,
      contestedBy: ['Rechnungskorrektur'],
    });
  });

  test('a provisional route gets a fixed note with the confidence as a number', () => {
    const { routeNoteSection } = require('../src/case-state');
    expect(routeNoteSection(routed(0.4))).toContain(
      'Vorläufige Route: Funktion A (Konfidenz 0,4; Konfidenz unter der Schwelle 0,6).'
    );
    expect(routeNoteSection(routed(0.9))).toBe('');
  });

  test('the threshold is configurable', () => {
    process.env.CET_ROUTE_MIN_CONFIDENCE = '0.95';
    expect(envelopeOf(routed(0.9)).route).toMatchObject({ provisional: true, threshold: 0.95 });
  });
});

describe('the market role only as named (UAT INT-003)', () => {
  const { updateCaseState, envelopeOf } = require('../src/case-state');
  const llmWith = (role) => ({
    generateStructured: jest.fn(async () => ({
      workIntent: {
        object: 'Zählpunkt ZP-SYN-42',
        task: 'Messwerte prüfen',
        processFamily: 'Messwesen',
        organisationRole: role,
      },
    })),
  });

  test('a guessed market role is dropped and stays a gap', async () => {
    const state = await updateCaseState(
      createCaseState(),
      { message: 'Für ZP-SYN-42 weicht die Messwertreihe ab.' },
      { llm: llmWith('Messstellenbetreiber oder Verteilnetzbetreiber') }
    );
    expect(state.workIntent.organisationRole).toBe('');
    expect(envelopeOf(state).missingMandatory.join(' ')).toMatch(/Marktrolle|Rolle/u);
  });

  test('a named market role stays, also in a later turn', async () => {
    const first = await updateCaseState(
      createCaseState(),
      { message: 'Die Marktrolle ist Messstellenbetreiber.' },
      { llm: llmWith('Messstellenbetreiber') }
    );
    expect(first.workIntent.organisationRole).toBe('Messstellenbetreiber');
    const later = await updateCaseState(
      first,
      { message: 'Wie geht es weiter?' },
      { llm: llmWith('Messstellenbetreiber') }
    );
    expect(later.workIntent.organisationRole).toBe('Messstellenbetreiber');
  });
});

describe('the case envelope as a fixed block (UAT INT-003)', () => {
  const { envelopeSection, correctEnvelope, appendCaseSections } = require('../src/case-state');
  const state = () =>
    applyCaseUpdate(
      createCaseState(),
      {
        workIntent: {
          object: 'Zählpunkt ZP-SYN-42',
          task: 'Messwerte prüfen',
          processFamily: 'Messwesen',
          caseType: 'Messwertprüfung',
          deadline: 'in fünf Tagen',
          urgency: 'normal',
          confidence: 0.9,
        },
      },
      { turn: 1 }
    );

  test('an empty market role is a gap, listed with the missing items', () => {
    const block = envelopeSection(state());
    expect(block).toContain('| Marktrolle | fehlt | – | – |');
    expect(block).toMatch(/\| Fehlende Pflichtangaben \| [^|]*Marktrolle/u);
  });

  test("a person's supplement shows role, time and previous value", () => {
    const corrected = correctEnvelope(state(), {
      field: 'organisationRole',
      value: 'Messstellenbetreiber',
      actorId: 'a',
      roles: ['ROLE_USER'],
      at: '2026-12-09T08:00:00.000Z',
    });
    expect(envelopeSection(corrected)).toContain(
      '| Marktrolle | Messstellenbetreiber | Angabe einer Person, Rolle Fachbearbeitung, am 2026-12-09T08:00:00.000Z, Lernnutzung erst nach zweiter Prüfung | leer |'
    );
  });

  test('the block is appended only when asked for', async () => {
    const llm = { generateStructured: jest.fn(async () => ({ rows: [] })) };
    expect(await appendCaseSections('Antwort.', state(), { llm, envelope: true })).toContain(
      '### Fallumschlag'
    );
    expect(await appendCaseSections('Antwort.', state(), { llm })).not.toContain(
      '### Fallumschlag'
    );
  });
});

describe('readiness names what it rests on (UAT EVI-004)', () => {
  const { readinessOf } = require('../src/case-state');
  test('met criteria, gaps, rule version and the turn it was computed for', () => {
    const state = applyCaseUpdate(
      createCaseState(),
      { workIntent: { object: 'Vorgang', task: 'prüfen', primaryRoute: 'Funktion A' } },
      { turn: 3 }
    );
    expect(readinessOf(state)).toMatchObject({
      level: 'review',
      met: expect.arrayContaining(['Aufgabe benannt', 'zuständige Stelle benannt']),
      missing: expect.arrayContaining(['ein in einer Quelle gesehener oder bestätigter Beleg']),
      ruleVersion: 'readiness-3',
      computedAtTurn: 3,
    });
  });
});

describe('the review checks an analysis answer (practical-use requirement 2026-12-09)', () => {
  const { reviewAnswer } = require('../src/case-state');
  test('the sub-questions reach the review and the new kinds are accepted', async () => {
    const state = applyCaseUpdate(createCaseState(), {
      workIntent: { object: 'Vorgang', task: 'rekonstruieren' },
    });
    const llm = {
      generateStructured: jest.fn(async () => ({
        issues: [
          { kind: 'incomplete_answer', excerpt: 'Teilfrage 3', fix: 'ausarbeiten' },
          { kind: 'state_as_cause', excerpt: 'Endzustand', fix: 'als Hypothese' },
          { kind: 'unverified_technical_name', excerpt: 'Tabelle X', fix: 'als Kandidat' },
        ],
        revisedReply: '',
      })),
    };
    const review = await reviewAnswer('Antwort mit zwei von drei Teilfragen.', state, {
      llm,
      questions: ['A?', 'B?', 'C?'],
    });
    expect(JSON.parse(llm.generateStructured.mock.calls[0][1]).questions).toEqual([
      'A?',
      'B?',
      'C?',
    ]);
    expect(review.issues.map((issue) => issue.kind)).toEqual([
      'incomplete_answer',
      'state_as_cause',
      'unverified_technical_name',
    ]);
  });
});

describe('the review flags unbacked consequences (practice run 2026-12-10)', () => {
  const { reviewAnswer } = require('../src/case-state');
  test('unbacked_consequence is a review kind and is passed on', async () => {
    const state = applyCaseUpdate(createCaseState(), {
      workIntent: { object: 'Lagebild', task: 'reflektieren' },
    });
    const llm = {
      generateStructured: jest.fn(async () => ({
        issues: [{ kind: 'unbacked_consequence', excerpt: 'Verjährung', fix: 'als Prüffrage' }],
        revisedReply: '',
      })),
    };
    const review = await reviewAnswer('Synthetische Antwort mit unbelegter Folge.', state, { llm });
    expect(review.issues.map((issue) => issue.kind)).toEqual(['unbacked_consequence']);
  });
});

describe('an ordered structure gets no appended method blocks (practice run 2026-12-10)', () => {
  const { appendCaseSections } = require('../src/case-state');
  test('the value-of-clarification block is left out for an ordered structure', async () => {
    const state = {
      ...createCaseState(),
      turn: 1,
      resolution: { changedAt: 1, ifClarified: 'A', ifNotClarified: 'B', measuredBy: 'C' },
    };
    expect(await appendCaseSections('Antwort', state, {})).toContain('### Wert der Klärung');
    expect(await appendCaseSections('Antwort', state, { ordered: true })).toBe('Antwort');
  });

  test('in the turn that opens a case the block goes to the notes after the answer', async () => {
    const state = {
      ...createCaseState(),
      turn: 1,
      resolution: { changedAt: 1, ifClarified: 'A', ifNotClarified: 'B', measuredBy: 'C' },
    };
    const deferred = [];
    expect(await appendCaseSections('Antwort', state, { deferred })).toBe('Antwort');
    const { caseNotesBlock } = require('../src/workbench-chat-presentation');
    expect(caseNotesBlock([...deferred, 'Fall F-7'])).toBe(
      'Zum Fall:\n- Wert der Klärung: Mit Klärung: A; Ohne Klärung: B; Bemisst sich an: C\n- Fall F-7'
    );
  });
});

describe('notes about a case opened in this turn (V1 M2b)', () => {
  const { caseNotesBlock, compactNote } = require('../src/workbench-chat-presentation');
  test('each note is one line; empty and repeated notes are dropped', () => {
    expect(compactNote('Die Zuständigkeit ist offen;\nich habe die Triage übergeben.')).toBe(
      'Die Zuständigkeit ist offen; ich habe die Triage übergeben.'
    );
    expect(caseNotesBlock(['', 'Genutzter Skill: x v1', 'Genutzter Skill: x v1'])).toBe(
      'Zum Fall:\n- Genutzter Skill: x v1'
    );
    expect(caseNotesBlock([])).toBe('');
  });
});

describe('the review applies targeted replacements without a full revision (BM-001 on 076c5332)', () => {
  const { reviewAnswer } = require('../src/case-state');
  const state = () =>
    applyCaseUpdate(createCaseState(), { workIntent: { object: 'Vorgang', task: 'prüfen' } });
  const draft =
    '## Befund\n\nDer Vorgang ist gescheitert. Weitere Prüfung folgt.\n\n## Grenzen\n\nKeine.';

  test('an excerpt found once is replaced', async () => {
    const llm = {
      generateStructured: jest.fn(async () => ({
        issues: [
          {
            kind: 'level_confusion',
            excerpt: 'Der Vorgang ist gescheitert.',
            fix: 'auf den Teilvorgang begrenzen',
            replacement: 'Der Teilvorgang endete negativ; der Gesamtvorgang ist offen.',
          },
        ],
        revisedReply: '',
      })),
    };
    const review = await reviewAnswer(draft, state(), { llm });
    expect(review.revised).toBe(true);
    expect(review.reply).toContain('Der Teilvorgang endete negativ; der Gesamtvorgang ist offen.');
    expect(review.reply).not.toContain('Der Vorgang ist gescheitert.');
    expect(review.reply).toContain('## Grenzen');
  });

  test('an excerpt that is missing or ambiguous leaves the draft unchanged', async () => {
    const llm = {
      generateStructured: jest.fn(async () => ({
        issues: [{ kind: 'off_task', excerpt: 'nicht vorhanden', fix: 'x', replacement: 'y' }],
        revisedReply: '',
      })),
    };
    const review = await reviewAnswer(draft, state(), { llm });
    expect(review).toMatchObject({ reply: draft, revised: false });
  });
});

describe('a missing sub-question gets its own section (BM-001 on e96aa564)', () => {
  const { reviewAnswer } = require('../src/case-state');
  const state = () =>
    applyCaseUpdate(createCaseState(), { workIntent: { object: 'Vorgang', task: 'prüfen' } });
  const draft = [
    '## Antworten auf die Teilfragen',
    '',
    '### 1. Erste?',
    '',
    'Antwort eins.',
    '',
    '### 3. Dritte?',
    '',
    'Antwort drei.',
    '',
    '## Grenzen der Aussage',
    '',
    'Keine.',
  ].join('\n');

  test('the missing section is written and inserted in order', async () => {
    const llm = {
      generateStructured: jest
        .fn()
        .mockResolvedValueOnce({ issues: [], revisedReply: '' })
        .mockResolvedValueOnce({ sections: [{ number: 2, text: 'Antwort zwei.' }] }),
    };
    const review = await reviewAnswer(draft, state(), {
      llm,
      questions: ['Erste?', 'Zweite?', 'Dritte?'],
    });
    expect(review.revised).toBe(true);
    const order = ['### 1.', '### 2. Zweite?', 'Antwort zwei.', '### 3.', '## Grenzen'].map(
      (part) => review.reply.indexOf(part)
    );
    expect(
      order.every(
        (position, index) => position >= 0 && (index === 0 || position > order[index - 1])
      )
    ).toBe(true);
  });

  test('an answer without numbered sections is left alone', async () => {
    const llm = { generateStructured: jest.fn(async () => ({ issues: [], revisedReply: '' })) };
    const plain = 'Kurze Antwort ohne nummerierte Abschnitte.';
    const review = await reviewAnswer(plain, state(), { llm, questions: ['A?', 'B?'] });
    expect(review.reply).toBe(plain);
    expect(llm.generateStructured).toHaveBeenCalledTimes(1);
  });
});

describe('an ordered structure gets no route note (Iserlohn practice run 2026-12-12)', () => {
  const { appendCaseSections } = require('../src/case-state');
  test('the provisional route note is left out under an ordered structure', async () => {
    const state = applyCaseUpdate(createCaseState(), {
      workIntent: {
        object: 'Vorgang',
        task: 'prüfen',
        primaryRoute: 'Funktion A',
        confidence: 0.4,
      },
    });
    expect(await appendCaseSections('Antwort', state, {})).toContain('Routing-Hinweis');
    expect(await appendCaseSections('Antwort', state, { ordered: true })).toBe('Antwort');
  });
});

describe('a replacement does not double the text around its excerpt (Iserlohn run on 56f4d166)', () => {
  const { reviewAnswer } = require('../src/case-state');
  test('a repeated lead-in of the replacement is dropped', async () => {
    const state = applyCaseUpdate(createCaseState(), {
      workIntent: { object: 'Vorgang', task: 'prüfen' },
    });
    const draft =
      '## Prüfauftrag\n\n1. Anzeige aller Wechselbelege (als nicht verifizierter Kandidat: Transaktion X) zum Zählpunkt.\n\n## Grenzen\n\nKeine.';
    const llm = {
      generateStructured: jest.fn(async () => ({
        issues: [
          {
            kind: 'unverified_technical_name',
            excerpt: 'Transaktion X',
            fix: 'als Kandidat kennzeichnen',
            replacement: '(als nicht verifizierter Kandidat: Funktion zur Belegübersicht',
          },
        ],
        revisedReply: '',
      })),
    };
    const review = await reviewAnswer(draft, state, { llm });
    expect(review.reply).toContain(
      '(als nicht verifizierter Kandidat: Funktion zur Belegübersicht)'
    );
    expect(review.reply.match(/als nicht verifizierter Kandidat/g)).toHaveLength(1);
  });
});

describe('the review sees the person and never cuts a word (BM-002 T2 on fa2ee92a)', () => {
  const { reviewAnswer } = require('../src/case-state');
  const state = () =>
    applyCaseUpdate(createCaseState(), { workIntent: { object: 'Vorgang', task: 'prüfen' } });

  test("an excerpt ending inside a word is widened to the word's end", async () => {
    const draft =
      'Die Anfrage wurde am 16.10. beantwortet, mit den Antwortcodes A35 und Z12. Danach offen.';
    const llm = {
      generateStructured: jest.fn(async () => ({
        issues: [
          {
            kind: 'unverified_technical_name',
            excerpt: 'beantwortet, mit den Ant',
            fix: 'x',
            replacement: 'beantwortet.',
          },
        ],
        revisedReply: '',
      })),
    };
    const review = await reviewAnswer(draft, state(), { llm });
    expect(review.reply).not.toMatch(/\bwortcodes/u);
    // The replacement closes its sentence, so the rest of that sentence ("A35 und Z12.") is no
    // fragment after the new full stop (T5 chat9 on 44ded394); the next sentence stays.
    expect(review.reply).toBe('Die Anfrage wurde am 16.10. beantwortet. Danach offen.');
  });

  test('the person’s own messages go to the review, newest last and bounded', async () => {
    const llm = {
      generateStructured: jest.fn(async () => ({ issues: [], revisedReply: '' })),
    };
    await reviewAnswer('Antwort mit Code E_0624.', state(), {
      llm,
      personMessages: ['Evidenz: Antwortcode E_0624 am 16.10.', 'x'.repeat(20000), 'Prüfe erneut.'],
    });
    const input = JSON.parse(llm.generateStructured.mock.calls[0][1]);
    expect(input.personMessages[0]).toContain('E_0624');
    expect(input.personMessages.at(-1)).toBe('Prüfe erneut.');
    expect(input.personMessages.join('').length).toBeLessThanOrEqual(16000);
    expect(input.instruction).toContain('personMessages');
  });
});

describe('a gate rewrite never empties a section (practice run 2026-12-14)', () => {
  const { authorityGate } = require('../src/case-state');
  test('a rewrite that drops a letter body is not used; the letter stays', async () => {
    const state = applyCaseUpdate(createCaseState(), {
      workIntent: { object: 'Rechnung', task: 'Zwischenantwort' },
    });
    const body =
      'Wir prüfen derzeit die Voraussetzungen und die für beide Zeiträume vorliegenden Angaben. ' +
      'Eine belastbare Ursache oder ein Termin lässt sich daraus noch nicht ableiten. ' +
      'Wir melden uns nach Abschluss der Prüfung mit dem Ergebnis oder den noch benötigten Angaben.';
    const draft = [
      '## 1) Fakten',
      '',
      'Belegt ist der berichtete Stand. '.repeat(60),
      '',
      '## 3) Zwischenantwort',
      '',
      'Sehr geehrte Damen und Herren,',
      '',
      'vielen Dank für Ihre Anfrage.',
      '',
      body,
      '',
      'Mit freundlichen Grüßen',
    ].join('\n');
    const emptied = draft.replace(body, '');
    const llm = {
      generateStructured: jest
        .fn()
        .mockResolvedValueOnce({
          statements: [
            {
              excerpt:
                'Wir prüfen derzeit die Voraussetzungen und die für beide Zeiträume vorliegenden Angaben.',
              subject: 'status',
              presentedAs: 'existing',
              backing: '',
            },
          ],
        })
        .mockResolvedValueOnce({ revisedReply: emptied }),
    };
    const result = await authorityGate(draft, state, { llm, outbound: true });
    expect(result.reply).toContain(body);
  });

  test('tells the rewrite whether the reply is a letter to a third party', async () => {
    const state = applyCaseUpdate(createCaseState(), {
      workIntent: { object: 'Rechnung', task: 'Abrechnung klären' },
    });
    const reply = `Die Abnahme liegt vor. ${'Belegt ist der berichtete Stand. '.repeat(10)}Die Reisekosten werden derzeit geprüft.`;
    const passage = {
      excerpt: 'Die Reisekosten werden derzeit geprüft.',
      subject: 'status',
      presentedAs: 'existing',
      backing: '',
    };
    const payloads = [];
    for (const outbound of [false, true]) {
      const llm = {
        generateStructured: jest
          .fn()
          .mockResolvedValueOnce({ statements: [passage] })
          .mockImplementationOnce(async (_schema, prompt) => {
            payloads.push(JSON.parse(prompt));
            return { revisedReply: reply };
          }),
      };
      await authorityGate(reply, state, { llm, outbound });
    }
    expect(payloads.map((payload) => payload.letter)).toEqual([false, true]);
    expect(payloads[0].instruction).toMatch(/bei letter false/);
  });
});

describe('a contradiction within one evidence item', () => {
  const relayed = {
    ref: 'n1',
    kind: 'user_reported',
    source: 'Nachricht der Person',
    content: 'Eigene Ablesung 1.200 kWh, Meldung des Messstellenbetreibers 900 kWh zum 31.01.',
  };
  const compare = (relation, difference = '1.200 kWh gegen 900 kWh') =>
    applyCaseUpdate(createCaseState(), {
      evidence: [relayed],
      crossEvidence: [
        { leftRef: 'n1', rightRef: 'n1', relation, difference, consequence: '', clarification: '' },
      ],
    });

  test('is kept when both sides lie in the same evidence item', () => {
    const state = compare('contradicts');
    expect(state.contradictions).toHaveLength(1);
    expect(state.contradictions[0].evidenceIds).toHaveLength(1);
    expect(caseStateView(state).sourceComparison[0]).toMatchObject({
      sources: ['Nachricht der Person'],
      relation: 'contradicts',
    });
  });

  test('is not kept without a named difference or for a relation that marks none', () => {
    expect(compare('contradicts', '').contradictions).toHaveLength(0);
    expect(compare('agrees').contradictions).toHaveLength(0);
  });
});

describe('material the person only mentions is not quoted as read (practice test 2026-12-27)', () => {
  const { reviewAnswer } = require('../src/case-state');
  test('mentioned_as_read is a review kind; its replacement names the statement as the person’s', async () => {
    const state = applyCaseUpdate(createCaseState(), {
      workIntent: { object: 'Netzanmeldung', task: 'klären' },
    });
    const draft = 'Laut der abgelegten Akte ist die Anmeldung bestätigt. Prüfe die Frist.';
    const llm = {
      generateStructured: jest.fn(async () => ({
        issues: [
          {
            kind: 'mentioned_as_read',
            excerpt: 'Laut der abgelegten Akte ist die Anmeldung bestätigt.',
            fix: 'als Angabe der Person',
            replacement:
              'Du schreibst, in deiner Akte sei die Anmeldung bestätigt; die Akte selbst sehe ich hier nicht.',
          },
        ],
        revisedReply: '',
      })),
    };
    const review = await reviewAnswer(draft, state, {
      llm,
      personMessages: ['Die Akte liegt bei mir, dort steht die Bestätigung.'],
    });
    expect(review.issues.map((issue) => issue.kind)).toEqual(['mentioned_as_read']);
    expect(review.reply).toContain('die Akte selbst sehe ich hier nicht');
    expect(review.reply).not.toContain('Laut der abgelegten Akte');
    const prompt = JSON.parse(llm.generateStructured.mock.calls[0][1]);
    expect(String(prompt.instruction)).toContain('mentioned_as_read');
  });
});

describe('case disclosure parties (gate G1 T6, G3 T4)', () => {
  const { createCaseState, keepDisclosure, withCaseDisclosure } = require('../src/case-state');

  test('a named external recipient is kept with its restricted parties, never itself restricted', () => {
    let state = keepDisclosure(createCaseState(), {
      disclosure: {
        external: true,
        recipient: 'Lieferant A',
        restricted: ['Lieferant B', 'Lieferant A'],
      },
    });
    expect(state.disclosure).toMatchObject({
      recipient: 'Lieferant A',
      restricted: ['Lieferant B'],
    });
    // A later turn without a reading of the recipient keeps the case's parties and adds new ones.
    state = keepDisclosure(state, {
      disclosure: { external: false, recipient: '', restricted: ['System X'] },
    });
    expect(state.disclosure.recipient).toBe('Lieferant A');
    expect(state.disclosure.restricted).toEqual(['Lieferant B', 'System X']);
    expect(withCaseDisclosure({ outputKind: 'analysis' }, state).caseDisclosure).toEqual({
      recipient: 'Lieferant A',
      restricted: ['Lieferant B', 'System X'],
      named: ['Lieferant B', 'System X'],
      parties: [],
      own: { identifiers: [], names: [] },
      periods: [],
    });
  });

  // Gate G3 T4: a third party known only from a case document reached the reply, because no
  // turn listed it as restricted.
  test('a party read from a case document before any recipient is restricted in a later reply', () => {
    let state = keepDisclosure(createCaseState(), {
      participants: ['Lieferant A', 'Lieferant C', 'Eigene Organisation'],
    });
    expect(state.disclosure).toMatchObject({
      recipient: '',
      parties: ['Lieferant A', 'Lieferant C', 'Eigene Organisation'],
    });
    state = keepDisclosure(state, {
      disclosure: { external: true, recipient: 'Lieferant A', restricted: [] },
    });
    // Without own identifiers only the recipient is exempt.
    expect(withCaseDisclosure({}, state).caseDisclosure.restricted).toEqual([
      'Lieferant C',
      'Eigene Organisation',
    ]);
  });

  test("the tenant's own organisation is exempt by its identifier or configured name", () => {
    const state = keepDisclosure(
      keepDisclosure(createCaseState(), {
        participants: ['Lieferant C', 'Eigene Organisation', 'Netzstelle 9900000000003'],
      }),
      { disclosure: { external: true, recipient: 'Lieferant A' } }
    );
    const own = { identifiers: ['9900000000003'], names: ['Eigene Organisation'] };
    expect(withCaseDisclosure({}, state, own).caseDisclosure).toMatchObject({
      restricted: ['Lieferant C'],
      own: {
        identifiers: ['9900000000003'],
        names: ['Eigene Organisation', 'Netzstelle 9900000000003'],
      },
    });
  });

  // Gate G3 T4 without a configured own organisation: the common addressee of the case's
  // structured messages is the tenant's own; its name without the identifier is own too.
  test('without configuration the common addressee of the case messages is the own organisation', () => {
    const { addressedOwn } = require('../src/case-state');
    let state = keepDisclosure(
      createCaseState(),
      {
        participants: [
          'Lieferant C (9900000000010)',
          'Eigene Organisation (9900000000003)',
          'Eigene Organisation',
        ],
      },
      {
        addresses: [
          { from: '9900000000010', to: '9900000000003' },
          { from: '9900000000027', to: '9900000000003' },
        ],
      }
    );
    state = keepDisclosure(state, {
      disclosure: { external: true, recipient: 'Lieferant A', restricted: [] },
    });
    expect(state.disclosure.addresses).toHaveLength(2);
    expect(withCaseDisclosure({}, state).caseDisclosure).toMatchObject({
      restricted: ['Lieferant C (9900000000010)'],
      own: {
        identifiers: ['9900000000003'],
        names: ['Eigene Organisation (9900000000003)', 'Eigene Organisation'],
      },
    });
    // A configured entry wins over the addressee read from the messages.
    const configured = { identifiers: ['9900000000010'], names: [] };
    expect(withCaseDisclosure({}, state, configured).caseDisclosure.restricted).toEqual([
      'Eigene Organisation (9900000000003)',
      'Eigene Organisation',
    ]);
    // A single message received: its recipient; no common addressee or two: none.
    expect(addressedOwn([{ from: 'A1', to: 'B1' }])).toEqual(['B1']);
    expect(
      addressedOwn([
        { from: 'A1', to: 'B1' },
        { from: 'C1', to: 'D1' },
      ])
    ).toEqual([]);
    expect(
      addressedOwn([
        { from: 'A1', to: 'B1' },
        { from: 'B1', to: 'A1' },
      ])
    ).toEqual([]);
    expect(addressedOwn([])).toEqual([]);
  });

  test("the recipient's own names, its full legal name included, are never restricted", () => {
    const { sameAddressee } = require('../src/case-state');
    const state = keepDisclosure(
      keepDisclosure(createCaseState(), {
        participants: ['Lieferant A GmbH', 'Lieferant C'],
      }),
      {
        disclosure: {
          external: true,
          recipient: 'Lieferant A',
          restricted: ['Lieferant A GmbH', 'Lieferant C'],
        },
      }
    );
    expect(withCaseDisclosure({}, state).caseDisclosure.restricted).toEqual(['Lieferant C']);
    expect(sameAddressee('Lieferant A GmbH', 'Lieferant A')).toBe(true);
    expect(sameAddressee('lieferant a', 'Lieferant A')).toBe(true);
    // A short recipient name is contained in no other name.
    expect(sameAddressee('Nordnetz GmbH', 'Nord')).toBe(false);
    expect(sameAddressee('Lieferant C', 'Lieferant A')).toBe(false);
  });

  // A reading that misses a party in a later turn: the parties of earlier turns stay restricted.
  test('a party read in an earlier turn stays restricted when a later reading misses it', () => {
    let state = keepDisclosure(createCaseState(), { participants: ['Lieferant C'] });
    state = keepDisclosure(state, {
      participants: [],
      disclosure: { external: true, recipient: 'Lieferant A', restricted: [] },
    });
    state = keepDisclosure(state, { participants: ['Lieferant A'] });
    expect(withCaseDisclosure({ participants: [] }, state).caseDisclosure.restricted).toEqual([
      'Lieferant C',
    ]);
  });

  test('without any recipient the case and the situation stay unchanged', () => {
    const state = createCaseState();
    expect(keepDisclosure(state, { disclosure: { external: false, restricted: ['X'] } })).toBe(
      state
    );
    const situation = { outputKind: 'analysis' };
    expect(withCaseDisclosure(situation, state)).toBe(situation);
  });
});
