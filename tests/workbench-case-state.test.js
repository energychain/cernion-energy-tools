'use strict';

// The workbench keeps the shared case state per conversation (BK-01..04): updated from the turn,
// handed to the answer and used to check the answer before output.
jest.mock('../src/llm-client', () => ({ generateStructured: jest.fn(), generateText: jest.fn() }));
const llm = require('../src/llm-client');
const { applyCaseUpdate, createCaseState } = require('../src/case-state');
const workbenchCaseState = require('../src/workbench-case-state');
const understanding = require('../src/workbench-understanding');

const claim = (text) => ({
  text,
  origin: 'input',
  specific: false,
  supported: 'model',
  completedAction: false,
  evidenceIds: [],
});
const situation = {
  concern: 'Abweichende Referenz',
  situation: 'Datei und Bild nennen verschiedene Objekte.',
  participants: [],
  identifiers: [],
  deadlines: [],
  hypotheses: [],
  missingInformation: [],
  requestedAction: {
    description: 'Abweichung einordnen.',
    externalEffect: false,
    draftRequested: false,
  },
  turnKind: 'work',
  retrievalTerms: [],
};
const emptyDelta = {
  workIntent: {
    object: 'Objekt 7',
    task: 'Abweichung einordnen',
    requestedOutcome: 'Unterschied und nächster Schritt',
    role: '',
    consequenceOfMisframing: '',
    ambiguous: false,
    separatingQuestion: '',
  },
  routeFit: [],
  evidence: [],
  claims: [],
  hypothesisUpdates: [],
  crossEvidence: [],
  openQuestions: [],
  nextActions: [],
  closureCriteria: [],
};

beforeEach(() => jest.resetAllMocks());

test('documents and retrieved sources are observed evidence, stored statements stay reports', () => {
  expect(
    workbenchCaseState.turnEvidence(
      {
        documents: [
          { name: 'a.txt', text: 'Objekt 7' },
          { name: 'leer', text: ' ' },
        ],
      },
      {
        evidence: [
          { source: 'tenant-memory', title: 'Aussage', value: 'Objekt 7 ist aktiv' },
          { source: 'knowledge-rag', title: 'Handbuch', value: 'Regel' },
          { source: 'knowledge-rag', value: '' },
        ],
      }
    )
  ).toEqual([
    { source: 'Dokument a.txt', kind: 'source_observed', content: 'Objekt 7' },
    { source: 'Aussage', kind: 'user_reported', content: 'Objekt 7 ist aktiv' },
    { source: 'Handbuch', kind: 'source_observed', content: 'Regel' },
  ]);
});

test('the update reads the turn; a failed update keeps the previous state', async () => {
  llm.generateStructured.mockResolvedValueOnce(emptyDelta);
  const state = await workbenchCaseState.updateTurnCaseState({
    previous: null,
    envelope: { userRequest: 'Passt das?', documents: [{ name: 'a.txt', text: 'Objekt 7' }] },
    retrieval: { evidence: [] },
    tenantId: 't1',
  });
  const input = JSON.parse(llm.generateStructured.mock.calls[0][1]);
  expect(input.message).toBe('Passt das?');
  expect(input.newEvidence).toEqual([
    { source: 'Dokument a.txt', kind: 'source_observed', content: 'Objekt 7' },
  ]);
  expect(state.workIntent.task).toBe('Abweichung einordnen');

  const warn = jest.fn();
  llm.generateStructured.mockRejectedValueOnce(new Error('down'));
  const kept = await workbenchCaseState.updateTurnCaseState({
    previous: state,
    envelope: { userRequest: 'weiter' },
    retrieval: {},
    logger: { warn },
  });
  expect(kept).toBe(state);
  expect(warn.mock.calls[0][0]).toContain('down');
});

test('the answer receives the case-state view and its rules', async () => {
  llm.generateText.mockResolvedValueOnce(
    JSON.stringify({
      expectation: [],
      interpretation: [claim('Datei und Bild betreffen verschiedene Objekte.')],
      nextSteps: [],
      draft: [],
    })
  );
  const caseView = {
    workIntent: { task: 'Abweichung einordnen' },
    activeHypotheses: [{ id: 'H1', statement: 'Verwechslung', status: 'open' }],
  };
  await understanding.answer({ situation, retrieval: { evidence: [] }, caseView });
  const prompt = JSON.parse(llm.generateText.mock.calls[0][0]);
  expect(prompt.caseState).toEqual(caseView);
  expect(prompt.caseStateRules.join(' ')).toContain('noLongerValid');
  expect(prompt.caseStateRules.join(' ')).not.toContain('Steht delivery im caseState');
  llm.generateText.mockResolvedValueOnce(
    JSON.stringify({ expectation: [], interpretation: [claim('x')], nextSteps: [], draft: [] })
  );
  await understanding.answer({ situation, retrieval: { evidence: [] } });
  expect(JSON.parse(llm.generateText.mock.calls[1][0])).not.toHaveProperty('caseState');
});

test('the answer receives the system map with its rule, and material only mentioned is no source', async () => {
  llm.generateText.mockResolvedValueOnce(
    JSON.stringify({ expectation: [], interpretation: [claim('x')], nextSteps: [], draft: [] })
  );
  const systemMap = {
    systems: [{ screens: ['App: Verträge Suche'], steps: [], flows: [] }],
  };
  await understanding.answer({
    situation,
    retrieval: { evidence: [] },
    caseView: { workIntent: { task: 'Abweichung einordnen' } },
    systemMap,
  });
  const prompt = JSON.parse(llm.generateText.mock.calls[0][0]);
  expect(prompt.systemMap).toEqual(systemMap);
  expect(prompt.systemMapRule).toContain('An einen Fall übergeben');
  expect(prompt.materialInstruction).toContain('nur dann Quelle');
  const rules = prompt.caseStateRules.join(' ');
  expect(rules).toContain('Sprachform');
  expect(rules).toContain('nur dann Quelle');

  llm.generateText.mockResolvedValueOnce(
    JSON.stringify({ expectation: [], interpretation: [claim('x')], nextSteps: [], draft: [] })
  );
  await understanding.answer({ situation, retrieval: { evidence: [] } });
  expect(JSON.parse(llm.generateText.mock.calls[1][0])).not.toHaveProperty('systemMap');
});

test('the answer reads a receipt by its direction and corrects an earlier recommendation aloud', async () => {
  llm.generateText.mockResolvedValueOnce(
    JSON.stringify({ expectation: [], interpretation: [claim('x')], nextSteps: [], draft: [] })
  );
  await understanding.answer({
    situation,
    retrieval: { evidence: [] },
    caseView: { workIntent: { task: 'Anfrage des Lieferanten beantworten' } },
  });
  const prompt = JSON.parse(llm.generateText.mock.calls[0][0]);
  for (const text of [prompt.materialInstruction, prompt.caseStateRules.join(' ')]) {
    expect(text).toContain('Richtung (Eingang oder Ausgang)');
    expect(text).toContain('Meine Empfehlung von vorhin trägt nicht');
  }
  expect(prompt.instruction).toContain('höchstens drei');
  expect(prompt.instruction).not.toContain('maximal zwei Varianten');
});

test('a draft keeps one variant per possible check result, up to three', () => {
  const variant = (condition, text) => ({ text, condition, origin: 'model', supported: 'model' });
  const draft = understanding.renderDraft([
    variant('unsere Antwort ist versandt und quittiert', 'Text A'),
    variant('unsere Antwort ist versandt, aber nicht quittiert', 'Text B'),
    variant('es gibt keine Antwort von uns', 'Text C'),
    variant('ein vierter Fall', 'Text D'),
  ]);
  expect(draft).toContain('Variante C – wenn es gibt keine Antwort von uns');
  expect(draft).toContain('Text C');
  expect(draft).not.toContain('Text D');
});

test('review and authority gate read the company method the answer read whole, nothing else', async () => {
  const state = applyCaseUpdate(createCaseState(), emptyDelta);
  const reply = { responseText: 'Die Testprüfung liefert den Nachweis.', draft: '', questions: [] };
  llm.generateStructured.mockResolvedValueOnce({ issues: [], revisedReply: '' });
  llm.generateStructured.mockResolvedValueOnce({ statements: [] });
  await workbenchCaseState.reviewTurnReply(reply, state, {
    evidence: [
      {
        title: 'Unternehmenswissen',
        value: 'Rollenfamilien: Testprüfung; Testfreigabe.',
        metadata: { keepWhole: true },
      },
      { title: 'Archiv', value: 'Ein gewöhnlicher Treffer.', metadata: {} },
    ],
  });
  for (const [, prompt] of llm.generateStructured.mock.calls.slice(-2)) {
    const turn = JSON.parse(prompt).evidence.filter((item) => item.id.startsWith('w'));
    expect(turn).toEqual([
      {
        id: 'w1',
        kind: 'source_observed',
        source: 'Unternehmenswissen',
        content: 'Rollenfamilien: Testprüfung; Testfreigabe.',
      },
    ]);
  }
});

test('a skill reaches review and gate whole, all sections in order (pilot UAT 2026-12-14)', async () => {
  const state = applyCaseUpdate(createCaseState(), emptyDelta);
  const reply = { responseText: 'Freigabe durch die Abteilungsleitung.', draft: '', questions: [] };
  llm.generateStructured.mockResolvedValueOnce({ issues: [], revisedReply: '' });
  llm.generateStructured.mockResolvedValueOnce({ statements: [] });
  const sections = ['Zweck', 'Voraussetzung', 'Rollen', 'Vorgehen', 'Vorgaben', 'Fristen'];
  await workbenchCaseState.reviewTurnReply(reply, state, {
    evidence: sections.map((title, index) => ({
      title: 'Skill test-skill v1',
      value: `Inhalt ${index + 1}`,
      metadata: { keepWhole: true, sectionTitle: title },
    })),
  });
  for (const [, prompt] of llm.generateStructured.mock.calls.slice(-2)) {
    const turn = JSON.parse(prompt).evidence.filter((item) => item.id.startsWith('w'));
    expect(turn).toHaveLength(1);
    expect(turn[0].source).toBe('Skill test-skill v1');
    expect(turn[0].content).toContain('## Vorgaben Inhalt 5');
    expect(turn[0].content).toContain('## Fristen Inhalt 6');
  }
});

test('general domain knowledge enters the case update labelled as such, never as case evidence', async () => {
  llm.generateStructured.mockResolvedValueOnce(emptyDelta);
  await workbenchCaseState.updateTurnCaseState({
    previous: null,
    envelope: { userRequest: 'Wie gehen wir mit DOC-DEMO-1 um?' },
    retrieval: {
      evidence: [
        { source: 'willi-mako', title: 'Konsultationsfassung 2025', value: 'Allgemeiner Text.' },
        { source: 'documents', title: 'DOC-DEMO-1', value: 'Unterlage des Falls.' },
      ],
    },
    tenantId: 'tenant-a',
  });
  const prompt = JSON.parse(llm.generateStructured.mock.calls.at(-1)[1]);
  const sources = JSON.stringify(prompt);
  expect(sources).toContain('Allgemeines Fachwissen: Konsultationsfassung 2025');
  expect(sources).not.toContain('Allgemeines Fachwissen: DOC-DEMO-1');
  expect(sources).toContain('keine Evidenz dieses Falls');
});

test('the next case update reads what the previous answer delivered (REG-01 T01 matrix)', async () => {
  llm.generateStructured.mockResolvedValueOnce(emptyDelta);
  await workbenchCaseState.updateTurnCaseState({
    previous: null,
    envelope: { userRequest: 'Weiter mit der OCR-Variante.' },
    retrieval: { evidence: [] },
    tenantId: 'tenant-a',
    lastAnswer: '## Evidenzmatrix\n| Beleg | Status |\n| ACK-DEMO-1 | Transportquittung |',
  });
  const prompt = JSON.parse(llm.generateStructured.mock.calls.at(-1)[1]);
  expect(prompt.lastAnswer).toContain('## Evidenzmatrix');
  expect(prompt.instruction).toContain('wenn lastAnswer sein Ergebnis bereits geliefert hat');
  llm.generateStructured.mockResolvedValueOnce(emptyDelta);
  await workbenchCaseState.updateTurnCaseState({
    previous: null,
    envelope: { userRequest: 'Erste Frage.' },
    retrieval: { evidence: [] },
    tenantId: 'tenant-a',
  });
  expect(JSON.parse(llm.generateStructured.mock.calls.at(-1)[1])).not.toHaveProperty('lastAnswer');
});

test('the reply is revised where the check flags it, drafts included', async () => {
  const state = applyCaseUpdate(createCaseState(), emptyDelta);
  const reply = {
    responseText: 'Ursache ist A oder B, das ist geprüft.',
    draft: '',
    questions: [],
  };
  llm.generateStructured.mockResolvedValueOnce({
    issues: [{ kind: 'overstated_evidence', excerpt: 'geprüft', fix: 'als Annahme' }],
    revisedReply: 'Ursache ist vermutlich A oder B; das ist noch nicht geprüft.',
  });
  // The authority gate (DEV-UAT-003) then finds no organizational statement in the revision.
  llm.generateStructured.mockResolvedValueOnce({ statements: [] });
  expect((await workbenchCaseState.reviewTurnReply(reply, state)).responseText).toBe(
    'Ursache ist vermutlich A oder B; das ist noch nicht geprüft.'
  );
  expect(JSON.parse(llm.generateStructured.mock.calls[1][1]).reply).toBe(
    'Ursache ist vermutlich A oder B; das ist noch nicht geprüft.'
  );
  // A draft is checked as well: a letter asserting liability without evidence is corrected.
  const withDraft = {
    responseText: 'Entwurf: Wir nehmen Sie für unsere Erlösausfälle in Haftung.',
    draft: 'Wir nehmen Sie für unsere Erlösausfälle in Haftung.',
    questions: [],
  };
  llm.generateStructured.mockResolvedValueOnce({
    issues: [{ kind: 'unbacked_legal_claim', excerpt: 'in Haftung', fix: 'als offene Frage' }],
    revisedReply:
      'Entwurf zur Freigabe: Das Ticket ist seit mehreren Tagen offen; ob ein Anspruch besteht, prüft die Vertragsfunktion.',
  });
  llm.generateStructured.mockResolvedValueOnce({ statements: [] });
  expect((await workbenchCaseState.reviewTurnReply(withDraft, state)).responseText).toMatch(
    /prüft die Vertragsfunktion/u
  );
  expect(await workbenchCaseState.reviewTurnReply(reply, null)).toBe(reply);
  // Review and authority gate for both replies; none without case state.
  expect(llm.generateStructured).toHaveBeenCalledTimes(4);
});

test('the station artefact and the value of clarification follow the reviewed reply', async () => {
  const state = applyCaseUpdate(
    createCaseState(),
    {
      ...emptyDelta,
      artifactUpdate: { set: true, artifact: 'AF-7 Klärobjekt', station: 'S2', fields: [] },
      resolutionValue: {
        set: true,
        ifClarified: 'Vorgang läuft weiter',
        ifNotClarified: 'Vorgang bleibt stehen',
        measuredBy: '',
      },
    },
    { turn: 1 }
  );
  const reply = { responseText: 'Einordnung des Falls.', draft: '', questions: [] };
  llm.generateStructured
    .mockResolvedValueOnce({ issues: [], revisedReply: '' })
    .mockResolvedValueOnce({ statements: [] })
    .mockResolvedValueOnce({
      rows: [{ field: 'Befund', content: 'Ablehnung liegt vor', status: 'belegt', origin: 'n1' }],
    });
  const text = (await workbenchCaseState.reviewTurnReply(reply, state)).responseText;
  expect(text).toMatch(/^Einordnung des Falls\.\n\n### AF-7 Klärobjekt \(S2\)/u);
  expect(text).toContain('### Wert der Klärung');
  // The artefact without fields from the source is filled with the default fields.
  expect(llm.generateStructured.mock.calls.at(-1)[1]).toContain('Entscheidende Funktion');
  // A document draft stays as it is.
  llm.generateStructured
    .mockResolvedValueOnce({ issues: [], revisedReply: '' })
    .mockResolvedValueOnce({ statements: [] });
  const draft = { ...reply, draft: 'Sehr geehrte Damen und Herren' };
  expect(await workbenchCaseState.reviewTurnReply(draft, state)).toBe(draft);
});

test('in a later case turn the value of clarification follows as a compact note, not a section', async () => {
  const state = applyCaseUpdate(
    createCaseState(),
    {
      ...emptyDelta,
      resolutionValue: {
        set: true,
        ifClarified: 'Vorgang läuft weiter',
        ifNotClarified: 'Vorgang bleibt stehen',
        measuredBy: '',
      },
    },
    { turn: 1 }
  );
  const reply = { responseText: 'Einordnung des Falls.', draft: '', questions: [] };
  llm.generateStructured
    .mockResolvedValueOnce({ issues: [], revisedReply: '' })
    .mockResolvedValueOnce({ statements: [] });
  const deferred = [];
  const text = (await workbenchCaseState.reviewTurnReply(reply, state, { deferred })).responseText;
  expect(text).not.toContain('Wert der Klärung');
  const block = require('../src/workbench-chat-presentation').caseNotesBlock(deferred);
  expect(block).toBe(
    'Zum Fall:\n- Wert der Klärung: Mit Klärung: Vorgang läuft weiter; Ohne Klärung: Vorgang bleibt stehen'
  );
});

describe('background reflection in the workbench', () => {
  const p = { tenantId: 't1', actorId: 'a1' };
  const envelope = { channel: 'api', conversationId: 'c1', userRequest: 'x' };
  const fakeDb = (doc) => {
    const store = { doc };
    return {
      store,
      get: async () => {
        if (!store.doc) throw Object.assign(new Error('missing'), { status: 404 });
        return structuredClone(store.doc);
      },
      put: async (next) => {
        store.doc = structuredClone(next);
      },
    };
  };
  const previous = process.env.CASE_REFLECTION;
  afterEach(() => {
    if (previous === undefined) delete process.env.CASE_REFLECTION;
    else process.env.CASE_REFLECTION = previous;
  });

  test('one reflection per conversation is merged into the stored state only', async () => {
    process.env.CASE_REFLECTION = 'true';
    const state = applyCaseUpdate(createCaseState(), {
      hypothesisUpdates: [
        { statement: 'Ursache P', status: 'open', evidenceRefs: [], reason: 'r' },
      ],
    });
    const db = fakeDb({
      _id: 'k',
      expiresAt: Date.now() + 60000,
      lastUserRequest: 'neuer Turn',
      lastAnswer: 'neue Antwort',
      caseState: state,
    });
    llm.generateStructured.mockResolvedValue({
      ...emptyDelta,
      hypothesisUpdates: [
        {
          hypothesisId: 'H1',
          statement: 'Ursache P',
          status: 'superseded',
          evidenceRefs: [],
          reason: 'Q erklärt mehr',
        },
        { statement: 'Ursache Q', status: 'supported', evidenceRefs: [], reason: 'Abgleich' },
      ],
      addendum: 'Q erklärt den Stand besser als P.',
    });
    const service = { conversationsDb: db };
    const first = workbenchCaseState.scheduleReflection(service, p, envelope, { caseState: state });
    const second = workbenchCaseState.scheduleReflection(service, p, envelope, {
      caseState: state,
    });
    // A turn that ends while a reflection runs is reflected afterwards, once.
    workbenchCaseState.scheduleReflection(service, p, envelope, { caseState: state });
    expect(second).toBe(first);
    await first;
    await workbenchCaseState.reflections.settled('t1:a1:api:c1');
    const merged = db.store.doc.caseState;
    expect(llm.generateStructured).toHaveBeenCalledTimes(2);
    expect(llm.generateStructured.mock.calls[0][2]).toMatchObject({ phase: 'case_reflection' });
    expect(db.store.doc).toMatchObject({
      lastUserRequest: 'neuer Turn',
      lastAnswer: 'neue Antwort',
    });
    expect(db.store.doc.caseState.pendingAddendum).toBe('Q erklärt den Stand besser als P.');
    expect(merged.hypotheses.map((h) => h.status)).toEqual(['superseded', 'supported']);
  });

  test('disabled reflection or a state without turns schedules nothing', () => {
    process.env.CASE_REFLECTION = 'false';
    const service = { conversationsDb: fakeDb(null) };
    const state = applyCaseUpdate(createCaseState(), emptyDelta);
    expect(
      workbenchCaseState.scheduleReflection(service, p, envelope, { caseState: state })
    ).toBeNull();
    process.env.CASE_REFLECTION = 'true';
    expect(
      workbenchCaseState.scheduleReflection(service, p, envelope, { caseState: createCaseState() })
    ).toBeNull();
  });

  test('the addendum precedes the next answer once', () => {
    const state = {
      ...applyCaseUpdate(createCaseState(), emptyDelta),
      pendingAddendum: 'Q statt P.',
    };
    const { reply, caseState } = workbenchCaseState.withAddendum(
      { responseText: 'Antwort.' },
      state
    );
    expect(reply.responseText).toBe('Ergänzung zu meiner letzten Antwort: Q statt P.\n\nAntwort.');
    expect(caseState.pendingAddendum).toBe('');
    const plain = { responseText: 'Antwort.' };
    expect(workbenchCaseState.withAddendum(plain, caseState).reply).toBe(plain);
  });
});

test('a fallback answer is not revised by the case review', async () => {
  const workbenchCaseState = require('../src/workbench-case-state');
  const reply = {
    responseText: 'Eine verlässliche neue Bewertung ist gerade nicht zustande gekommen.',
    answerStatus: 'fallback',
  };
  const state = require('../src/case-state').applyCaseUpdate(
    require('../src/case-state').createCaseState(),
    { evidence: [], claims: [], hypothesisUpdates: [] }
  );
  await expect(workbenchCaseState.reviewTurnReply(reply, state, {})).resolves.toBe(reply);
});

test('a rule tied to a part of the case view is sent only when that part is there', () => {
  const {
    CASE_VIEW_RULES,
    caseViewRules,
    caseStateView,
    createCaseState,
  } = require('../src/case-state');
  const general = caseViewRules({});
  expect(general.length).toBeLessThan(CASE_VIEW_RULES.length);
  expect(general.join(' ')).not.toContain('envelope.route provisional');
  expect(general.join(' ')).toContain('Sprachform');
  const provisional = caseViewRules({ envelope: { route: { provisional: true } } });
  expect(provisional.join(' ')).toContain('envelope.route provisional');
  expect(caseViewRules({ delivery: { parts: [] } }).join(' ')).toContain('Steht delivery');
  // Without a view every rule stays.
  expect(caseViewRules(null)).toEqual(CASE_VIEW_RULES);
  // An empty case gets clearly fewer rules than the whole set.
  const empty = caseViewRules(caseStateView(createCaseState())).join('\n').length;
  expect(empty).toBeLessThan(CASE_VIEW_RULES.join('\n').length * 0.7);
});

test('a knowledge question gets no case-work rules and no appended case blocks', async () => {
  const {
    caseViewRules,
    knowledgeTurn,
    appendCaseSections,
    createCaseState,
  } = require('../src/case-state');
  const view = {
    envelope: { route: { basis: 'Organisationsmodell v1', primary: 'Funktion A' } },
    nextActions: [{ action: 'Prüfen' }],
  };
  const work = caseViewRules(view).join(' ');
  const knowledge = caseViewRules(view, { knowledge: true }).join(' ');
  expect(work).toContain('basis Organisationsmodell');
  expect(work).toContain('keine Unternehmensmethode');
  expect(knowledge).not.toContain('basis Organisationsmodell');
  expect(knowledge).not.toContain('keine Unternehmensmethode');
  expect(knowledge).not.toContain('Schließe mit dem nächsten ausführbaren Schritt');
  expect(knowledge).not.toContain('Parkstand und Wiedervorlage');
  // Provenance and tone stay.
  expect(knowledge).toContain('claims.basis');
  expect(knowledge).toContain('Sprachform');
  // The turn kind comes from the understanding; a turn that asks for a case stays case work.
  expect(knowledgeTurn({ turnKind: 'knowledge' })).toBe(true);
  expect(knowledgeTurn({ turnKind: 'work' })).toBe(false);
  expect(knowledgeTurn({ turnKind: 'knowledge', caseSearch: { requested: true } })).toBe(false);
  // A review day proposed in this turn and a provisional route are not appended.
  const state = {
    ...createCaseState(),
    turn: 2,
    core: {
      primaryNextAction: {
        action: 'Zählerstand prüfen',
        reviewDay: '2027-01-11',
        reviewDayProposed: true,
        reviewDayProposedTurn: 2,
      },
    },
    envelope: { route: { provisional: true, primary: 'Funktion A', confidence: 0.4 } },
  };
  const worked = await appendCaseSections('Antwort.', state, {});
  expect(worked).toContain('Wiedervorlage vorgeschlagen');
  expect(await appendCaseSections('Antwort.', state, { knowledge: true })).toBe('Antwort.');
});
