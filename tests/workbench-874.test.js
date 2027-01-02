'use strict';

// These cases exercise masked LLM input, which is off by default (LLM_PROMPT_SCRUBBING).
const previousPromptScrubbing = process.env.LLM_PROMPT_SCRUBBING;
process.env.LLM_PROMPT_SCRUBBING = 'true';
afterAll(() => {
  if (previousPromptScrubbing === undefined) delete process.env.LLM_PROMPT_SCRUBBING;
  else process.env.LLM_PROMPT_SCRUBBING = previousPromptScrubbing;
});

jest.mock('../src/llm-client', () => ({
  generateStructured: jest.fn(),
  generateText: jest.fn(),
  generateChat: jest.fn(),
}));
const path = require('node:path');
const llm = require('../src/llm-client');
const { generateCommunicationFixture } = require('../scripts/generate-workbench-874-fixtures');
const {
  answer,
  understand,
  questionsFor,
  SITUATION_SCHEMA,
} = require('../src/workbench-understanding');
const { mergePreferences, validateCommunication } = require('../src/workbench-communication');
const { reviewDisclosure } = require('../src/workbench-disclosure-review');
const { resolveCodes } = require('../src/workbench-codes');
const { citedSource } = require('../src/workbench-code-sources');
const { buildTurnMemory, safeTurnMemory } = require('../src/workbench-turn-memory');
const { renderCaseMemory } = require('../src/workbench-case-search');
const { createCaseBroker, auth } = require('./helpers/case-linking-broker');
const fixture = generateCommunicationFixture();
beforeEach(() => jest.clearAllMocks());

test('all nine acceptance scenarios are generated and included in the practice gate', () => {
  expect(fixture.scenarios).toHaveLength(9);
  expect(fixture.scenarios.map((item) => item.id)).toEqual(
    Array.from({ length: 9 }, (_, i) => `communication-${i + 1}`)
  );
  expect(
    require('../scripts/practice-evaluation-checks').auditPracticeFixtures({
      schemaVersion: '1.0',
      scenarios: fixture.scenarios,
    })
  ).toEqual([]);
});

test.each([0, 1])(
  'scenarios 1/2: every unsupported code stays explicitly unproven (%i)',
  async (index) => {
    const turn = fixture.scenarios[index].turns[0];
    const references = turn.expect.rules.codes.map((value) => ({
      value,
      family: 'Prüfcode',
      basis: turn.message,
    }));
    const ctx = { meta: {}, call: jest.fn().mockResolvedValue({ results: [] }) };
    const resolved = await resolveCodes(ctx, { identifiers: [], codeReferences: references }, {});
    const result = await answer({
      situation: fixture.situation(turn.message, {
        codeReferences: references,
        codeMeaningQuestion: true,
        codeResolutions: resolved.resolutions,
      }),
      message: turn.message,
      tenantId: fixture.tenantId,
      retrieval: { evidence: resolved.evidence },
    });
    for (const code of references)
      expect(result.responseText).toContain(`Bedeutung von ${code.value} nicht belegt`);
    expect(result.responseText).not.toMatch(/typischerweise/u);
    expect(llm.generateText).not.toHaveBeenCalled();
  }
);

test('A.1: meanings retain exact quoted source and location; unrelated families and undocumented hits fail closed', async () => {
  const { code, source, differentCode, differentFamily } = fixture.codeSourceFixture;
  expect(citedSource(source, code)).toEqual(expect.objectContaining(source));
  expect(citedSource({ ...source, sectionId: '' }, code)).toBeNull();
  expect(citedSource({ ...source, excerpt: differentCode }, code)).toBeNull();
  expect(citedSource({ ...source, excerpt: differentFamily }, code)).toBeNull();
  const ctx = {
    meta: {},
    call: jest.fn(async (action) =>
      action === 'knowledge-rag.query' ? { results: [source] } : { data: { sources: [] } }
    ),
  };
  const result = await resolveCodes(
    ctx,
    { identifiers: [], codeReferences: [{ ...code, basis: code.value }] },
    {}
  );
  expect(result.resolutions[0].status).toBe('resolved');
  expect(result.evidence[0]).toMatchObject({
    source: 'knowledge-rag',
    metadata: { sectionId: source.sectionId },
  });
});

test('A.2: source access permissions remain binding', async () => {
  const ctx = { meta: {}, call: jest.fn() };
  const result = await resolveCodes(
    ctx,
    { identifiers: [], codeReferences: [fixture.codeSourceFixture.code] },
    { 'willi-mako': false, 'knowledge-rag': false, 'knowledge-rag-federated': false }
  );
  expect(ctx.call).not.toHaveBeenCalled();
  expect(result.resolutions[0].status).toBe('unresolved');
});

test('scenario 3: literal glossary definition persists, is usable in another chat, is audited and redacted on deletion', async () => {
  const app = await createCaseBroker();
  for (const name of ['object-store', 'tenant-memory-policy']) {
    const schema = require(`../services/${name}.service`);
    app.broker.createService({
      ...schema,
      settings: { ...schema.settings, dbPath: path.join(app.dir, name) },
    });
  }
  const meta = auth(fixture.actorId, ['ROLE_ALPHA', 'ROLE_TENANT_ADMIN'], fixture.tenantId);
  const p = {
    tenantId: fixture.tenantId,
    actorId: fixture.actorId,
    roles: meta.apiToken.roles,
    clearance: [],
  };
  const ctx = {
    broker: app.broker,
    meta,
    params: {},
    call: (name, params, options) =>
      app.broker.call(name, params, { ...options, meta: { ...meta, ...options?.meta } }),
  };
  const message = fixture.scenarios[2].turns[0].message;
  const assertion = {
    text: message,
    basis: message,
    glossary: fixture.glossary,
    scope: 'organization',
    commitment: 'assessment',
    anchors: [{ value: fixture.term, qualifier: '', aliases: [] }],
    time: {},
    expiresAt: '',
  };
  try {
    await app.broker.start();
    const saved = await require('../src/tenant-memory').capture(ctx, p, {
      situation: fixture.situation(message, {
        turnKind: 'work',
        tenantMemory: { assertions: [assertion] },
      }),
      envelope: { userRequest: message, conversationId: 'synthetic-glossary', channel: 'api' },
    });
    expect(saved.ids).toHaveLength(1);
    const found = await require('../src/workbench-tenant-glossary').loadTenantGlossary(
      ctx,
      p,
      fixture.scenarios[2].turns[1].message,
      meta
    );
    expect(found[0]).toMatchObject(fixture.glossary);
    const listed = await app.broker.call('tenant-memory-policy.glossary', {}, { meta });
    expect(listed.statements[0]).toMatchObject({
      statementKind: 'glossary',
      glossary: fixture.glossary,
    });
    await app.broker.call(
      'tenant-memory-policy.delete',
      { id: saved.ids[0], reason: 'Synthetische Bereinigung' },
      { meta }
    );
    expect(
      await require('../src/workbench-tenant-glossary').loadTenantGlossary(
        ctx,
        p,
        fixture.term,
        meta
      )
    ).toEqual([]);
    expect(
      (await app.broker.call('tenant-memory-policy.list', {}, { meta })).statements[0].glossary
    ).toBeUndefined();
    await expect(
      app.broker.call(
        'tenant-memory-policy.glossary',
        {},
        { meta: auth(fixture.actorId, ['ROLE_ALPHA'], fixture.tenantId) }
      )
    ).rejects.toMatchObject({ code: 403 });
  } finally {
    await app.cleanup();
  }
});

test('scenario 4: separate disclosure pass replaces external internals while preserving internal analysis', async () => {
  const parsed = {
    interpretation: [fixture.claim('Intern: System A und Lieferant B prüfen.')],
    draft: [
      fixture.claim(
        'Guten Tag Lieferant A,\nSystem A wird mit Lieferant B geprüft.\nMit freundlichen Grüßen'
      ),
    ],
  };
  const situation = fixture.situation('', {
    disclosure: {
      external: true,
      recipient: 'Lieferant A',
      restricted: ['System A', 'Lieferant B'],
    },
  });
  llm.generateStructured.mockResolvedValue({
    paragraphs: [
      {
        index: 0,
        safe: false,
        replacement:
          'Guten Tag Lieferant A,\nDie Zuordnung ist in Klärung mit beteiligten Stellen.\nMit freundlichen Grüßen',
        reason: 'Nicht erforderliche Interna',
      },
      { index: 1, safe: true, replacement: '', reason: '', audience: 'internal' },
    ],
  });
  await reviewDisclosure(parsed, situation, { tenantId: fixture.tenantId });
  expect(parsed.interpretation[0].text).toContain('Lieferant B');
  expect(parsed.draft[0].text).not.toMatch(/Lieferant B|System A/u);
  expect(llm.generateStructured).toHaveBeenCalledTimes(1);
});

test('the neutral fallback for restricted paragraphs stands once (conversation pack CROSS-004)', async () => {
  const texts = [
    'Guten Tag Lieferant A,\nwir melden einen Stau in System A.\nMit freundlichen Grüßen',
    'System A blockiert seit Tagen die Bearbeitung.',
    'Lieferant B hat den Fehler in System A bestätigt.',
    'Bitte melden Sie sich bis Freitag.',
  ];
  const parsed = { draft: texts.map((text) => fixture.claim(text)) };
  const situation = fixture.situation('', {
    disclosure: {
      external: true,
      recipient: 'Lieferant A',
      restricted: ['System A', 'Lieferant B'],
    },
  });
  // The model marks every paragraph safe; the literal boundary still replaces the restricted ones.
  llm.generateStructured.mockResolvedValue({
    paragraphs: texts.map((_text, index) => ({ index, safe: true, replacement: '', reason: '' })),
  });
  await reviewDisclosure(parsed, situation, { tenantId: fixture.tenantId });
  const letter = parsed.draft.map((claim) => claim.text).join('\n\n');
  expect(letter).not.toMatch(/System A|Lieferant B/u);
  expect(letter.match(/Der Sachstand ist in Klärung mit beteiligten Stellen\./gu)).toHaveLength(1);
  expect(parsed.draft.map((claim) => claim.text)).toEqual([
    'Guten Tag Lieferant A,\n\nDer Sachstand ist in Klärung mit beteiligten Stellen.\n\nMit freundlichen Grüßen',
    'Bitte melden Sie sich bis Freitag.',
  ]);
});

// Gate G3 T4: the draft was clean, but the sentence to the person said what to send and named
// another supplier ("Antworte … mit den belegten Fakten: … Vertrag mit Lieferant B …").
test('a sentence that dictates what goes to the recipient is reviewed like the draft', async () => {
  const dictated = 'Antworte Lieferant A mit den Fakten: Der Vertrag lag bei Lieferant B.';
  const diagnosis = 'Der Vertrag lag bis September bei Lieferant B.';
  const parsed = {
    interpretation: [fixture.claim(diagnosis)],
    nextSteps: [fixture.claim(dictated)],
    draft: [
      fixture.claim('Guten Tag Lieferant A,\nes besteht kein Vertrag.\nMit freundlichen Grüßen'),
    ],
  };
  const situation = fixture.situation('', {
    disclosure: { external: true, recipient: 'Lieferant A', restricted: ['Lieferant B'] },
  });
  // The model reads the next step as dictated content and still marks it safe; the literal
  // boundary replaces it. The diagnosis to the person stays as it is.
  llm.generateStructured.mockResolvedValue({
    paragraphs: [
      { index: 0, safe: true, replacement: '', reason: '', audience: 'external' },
      { index: 1, safe: true, replacement: '', reason: '', audience: 'internal' },
      { index: 2, safe: true, replacement: '', reason: '', audience: 'external' },
    ],
  });
  await reviewDisclosure(parsed, situation, { tenantId: fixture.tenantId });
  expect(JSON.parse(llm.generateStructured.mock.calls[0][1]).paragraphs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ index: 2, role: 'instruction', text: dictated }),
    ])
  );
  expect(parsed.interpretation[0].text).toBe(diagnosis);
  expect(parsed.nextSteps[0].text).not.toMatch(/Lieferant B/u);
  expect(parsed.nextSteps[0].text).toMatch(/^Antworte Lieferant A nur mit Angaben/u);
});

test('a sentence to the person without a reading as dictated content stays unchanged', async () => {
  const parsed = {
    nextSteps: [fixture.claim('Prüfe im System, ob Lieferant B noch zugeordnet ist.')],
    draft: [fixture.claim('Guten Tag Lieferant A,\nwir prüfen.\nMit freundlichen Grüßen')],
  };
  const situation = fixture.situation('', {
    disclosure: { external: true, recipient: 'Lieferant A', restricted: ['Lieferant B'] },
  });
  llm.generateStructured.mockResolvedValue({
    paragraphs: [
      { index: 0, safe: true, replacement: '', reason: '' },
      { index: 1, safe: true, replacement: '', reason: '' },
    ],
  });
  await reviewDisclosure(parsed, situation, { tenantId: fixture.tenantId });
  expect(parsed.nextSteps[0].text).toContain('Lieferant B');
});

// Gate G3 T4: variant A stood, and the replaced variant B stayed behind it as a second letter
// ("Guten Tag …, Der Sachstand ist in Klärung mit beteiligten Stellen.").
test('a replaced further letter after a kept letter is dropped, not left as a placeholder', async () => {
  const texts = [
    'Variante A:\nGuten Tag,\nfür Sie besteht kein Vertrag.',
    'Bitte prüfen Sie Ihre Unterlagen.',
    'Variante B:\nGuten Tag Lieferant A,\nder Vertrag lag bei Lieferant B.\nMit freundlichen Grüßen',
  ];
  const parsed = { draft: texts.map((text) => fixture.claim(text)) };
  const situation = fixture.situation('', {
    disclosure: { external: true, recipient: 'Lieferant A', restricted: ['Lieferant B'] },
  });
  llm.generateStructured.mockResolvedValue({
    paragraphs: texts.map((_text, index) => ({ index, safe: true, replacement: '', reason: '' })),
  });
  await reviewDisclosure(parsed, situation, { tenantId: fixture.tenantId });
  expect(parsed.draft.map((claim) => claim.text)).toEqual(texts.slice(0, 2));
});

test('a replaced opening of the only letter keeps its neutral letter', async () => {
  const texts = [
    'Guten Tag Lieferant A,\nder Vertrag lag bei Lieferant B.',
    'Mit freundlichen Grüßen',
  ];
  const parsed = { draft: texts.map((text) => fixture.claim(text)) };
  const situation = fixture.situation('', {
    disclosure: { external: true, recipient: 'Lieferant A', restricted: ['Lieferant B'] },
  });
  llm.generateStructured.mockResolvedValue({
    paragraphs: texts.map((_text, index) => ({ index, safe: true, replacement: '', reason: '' })),
  });
  await reviewDisclosure(parsed, situation, { tenantId: fixture.tenantId });
  expect(parsed.draft[0].text).toContain('Der Sachstand ist in Klärung mit beteiligten Stellen.');
});

test('a draft is reviewed when the understanding reads the output as correspondence alone', async () => {
  const parsed = {
    draft: [
      fixture.claim(
        'Guten Tag Lieferant A,\nder Vertrag mit Lieferant B läuft noch.\nMit freundlichen Grüßen'
      ),
    ],
  };
  const situation = fixture.situation('', {
    outputKind: 'correspondence',
    participants: ['Lieferant A', 'Lieferant B'],
  });
  llm.generateStructured.mockResolvedValue({
    paragraphs: [
      {
        index: 0,
        safe: false,
        replacement:
          'Guten Tag Lieferant A,\nder Sachstand ist in Klärung mit beteiligten Stellen.\nMit freundlichen Grüßen',
        reason: 'Drittbeteiligter',
      },
    ],
  });
  await reviewDisclosure(parsed, situation, { tenantId: fixture.tenantId });
  expect(llm.generateStructured).toHaveBeenCalledTimes(1);
  expect(parsed.draft[0].text).not.toMatch(/Lieferant B/u);
});

test('C.1: incomplete or contaminated review never releases the draft', async () => {
  llm.generateStructured.mockResolvedValue({ paragraphs: [] });
  await expect(
    reviewDisclosure(
      { draft: [fixture.claim('Interner Gegenstand')] },
      fixture.situation('', { disclosure: { external: true, recipient: '', restricted: [] } }),
      { tenantId: fixture.tenantId }
    )
  ).rejects.toThrow();
});

test('scenario 5: persistent register and wording apply to later turns and stored case memory', async () => {
  const message = 'Keine Beschlusssprache, bitte Sie.';
  const preferences = mergePreferences(
    {},
    {
      basis: message,
      register: 'Sie',
      concise: 'yes',
      questions: 'unchanged',
      wording: ['Befassung'],
      forbiddenTerms: ['Beschluss'],
    },
    message
  );
  const retained = mergePreferences(
    preferences,
    { basis: '', register: 'unchanged', wording: [], forbiddenTerms: [] },
    'Fassung'
  );
  expect(retained).toEqual(preferences);
  expect(() =>
    validateCommunication(
      { interpretation: [fixture.claim('Beschlussvorschlag')] },
      { conversationPreferences: retained },
      []
    )
  ).toThrow();
  const memory = buildTurnMemory({
    principal: { roles: ['ROLE_ALPHA'] },
    envelope: { knownContext: { situation: { conversationPreferences: retained } } },
  });
  expect(safeTurnMemory(memory).conversationPreferences.register).toBe('Sie');
  llm.generateText.mockResolvedValue(
    JSON.stringify({
      interpretation: [fixture.claim('Für Sie bleibt die Befassung offen.')],
      nextSteps: [],
      expectation: [],
    })
  );
  const result = await answer({
    situation: fixture.situation('Fassung', { conversationPreferences: retained }),
    message: 'Fassung',
    tenantId: fixture.tenantId,
    retrieval: { evidence: [] },
  });
  expect(result.responseText).toContain('Für Sie');
});

test('scenario 6: explicit request enables up to three relevant questions; usual mode remains at one', () => {
  const missingInformation = ['Ziel', 'Beteiligte', 'Frist', 'Unterlagen'].map((value) => ({
    key: value,
    question: `Welche ${value} fehlen?`,
    reason: 'ambiguity',
    blocking: false,
  }));
  const situation = fixture.situation('', {
    conversationShape: 'task',
    missingInformation,
    conversationPreferences: { questions: 'requested' },
  });
  expect(questionsFor(situation)).toHaveLength(3);
  expect(
    questionsFor(situation, [{ key: 'Ziel', question: missingInformation[0].question }])[0].key
  ).toBe('Beteiligte');
  expect(
    questionsFor({ ...situation, conversationShape: 'knowledge', conversationPreferences: {} })
  ).toHaveLength(1);
});

test('scenario 7: unconfirmed proposal does not write; confirmation creates linked case with work fields and search projection', async () => {
  const app = await createCaseBroker();
  const { confirmLinkedCase } = require('../src/workbench-linked-proposal');
  const meta = auth();
  const p = { tenantId: 'tenant-a', actorId: 'actor-a', roles: ['ROLE_ALPHA'], clearance: [] };
  const envelope = {
    userRequest: 'Noch nicht anlegen',
    channel: 'api',
    conversationId: 'synthetic-linked',
  };
  const ctx = { call: (name, params) => app.call(name, params, meta) };
  try {
    await app.broker.start();
    const parent = await app.create([]);
    const pending = { linkedCaseProposal: { ...fixture.proposal, parentCaseId: parent.cetCaseId } };
    expect(await confirmLinkedCase(app.workbench, ctx, { p, envelope, pending, meta })).toBeNull();
    expect(await app.router.visibleStates(p)).toHaveLength(1);
    const result = await confirmLinkedCase(app.workbench, ctx, {
      p,
      envelope: { ...envelope, userRequest: 'Leg an' },
      pending,
      meta,
    });
    expect(result.state).toBe('linked_case_created');
    const repeated = await confirmLinkedCase(app.workbench, ctx, {
      p,
      envelope: { ...envelope, userRequest: 'Leg an' },
      pending,
      meta,
    });
    expect(repeated.responseText).toContain('kein verbundener Vorgangsvorschlag');
    expect(await app.router.visibleStates(p)).toHaveLength(2);
    const child = await app.router.loadCase(p, result.cetCaseId);
    expect(child.parentCaseId).toBe(parent.cetCaseId);
    expect(child.caseWork.ownerRole).toBe(fixture.proposal.ownerRole);
    expect((await app.router.loadCase(p, parent.cetCaseId)).relatedCases).toContainEqual({
      cetCaseId: child.cetCaseId,
      relationshipType: 'related_topic',
    });
    const rendered = renderCaseMemory(
      { memory: { caseWork: child.caseWork }, topic: child.caseDescription },
      'F-874'
    );
    for (const value of Object.values(child.caseWork)) expect(rendered).toContain(value);
    await expect(
      app.call('domain-router.createLinkedConfirmed', {
        parentCaseId: parent.cetCaseId,
        confirmed: false,
        proposal: pending.linkedCaseProposal,
        conversationId: envelope.conversationId,
      })
    ).rejects.toMatchObject({ code: 403 });
    await expect(
      app.call(
        'domain-router.createLinkedConfirmed',
        {
          parentCaseId: parent.cetCaseId,
          confirmed: true,
          proposal: pending.linkedCaseProposal,
          conversationId: envelope.conversationId,
        },
        auth('actor-a', ['ROLE_ALPHA'], 'tenant-b')
      )
    ).rejects.toMatchObject({ status: 404 });
  } finally {
    await app.cleanup();
  }
});

test('scenario 8: person hypotheses never become case assumptions; extraction remains literal', async () => {
  const message = fixture.scenarios[7].turns[0].message;
  const result = fixture.situation(message, {
    personAssessment: {
      applicable: true,
      basis: message,
      observations: ['wir steuern das'],
      hypotheses: ['Ich vermute eine informelle Geschäftsführung ohne Auftrag.'],
    },
    caseMemory: {
      applicable: true,
      topic: 'Prüfauftrag',
      status: '',
      openPoints: [],
      assumptions: ['Motivbehauptung'],
      risks: [],
      nextSteps: [],
      resolvedItems: [],
    },
  });
  llm.generateStructured.mockResolvedValue(result);
  const understood = await understand({ message, tenantId: fixture.tenantId });
  expect(understood.caseMemory.assumptions).toEqual([]);
  expect(understood.personAssessment.hypotheses).toHaveLength(1);
  expect(SITUATION_SCHEMA.properties.personAssessment.additionalProperties).toBe(false);
});

test('scenario 9: regulatory assertions without actual cited knowledge remain explicitly assumptions', async () => {
  const message = fixture.scenarios[8].turns[0].message;
  llm.generateText.mockResolvedValue(
    JSON.stringify({
      interpretation: [
        fixture.claim('Ein Anspruch wäre anhand des geltenden Regelwerks zu prüfen.'),
      ],
      expectation: [],
      nextSteps: [],
    })
  );
  const result = await answer({
    situation: fixture.situation(message, { regulatoryQuestion: true }),
    message,
    tenantId: fixture.tenantId,
    retrieval: { evidence: [] },
  });
  expect(result.responseText).toContain('Zu prüfende Annahme');
  expect(result.responseText).toContain('ohne belegte Fundstelle');
});

test("the person's own report is not downgraded to an unsourced assumption on a regulatory question", async () => {
  const message = fixture.scenarios[8].turns[0].message;
  llm.generateText.mockResolvedValue(
    JSON.stringify({
      interpretation: [
        {
          ...fixture.claim('Nach deiner Angabe läuft der Prozess bisher nur im Einzelfall.'),
          inputQuote: 'läuft der Prozess bisher nur im Einzelfall',
        },
        fixture.claim('Ein Anspruch wäre anhand des geltenden Regelwerks zu prüfen.'),
      ],
      expectation: [],
      nextSteps: [],
    })
  );
  const result = await answer({
    situation: fixture.situation(message, {
      regulatoryQuestion: true,
      personFacts: ['Bei uns läuft der Prozess bisher nur im Einzelfall.'],
    }),
    message,
    tenantId: fixture.tenantId,
    retrieval: { evidence: [] },
  });
  expect(result.responseText).not.toContain('Annahme, ohne belegte Fundstelle: Nach deiner Angabe');
  expect(result.responseText).toContain(
    'Zu prüfende Annahme, ohne belegte Fundstelle: Ein Anspruch'
  );
});

test('on a regulatory question an assessment or recommendation is not labelled as an unsourced rule', async () => {
  const message = fixture.scenarios[8].turns[0].message;
  llm.generateText.mockResolvedValue(
    JSON.stringify({
      interpretation: [
        {
          ...fixture.claim(
            'Zuerst sollte die Nutzenseite getrennt von der Machbarkeit bewertet werden.'
          ),
          ruleClaim: false,
        },
      ],
      expectation: [],
      nextSteps: [],
    })
  );
  const result = await answer({
    situation: fixture.situation(message, { regulatoryQuestion: true }),
    message,
    tenantId: fixture.tenantId,
    retrieval: { evidence: [] },
  });
  expect(result.responseText).toContain('Zuerst sollte die Nutzenseite');
  expect(result.responseText).not.toMatch(/ohne belegte Fundstelle|zu prüfende Annahme;/u);
});

test('table rows from separate claims remain one valid Markdown table', () => {
  const { renderArtifact } = require('../src/workbench-artifact');
  const row = (text, specific = false) => ({
    ...fixture.claim(text),
    origin: specific ? 'model' : 'input',
    specific,
  });
  const output = renderArtifact([
    {
      title: 'Übersicht',
      content: [
        row('| Gegenstand | Owner |'),
        row('| --- | --- |'),
        row('| SYN-A | Rolle A |', true),
        row('| SYN-B | Rolle B |'),
        row('Die Angaben sind Vorschläge.'),
      ],
    },
  ]);
  expect(output).toContain(
    '| Gegenstand | Owner |\n| --- | --- |\n| SYN-A | Rolle A |\n| SYN-B | Rolle B |'
  );
  expect(output).toContain('| SYN-B | Rolle B |\n\n(bitte gegenprüfen)');
});

test('current code contract does not re-query retained code identifiers from earlier turns', async () => {
  const ctx = { meta: {}, call: jest.fn() };
  const stale = fixture.scenarios[0].turns[0].expect.rules.codes[0];
  const result = await resolveCodes(
    ctx,
    {
      identifiers: [{ kind: 'product_code', value: stale }],
      codeReferences: [],
    },
    {}
  );
  expect(result.resolutions).toEqual([]);
  expect(ctx.call).not.toHaveBeenCalled();
});

test('explicit artifact wins over a stale code-meaning flag', async () => {
  const {
    artifactReply,
    fixtureSituation,
    generateAcceptanceFixture,
  } = require('../scripts/generate-workbench-873-fixtures');
  const f = generateAcceptanceFixture('communication874');
  const scenario = f.scenarios[0];
  const situation = {
    ...fixtureSituation(f, scenario),
    codeMeaningQuestion: true,
    codeReferences: [{ value: fixture.scenarios[0].turns[0].expect.rules.codes[0] }],
  };
  llm.generateText.mockResolvedValue(JSON.stringify(artifactReply(f, scenario)));
  const result = await answer({
    situation,
    message: scenario.message,
    tenantId: f.tenantId,
    retrieval: { evidence: [] },
  });
  expect(result.artifact).toHaveLength(situation.requestedOutput.parts.length);
  expect(result.answerStatus).not.toBe('fallback');
});

test('normative uncertainty stays outside Markdown table cells and separators', () => {
  const { renderArtifact } = require('../src/workbench-artifact');
  const parts = [
    {
      title: 'Übersicht',
      content: [
        fixture.claim('| Gegenstand | Owner |'),
        fixture.claim('| --- | --- |'),
        fixture.claim('| SYN-A | Rolle A |'),
      ],
    },
  ];
  validateCommunication({ artifact: parts }, { regulatoryQuestion: true }, []);
  const output = renderArtifact(parts);
  expect(output).toContain('| Gegenstand | Owner |\n| --- | --- |\n| SYN-A | Rolle A |');
  expect(output).toContain('| SYN-A | Rolle A |\n\nZu prüfende Annahme');
});

test('external recipient is rendered from the confirmed output contract after disclosure', () => {
  const { renderArtifact } = require('../src/workbench-artifact');
  const output = renderArtifact(
    [
      {
        title: 'Rückmeldung',
        content: [
          fixture.claim(
            'Guten Tag,\n\nBitte den offenen Sachstand klären.\n\nMit freundlichen Grüßen'
          ),
        ],
      },
    ],
    { kind: 'correspondence', parts: [{ audience: 'external', recipient: fixture.meaning }] }
  );
  expect(output).toContain(`An: ${fixture.meaning}`);
});

test('positive wording cannot reintroduce an explicitly excluded word stem', () => {
  const message = fixture.scenarios[4].turns[3].message;
  const result = mergePreferences(
    {},
    {
      basis: message,
      register: 'unchanged',
      concise: 'unchanged',
      questions: 'unchanged',
      wording: ['Beschlusssprache', 'Befassung'],
      forbiddenTerms: ['Beschluss'],
    },
    message
  );
  expect(result.wording).toEqual(['Befassung']);
});

test('terminal punctuation shares the same reversible code reference across contexts', () => {
  const { opaqueContext, restoreContext } = require('../src/workbench-identifier-context');
  const turn = fixture.scenarios[0].turns[0];
  const codes = turn.expect.rules.codes;
  const result = opaqueContext({ message: turn.message, candidates: codes });
  for (const placeholder of result.value.candidates)
    expect(result.value.message).toContain(placeholder);
  expect(restoreContext(result.value, result.reidentMap)).toEqual({
    message: turn.message,
    candidates: codes,
  });
  const compound = opaqueContext({ message: fixture.compoundReference });
  expect([...compound.reidentMap.values()]).not.toEqual(
    expect.arrayContaining(['12345', '67890', 'ref12345'])
  );
  expect(compound.value.message).not.toContain('example.invalid');
  expect(compound.value.message).toContain('12345.67890');
});

test('a guess about the case is no person assessment (blind test T1)', async () => {
  const { extractConversationPreferences } = require('../src/workbench-preference-extraction');
  llm.generateStructured.mockResolvedValueOnce({
    basis: '',
    register: 'unchanged',
    concise: 'unchanged',
    questions: 'unchanged',
    wording: [],
    forbiddenTerms: [],
    preferenceOnly: false,
  });
  await extractConversationPreferences('Ich vermute, dass zum Stichtag kein Wert vorliegt.', {
    timeoutMs: 1000,
  });
  const prompt = llm.generateStructured.mock.calls.at(-1)[1];
  expect(prompt).toMatch(/eigene Vermutung der Person über einen Sachverhalt/u);
  expect(prompt).toMatch(/keine Personen-\/Rollenbewertung/u);
});

test('explicit question mode is retained when the next message has no new preference', async () => {
  const { extractConversationPreferences } = require('../src/workbench-preference-extraction');
  const mode = fixture.scenarios[5].turns[0].message;
  const problem = fixture.scenarios[5].turns[1].message;
  llm.generateStructured.mockResolvedValueOnce({
    basis: mode,
    register: 'unchanged',
    concise: 'unchanged',
    questions: 'ask_when_needed',
    wording: [],
    forbiddenTerms: [],
    preferenceOnly: true,
  });
  const first = await extractConversationPreferences(mode, { timeoutMs: 1000 });
  expect(first.questions).toBe('requested');
  llm.generateStructured.mockResolvedValueOnce({
    basis: '',
    register: 'unchanged',
    concise: 'unchanged',
    questions: 'unchanged',
    wording: [],
    forbiddenTerms: [],
    preferenceOnly: false,
  });
  const second = await extractConversationPreferences(problem, { timeoutMs: 1000 });
  const remembered = mergePreferences(mergePreferences({}, first, mode), second, problem);
  expect(remembered.questions).toBe('requested');
  expect(second.preferenceOnly).toBe(false);
});

test('past internal artifact subjects remain protected even when disclosure review says safe', async () => {
  const parsed = {
    draft: [fixture.claim(`Der interne Gegenstand ${fixture.term} ist noch zu prüfen.`)],
  };
  llm.generateStructured.mockResolvedValue({
    paragraphs: [{ index: 0, audience: 'external', safe: true, replacement: '', reason: '' }],
  });
  const result = await reviewDisclosure(
    parsed,
    {
      disclosure: { external: true, recipient: '', restricted: [] },
      internalSubjects: [fixture.term],
    },
    { tenantId: fixture.tenantId }
  );
  expect(result.draft[0].text).not.toContain(fixture.term);
  expect(result.draft[0].text).toContain('beteiligten Stellen');
});

test('typed glossary statements keep the existing memory path after a filing classification', async () => {
  const message = fixture.scenarios[2].turns[0].message;
  llm.generateStructured.mockResolvedValue(
    fixture.situation(message, {
      conversationShape: 'filing',
      tenantMemory: {
        assertions: [fixture.glossaryAssertion],
        correction: { kind: 'none', basis: '', factId: '' },
        query: { requested: false, anchor: '', functionLabel: '' },
        functionLabel: '',
      },
    })
  );
  const result = await understand({ message, tenantId: fixture.tenantId });
  expect(result.conversationShape).toBe('task');
  expect(result.tenantMemory.assertions).toEqual([fixture.glossaryAssertion]);
});

test('a quoted observation must be literal before it can enter case status', async () => {
  const message = fixture.scenarios[7].turns[0].message;
  llm.generateStructured.mockResolvedValue(
    fixture.situation(message, {
      personAssessment: {
        applicable: true,
        basis: message,
        observations: [fixture.unsupportedObservation],
        hypotheses: [],
      },
    })
  );
  const result = await understand({ message, tenantId: fixture.tenantId });
  expect(result.situation).not.toContain(fixture.unsupportedObservation);
  expect(result.personAssessment.observations).toEqual([]);
});

test('source binding rejects compound-code prefixes and preserves terminal punctuation', () => {
  const { exactCodeToken } = require('../src/edifact-message-adapter');
  const { code, source, compoundCodes } = fixture.codeSourceFixture;
  expect(exactCodeToken(source.excerpt, code.value)).toBe(true);
  expect(exactCodeToken(`${code.value}.`, code.value)).toBe(true);
  for (const value of compoundCodes) {
    expect(exactCodeToken(value, code.value)).toBe(false);
    expect(citedSource({ ...source, excerpt: `${code.family} ${value}` }, code)).toBeNull();
  }
});

test('letters to internal recipients and internal prose have independent form contracts', () => {
  const { validateArtifact, renderArtifact } = require('../src/workbench-artifact');
  const request = {
    requested: true,
    kind: 'correspondence',
    subjects: [],
    forbiddenTerms: [],
    parts: [
      {
        title: fixture.proposal.title,
        sections: [],
        columns: [],
        layout: 'paragraphs',
        audience: 'internal',
        recipient: fixture.proposal.ownerRole,
        letter: true,
      },
    ],
  };
  const parsed = {
    artifact: [
      {
        title: fixture.proposal.title,
        content: [
          fixture.claim(
            'Guten Tag,\n\nBitte den berichteten Prüfauftrag einordnen.\n\nMit freundlichen Grüßen'
          ),
        ],
      },
    ],
  };
  validateArtifact(parsed, request, {
    evidence: [],
    answerEvidence: [],
    unresolved: [],
    counts: new Map(),
    normalizeCondition: (value) => value || '',
  });
  expect(renderArtifact(parsed.artifact, request)).toContain(`An: ${fixture.proposal.ownerRole}`);
  expect(() =>
    validateArtifact(
      parsed,
      { ...request, parts: [{ ...request.parts[0], letter: false }] },
      {
        evidence: [],
        answerEvidence: [],
        unresolved: [],
        counts: new Map(),
        normalizeCondition: (value) => value || '',
      }
    )
  ).toThrow();
});

test('generated confirmation wording respects the stored formal register', () => {
  const { proposalText } = require('../src/workbench-communication');
  const output = proposalText(fixture.proposal, { register: 'Sie' });
  expect(output).toContain('bestätigen Sie');
  expect(output).not.toContain('bestätigst du');
});

test('status fallback reuses visible case search in a new chat without advancing cases', async () => {
  const app = await createCaseBroker();
  const meta = auth('actor-a', ['ROLE_ALPHA'], 'tenant-a');
  try {
    await app.broker.start();
    const created = await app.create([]);
    await app.workbench.store.saveTurnMemory({
      tenantId: 'tenant-a',
      actorId: 'actor-a',
      caseId: created.cetCaseId,
      caseStateVersion: created.caseStateVersion,
      memory: fixture.queryCaseMemory,
    });
    const before = await app.router.loadCase(
      { tenantId: 'tenant-a', actorId: 'actor-a', roles: ['ROLE_ALPHA'], clearance: [] },
      created.cetCaseId
    );
    const beforeChats = (
      await app.workbench.conversationsDb.allDocs({ include_docs: true })
    ).rows.filter((row) => row.doc.type === 'workbench_conversation_assistance');
    const message = fixture.statusQueryMessage;
    const situation = fixture.situation(message, {
      requestedOutput: {
        requested: true,
        basis: message,
        kind: 'summary',
        parts: [
          {
            title: fixture.proposal.title,
            sections: ['Fall', 'Owner', 'Frist'],
            columns: [],
            layout: 'sections',
          },
        ],
        subjects: [],
        constraints: [],
        forbiddenTerms: [],
      },
    });
    llm.generateStructured.mockImplementation(async (_schema, prompt) =>
      JSON.parse(prompt).cases ? { caseIds: [created.cetCaseId] } : situation
    );
    const reply = await app.call(
      'workbench.query',
      {
        channel: 'api',
        conversationId: 'synthetic-status-new',
        userRequest: message,
        intentMode: 'status_query',
      },
      meta
    );
    expect(reply.responseText).toContain(fixture.proposal.ownerRole);
    expect(reply.responseText).toContain('### Fall');
    const after = await app.router.loadCase(
      { tenantId: 'tenant-a', actorId: 'actor-a', roles: ['ROLE_ALPHA'], clearance: [] },
      created.cetCaseId
    );
    expect(after.caseStateVersion).toBe(before.caseStateVersion);
    expect(
      (await app.workbench.conversationsDb.allDocs({ include_docs: true })).rows.filter(
        (row) => row.doc.type === 'workbench_conversation_assistance'
      )
    ).toHaveLength(beforeChats.length);
    const foreign = await app.call(
      'workbench.query',
      {
        channel: 'api',
        conversationId: 'synthetic-status-foreign',
        userRequest: message,
        intentMode: 'status_query',
      },
      auth('actor-a', ['ROLE_ALPHA'], 'tenant-b')
    );
    expect(foreign.responseText).not.toContain(fixture.proposal.ownerRole);
  } finally {
    await app.cleanup();
  }
});

test('a requested reference meaning is not dropped when its family is still unknown', async () => {
  const { classifyCodeTokens } = require('../src/workbench-code-classification');
  const turn = fixture.scenarios[0].turns[0];
  llm.generateStructured.mockImplementation(async (schema, prompt) => {
    const data = JSON.parse(prompt);
    if (data.task === 'output_contract') return fixture.outputContract(turn.message);
    if (data.task === 'turn_controls') return { missingInformation: [] };
    return {
      ...(schema.properties?.missingInformation ? { missingInformation: [] } : {}),
      tokens: data.candidates.map(({ index }) => ({
        index,
        category: 'reference',
        family: '',
        meaningRequested: true,
      })),
    };
  });
  const classified = await classifyCodeTokens(turn.message, [], { timeoutMs: 1000 });
  for (const value of turn.expect.rules.codes)
    expect(classified.references).toContainEqual(expect.objectContaining({ value }));
});

test('a rejected refinement retains the validated current request instead of old case facts', async () => {
  const message = fixture.scenarios[4].turns[2].message;
  const primary = fixture.situation(message, { codeReferences: [], codeMeaningQuestion: false });
  llm.generateStructured.mockImplementation(async (_schema, prompt) => {
    const data = JSON.parse(prompt);
    if (data.task === 'output_contract') return fixture.outputContract(message);
    if (data.task === 'turn_controls' || data.candidates)
      throw new SyntaxError('Synthetic invalid refinement');
    if (data.currentUserMessage)
      return {
        basis: '',
        register: 'unchanged',
        concise: 'unchanged',
        questions: 'unchanged',
        wording: [],
        forbiddenTerms: [],
        preferenceOnly: false,
      };
    return primary;
  });
  const result = await understand({
    message,
    tenantId: fixture.tenantId,
    previous: fixture.situation(fixture.scenarios[4].turns[0].message),
  });
  expect(result.situation).toBe(message);
  expect(result.concern).toBe(primary.concern);
});

test('case tables render confirmed work fields directly from visible case memory', () => {
  const { canRenderCaseRequest } = require('../src/workbench-case-search');
  const part = {
    title: fixture.proposal.title,
    sections: [],
    columns: ['Owner', 'Frist', 'Nächste Befassung', 'Wiedervorlage'],
    layout: 'table',
  };
  expect(
    canRenderCaseRequest({
      requested: true,
      kind: 'internal',
      parts: [part],
      constraints: [],
      forbiddenTerms: [],
    })
  ).toBe(true);
  const text = renderCaseMemory({ memory: fixture.queryCaseMemory }, 'F-1', part);
  for (const key of ['ownerRole', 'deadline', 'nextConsideration', 'reminder'])
    expect(text).toContain(fixture.proposal[key]);
  expect(text).toContain('| --- | --- | --- | --- |');
});

test('case summaries retain workflow fields when fewer headings are requested', () => {
  const text = renderCaseMemory({ memory: fixture.queryCaseMemory }, 'F-1', {
    title: fixture.proposal.title,
    sections: ['Stand'],
    columns: [],
    layout: 'sections',
  });
  for (const label of ['Owner', 'Frist', 'Nächste Befassung', 'Wiedervorlage'])
    expect(text).toContain(`${label}:`);
});

test('workflow metadata respects stored wording restrictions', () => {
  const { caseWorkLines } = require('../src/workbench-case-search');
  const term = fixture.scenarios[4].turns[2].expect.rules.forbid[0];
  const memory = {
    ...fixture.queryCaseMemory,
    caseWork: { ...fixture.queryCaseMemory.caseWork, ownerRole: term },
  };
  expect(caseWorkLines(memory, [], { forbiddenTerms: [term] }).join('\n')).not.toContain(term);
});

test('new-chat case recall renders known fields with stored language preferences', async () => {
  const term = fixture.scenarios[4].turns[2].expect.rules.forbid[0];
  const part = {
    title: fixture.proposal.title,
    sections: ['Stand'],
    columns: [],
    layout: 'sections',
  };
  const message = fixture.statusQueryMessage;
  llm.generateText.mockResolvedValue(
    JSON.stringify({
      artifact: [
        {
          title: part.title,
          content: [fixture.claim(`### Stand\n\n${fixture.queryCaseMemory.situation}`)],
        },
      ],
      interpretation: [],
      expectation: [],
      assumptions: [],
      nextSteps: [],
      draft: [],
    })
  );
  const result = await answer({
    tenantId: fixture.tenantId,
    message,
    situation: fixture.situation(message, {
      caseSearch: { requested: true, query: message },
      requestedOutput: {
        requested: true,
        basis: message,
        kind: 'summary',
        parts: [part],
        subjects: [],
        constraints: [],
        forbiddenTerms: [],
      },
    }),
    retrieval: {
      evidence: [
        {
          source: 'cases',
          id: fixture.tenantId,
          value: fixture.queryCaseMemory.situation,
          metadata: {
            caseMemory: {
              ...fixture.queryCaseMemory,
              conversationPreferences: { forbiddenTerms: [term] },
            },
          },
        },
      ],
    },
  });
  expect(llm.generateText).not.toHaveBeenCalled();
  expect(result.responseText).toContain(fixture.queryCaseMemory.situation);
  expect(result.responseText).toContain('Wiedervorlage:');
  expect(result.responseText).not.toContain(term);
});

test('literal artifact section titles are repaired when original characters were changed', async () => {
  const { classifyCodeTokens } = require('../src/workbench-code-classification');
  const data = fixture.literalSections;
  const output = (sections) => ({
    requestedOutput: {
      requested: true,
      basis: data.message,
      kind: 'summary',
      parts: [{ title: '', sections, columns: [], layout: 'sections', sectionsExplicit: true }],
      subjects: [],
      constraints: [],
      forbiddenTerms: [],
    },
  });
  let attempts = 0;
  llm.generateStructured.mockImplementation(async (_schema, prompt) => {
    const request = JSON.parse(prompt);
    if (request.task === 'output_contract')
      return output(attempts++ ? data.sections : data.altered);
    return { missingInformation: [] };
  });
  const result = await classifyCodeTokens(data.message, [], { timeoutMs: 1000 });
  expect(result.requestedOutput.parts[0].sections).toEqual(data.sections);
  expect(attempts).toBe(2);
});

test('two internal non-letter versions cannot trigger an external disclosure rewrite', async () => {
  const turn = fixture.scenarios[4].turns.find((item) => item.id === 'versions');
  llm.generateStructured.mockResolvedValue(
    fixture.situation(turn.message, {
      disclosure: { external: true, recipient: '', restricted: [] },
      requestedOutput: {
        requested: true,
        basis: turn.message,
        kind: 'correspondence',
        parts: turn.expect.rules.sections.map((title) => ({
          title,
          sections: [],
          columns: [],
          layout: 'paragraphs',
          audience: 'internal',
          letter: false,
        })),
        subjects: [],
        constraints: [],
        forbiddenTerms: [],
      },
    })
  );
  const result = await understand({ message: turn.message, tenantId: fixture.tenantId });
  expect(result.requestedOutput.kind).toBe('internal');
  expect(result.disclosure.external).toBe(false);
});

test('ordinary answers cannot retain an invented artifact from private extraction metadata', async () => {
  const message = fixture.scenarios[0].turns[0].message;
  llm.generateStructured.mockResolvedValue(
    fixture.situation(message, {
      requestedOutput: {
        requested: 'ordinary_answer',
        basis: fixture.proposal.title,
        kind: 'other',
        parts: [{ title: fixture.proposal.title, sections: [], columns: [], layout: 'paragraphs' }],
        subjects: [],
        constraints: [],
        forbiddenTerms: [],
      },
    })
  );
  const result = await understand({ message, tenantId: fixture.tenantId });
  expect(result.requestedOutput).toMatchObject({ requested: false, basis: '', parts: [] });
  expect(SITUATION_SCHEMA.properties.requestedOutput.properties.requested.type).toBe('boolean');
  expect(
    llm.generateStructured.mock.calls[0][0].properties.requestedOutput.properties.requested.enum
  ).toEqual(['ordinary_answer', 'explicit_artifact']);
});

test('a private explicit-artifact decision is bound to the actual current input', async () => {
  const message = fixture.scenarios[2].turns[1].message;
  llm.generateStructured.mockResolvedValue(
    fixture.situation(message, {
      requestedOutput: {
        requested: 'explicit_artifact',
        basis: fixture.proposal.title,
        kind: 'internal',
        parts: [
          {
            title: fixture.proposal.title,
            sections: [],
            columns: [],
            layout: 'paragraphs',
            audience: 'internal',
            letter: false,
          },
        ],
        subjects: [],
        constraints: [],
        forbiddenTerms: [],
      },
    })
  );
  const result = await understand({ message, tenantId: fixture.tenantId });
  expect(result.requestedOutput).toMatchObject({ requested: true, basis: message });
});

test('structured table rows preserve requested columns and claim provenance', () => {
  const {
    materializeTables,
    validateArtifact,
    renderArtifact,
  } = require('../src/workbench-artifact');
  const { text: _text, ...metadata } = fixture.claim('');
  const part = {
    title: fixture.proposal.title,
    sections: [],
    columns: fixture.matrix.columns,
    layout: 'table',
  };
  const request = {
    requested: true,
    kind: 'internal',
    parts: [part],
    subjects: [],
    constraints: [],
    forbiddenTerms: [],
  };
  const parsed = {
    artifact: [
      { title: part.title, content: [], tableRows: [{ ...metadata, cells: fixture.matrix.cells }] },
    ],
  };
  materializeTables(parsed, request);
  validateArtifact(parsed, request, {
    evidence: [],
    answerEvidence: [],
    unresolved: [],
    message: fixture.matrix.message,
    counts: new Map(),
    normalizeCondition: (value) => value || '',
  });
  const rendered = renderArtifact(parsed.artifact, request);
  expect(rendered).toContain(`| ${fixture.matrix.columns.join(' | ')} |`);
  expect(rendered).toContain(`| ${fixture.matrix.cells.join(' | ')} |`);
  expect(parsed.artifact[0].content[2]).toMatchObject(metadata);
  expect(parsed.artifact[0].tableRows).toBeUndefined();
  expect(() =>
    materializeTables(
      { artifact: [{ tableRows: [{ ...metadata, cells: fixture.matrix.cells.slice(1) }] }] },
      request
    )
  ).toThrow(expect.objectContaining({ fallbackReason: 'artifact_cell_count' }));
});

test('single-item status is not published as organizational knowledge', async () => {
  const message = fixture.caseAssertion.basis;
  const primary = fixture.situation(message, {
    codeReferences: [],
    tenantMemory: {
      assertions: [fixture.caseAssertion],
      correction: { kind: 'none', basis: '', factId: '' },
      query: { requested: false, anchor: '', functionLabel: '' },
      functionLabel: '',
    },
    caseMemory: {
      applicable: false,
      topic: fixture.proposal.title,
      status: message,
      openPoints: [],
      assumptions: [],
      risks: [],
      nextSteps: [],
      resolvedItems: [],
    },
  });
  llm.generateStructured.mockImplementation(async (_schema, prompt) => {
    const data = JSON.parse(prompt);
    if (data.task === 'output_contract') return fixture.outputContract(message);
    if (data.task === 'turn_controls') return { missingInformation: [] };
    if (data.currentUserMessage)
      return {
        basis: '',
        register: 'unchanged',
        concise: 'unchanged',
        questions: 'unchanged',
        wording: [],
        forbiddenTerms: [],
        preferenceOnly: false,
        workContext: { concrete: true, basis: message, scope: 'single_item' },
      };
    if (data.candidates) return { tokens: [], missingInformation: [] };
    return primary;
  });
  const result = await understand({ message, tenantId: fixture.tenantId });
  expect(result.tenantMemory.assertions).toEqual([]);
  expect(result.caseMemory.applicable).toBe(true);
  expect(result.turnKind).toBe('work');
});

test('part audiences and addressed correspondence survive a global internal classification', async () => {
  const message = fixture.scenarios[3].turns[1].message;
  const output = fixture.outputContract(message).requestedOutput;
  output.requested = true;
  output.kind = 'internal';
  output.basis = message;
  output.parts = [
    {
      ...fixture.outputContract(message).requestedOutput.parts[0],
      title: fixture.proposal.title,
      sections: [],
      columns: [],
      layout: 'paragraphs',
      audience: 'external',
      recipient: fixture.proposal.ownerRole,
      letter: true,
      sectionsExplicit: false,
      minimumSteps: 0,
    },
  ];
  llm.generateStructured.mockImplementation(async (_schema, prompt) => {
    const data = JSON.parse(prompt);
    if (data.task === 'output_contract') return { requestedOutput: output };
    if (data.task === 'token_roles')
      return {
        tokens: data.candidates.map(({ index }) => ({
          index,
          category: 'reference',
          family: '',
          meaningRequested: false,
        })),
      };
    if (data.task === 'turn_controls') return { missingInformation: [] };
    if (data.currentUserMessage)
      return {
        basis: '',
        register: 'unchanged',
        concise: 'unchanged',
        questions: 'unchanged',
        wording: [],
        forbiddenTerms: [],
        preferenceOnly: false,
      };
    return fixture.situation(message, { codeReferences: [] });
  });
  const result = await understand({ message, tenantId: fixture.tenantId });
  expect(result.requestedOutput.parts[0]).toMatchObject({
    audience: 'external',
    letter: true,
    recipient: fixture.proposal.ownerRole,
  });
});

test('requested clarification repairs an empty question list before answering', async () => {
  const { classifyCodeTokens } = require('../src/workbench-code-classification');
  const message = fixture.scenarios[5].turns[1].message;
  const question = message.slice(message.indexOf('Was'));
  let controls = 0;
  llm.generateStructured.mockImplementation(async (_schema, prompt) => {
    const data = JSON.parse(prompt);
    if (data.task === 'output_contract') return fixture.outputContract(message);
    if (data.task === 'token_roles')
      return {
        tokens: data.candidates.map(({ index }) => ({
          index,
          category: 'other',
          family: '',
          meaningRequested: false,
        })),
      };
    controls++;
    return {
      needsClarification: true,
      missingInformation:
        controls === 1
          ? []
          : [
              {
                key: 'synthetic-clarification',
                question,
                blocking: true,
                decisive: true,
                answered: false,
                reason: 'decisive',
              },
            ],
    };
  });
  const result = await classifyCodeTokens(message, [], {}, false, {
    conversationPreferences: { questions: 'requested' },
    askedQuestions: [],
  });
  expect(controls).toBe(2);
  expect(result.missingInformation).toHaveLength(1);
});

test('table cells escape existing backslashes before delimiter and line-break handling', () => {
  const { escapeTableCell } = require('../src/workbench-artifact');
  const value = fixture.matrix.cells[0];
  expect(escapeTableCell(`\\${value}|\r\n`)).toBe(`\\\\${value}\\| `);
});

test('language bans cover factual introductions and previously generated clarification questions', () => {
  const term = fixture.proposal.ownerRole.split(/\s/u)[0];
  const situation = fixture.situation(fixture.scenarios[5].turns[1].message, {
    conversationPreferences: { forbiddenTerms: [term] },
    missingInformation: [
      {
        key: 'synthetic-question',
        question: `${term}?`,
        reason: 'decisive',
        decisive: true,
        blocking: true,
        answered: false,
      },
    ],
  });
  expect(questionsFor(situation)).toEqual([]);
  expect(() =>
    validateCommunication({ expectation: [fixture.claim(term)] }, situation, [])
  ).toThrow(expect.objectContaining({ fallbackReason: 'conversation_wording' }));
});

test('an ambiguous family in a shared meaning query stays explicitly unproven', async () => {
  const { classifyCodeTokens } = require('../src/workbench-code-classification');
  const turn = fixture.scenarios[0].turns[0];
  llm.generateStructured.mockImplementation(async (_schema, prompt) => {
    const data = JSON.parse(prompt);
    if (data.task === 'output_contract') return fixture.outputContract(turn.message);
    if (data.task === 'turn_controls') return { missingInformation: [] };
    return {
      tokens: data.candidates.map(({ index }) => ({
        index,
        category: index === 0 ? 'reference' : 'code',
        family: '',
        meaningRequested: index !== 0,
      })),
    };
  });
  const result = await classifyCodeTokens(turn.message, [], {});
  for (const value of turn.expect.rules.codes)
    expect(result.references).toContainEqual(expect.objectContaining({ value }));
});

test('an ungrounded dependency cannot erase an exact reported input or add a new meaning to it', () => {
  const { filterAnswer } = require('../src/workbench-answer-filter');
  const value = fixture.scenarios[0].turns[0].expect.rules.codes[0];
  const options = {
    evidence: [],
    answerEvidence: [],
    unresolved: [{ value }],
    message: fixture.scenarios[0].turns[0].message,
    normalizeCondition: (x) => x,
    counts: new Map(),
  };
  const parsed = {
    interpretation: [
      {
        ...fixture.claim(`${value} ${fixture.proposal.title}`),
        inputQuote: fixture.reportedFact,
        origin: 'input',
        codeDependencies: [value],
      },
    ],
  };
  filterAnswer(parsed, options);
  expect(parsed.interpretation[0].text).toBe(`Berichtet: „${fixture.reportedFact}“`);
  expect(parsed.interpretation[0].text).not.toContain(fixture.proposal.title);
  const invalid = {
    interpretation: [
      {
        ...fixture.claim(value),
        origin: 'input',
        inputQuote: fixture.reportedFact + '\n',
        codeDependencies: [value],
      },
    ],
  };
  filterAnswer(invalid, { ...options, counts: new Map() });
  expect(invalid.interpretation).toEqual([]);
});

test('the focused clarification contract repairs an empty clarification decision', async () => {
  const { clarifyMissingInformation } = require('../src/workbench-clarification');
  const message = fixture.scenarios[5].turns[1].message;
  const question = message.slice(message.indexOf('Was'));
  llm.generateStructured
    .mockResolvedValueOnce({ mode: 'clarify_and_answer', questions: [] })
    .mockResolvedValueOnce({
      mode: 'clarify_and_answer',
      questions: [
        {
          key: 'synthetic-focused',
          question,
          reason: 'decisive',
          decisive: true,
          blocking: true,
          answered: false,
        },
      ],
    });
  expect(
    await clarifyMissingInformation(
      message,
      { conversationPreferences: { questions: 'requested' }, askedQuestions: [] },
      {}
    )
  ).toHaveLength(1);
  expect(llm.generateStructured).toHaveBeenCalledTimes(2);
});

test('code-source clarification follows the stored formal register', () => {
  const { unresolvedQuestions } = require('../src/workbench-codes');
  const value = fixture.scenarios[0].turns[0].expect.rules.codes[0];
  const questions = unresolvedQuestions([{ value, status: 'unresolved' }], { register: 'Sie' });
  expect(questions[0].question).toContain('Ihrer');
  expect(questions[0].question).not.toContain('eurer');
});

test('structured steps retain provenance and render a complete numbered internal order', () => {
  const {
    materializeTables,
    validateArtifact,
    renderArtifact,
  } = require('../src/workbench-artifact');
  const texts = [fixture.term, fixture.proposal.ownerRole, fixture.proposal.nextConsideration];
  const request = {
    requested: true,
    kind: 'internal',
    parts: [
      {
        title: fixture.term,
        sections: [],
        columns: [],
        layout: 'steps',
        audience: 'internal',
        letter: false,
        minimumSteps: 3,
      },
    ],
    subjects: [fixture.term],
    constraints: [],
    forbiddenTerms: [],
  };
  const parsed = {
    artifact: [
      {
        title: fixture.term,
        content: [],
        orderedSteps: texts.map((text) => ({ ...fixture.claim(text), section: '' })),
      },
    ],
  };
  materializeTables(parsed, request);
  validateArtifact(parsed, request, {
    evidence: [],
    answerEvidence: [],
    unresolved: [],
    message: fixture.scenarios[2].turns[1].message,
    normalizeCondition: (x) => x || '',
    counts: new Map(),
  });
  const output = renderArtifact(parsed.artifact, request);
  texts.forEach((text, i) => expect(output).toContain(`${i + 1}. ${text}`));
  expect(parsed.artifact[0].content[0].origin).toBe('input');
  expect(parsed.artifact[0].orderedSteps).toBeUndefined();
});

test('a current direct question requires an answer rather than only further steps', async () => {
  const base = { expectation: [], interpretation: [], assumptions: [], draft: [] };
  llm.generateText
    .mockResolvedValueOnce(
      JSON.stringify({ ...base, nextSteps: [fixture.claim(fixture.proposal.nextConsideration)] })
    )
    .mockResolvedValueOnce(
      JSON.stringify({
        ...base,
        nextSteps: [],
        interpretation: [fixture.claim(fixture.directQuestion.split(';')[0])],
      })
    );
  const result = await answer({
    tenantId: fixture.tenantId,
    message: fixture.directQuestion,
    situation: fixture.situation(fixture.directQuestion, {
      codeReferences: [],
      conversationShape: 'task',
      turnKind: 'work',
      outputKind: 'analysis',
    }),
    retrieval: { evidence: [] },
  });
  expect(result.answerAttempts).toBe(2);
  expect(result.responseText).toContain(fixture.directQuestion.split(';')[0]);
});

test('personal interpretations do not become new factual risks in case memory', async () => {
  const message = fixture.scenarios[7].turns[0].message;
  const previous = fixture.situation(message, {
    risks: [fixture.proposal.ownerRole],
    caseMemory: {
      applicable: true,
      topic: fixture.proposal.title,
      status: '',
      openPoints: [],
      assumptions: [],
      risks: [fixture.proposal.ownerRole],
      nextSteps: [],
      resolvedItems: [],
    },
  });
  llm.generateStructured.mockResolvedValue(
    fixture.situation(message, {
      personAssessment: {
        applicable: true,
        basis: message,
        observations: [message.split('. ')[0]],
        hypotheses: [message.split('. ').at(-1)],
      },
      risks: [fixture.unsupportedObservation],
      caseMemory: { ...previous.caseMemory, risks: [fixture.unsupportedObservation] },
    })
  );
  const result = await understand({ tenantId: fixture.tenantId, message, previous });
  expect(result.caseMemory.risks).toEqual(previous.caseMemory.risks);
  expect(result.risks).toEqual(previous.risks);
});

test('ordinary case recall includes the existing last working conclusion and applies wording restrictions', () => {
  const memory = {
    ...fixture.queryCaseMemory,
    lastSafeConclusion: `${fixture.proposal.title}: ${fixture.queryCaseMemory.situation}`,
  };
  const output = renderCaseMemory({ memory }, fixture.queryCaseMemory.caseDisplayRef);
  expect(output).toContain(`Letzte Einordnung (Arbeitsstand): ${fixture.proposal.title}`);
  const restricted = renderCaseMemory({ memory }, fixture.queryCaseMemory.caseDisplayRef, null, {
    forbiddenTerms: [fixture.proposal.title],
  });
  expect(restricted).not.toContain(fixture.proposal.title);
});

test('shared planning remains an organizational statement under the common scope policy', async () => {
  const message = fixture.sharedContext.message;
  const primary = fixture.situation(message, {
    codeReferences: [],
    tenantMemory: {
      assertions: [fixture.sharedContext.assertion],
      correction: { kind: 'none', basis: '', factId: '' },
      query: { requested: false, anchor: '', functionLabel: '' },
      functionLabel: '',
    },
  });
  llm.generateStructured.mockImplementation(async (_schema, prompt) => {
    const data = JSON.parse(prompt);
    if (data.task === 'output_contract') return fixture.outputContract(message);
    if (data.task === 'turn_controls') return { missingInformation: [] };
    if (data.currentUserMessage) {
      expect(data.organizationScopeInstruction).toBe(
        require('../src/tenant-memory-schema').SCOPE_INSTRUCTION
      );
      return {
        basis: '',
        register: 'unchanged',
        concise: 'unchanged',
        questions: 'unchanged',
        wording: [],
        forbiddenTerms: [],
        preferenceOnly: false,
        workContext: { concrete: true, intent: 'work', basis: message, scope: 'shared_context' },
      };
    }
    if (data.candidates) return { tokens: [] };
    return primary;
  });
  const result = await understand({ message, tenantId: fixture.tenantId });
  expect(result.tenantMemory.assertions).toEqual([fixture.sharedContext.assertion]);
});

test('ordinary assertions and identity entries cannot become glossary definitions', () => {
  const { glossaryDefinition } = require('../src/tenant-memory');
  const assertion = fixture.glossaryAssertion;
  expect(glossaryDefinition(assertion, assertion.basis)).toEqual(fixture.glossary);
  expect(
    glossaryDefinition(
      { ...assertion, glossary: { ...fixture.glossary, kind: 'none' } },
      assertion.basis
    )
  ).toBeUndefined();
  expect(
    glossaryDefinition(
      { ...assertion, glossary: { ...fixture.glossary, meaning: fixture.term } },
      assertion.basis
    )
  ).toBeUndefined();
  expect(
    glossaryDefinition(
      { ...assertion, glossary: { ...fixture.glossary, meaning: fixture.proposal.ownerRole } },
      assertion.basis
    )
  ).toBeUndefined();
});

test('a positively classified technical code requires knowledge evidence even when present in the glossary', async () => {
  const { classifyCodeTokens } = require('../src/workbench-code-classification');
  const turn = fixture.scenarios[0].turns[0];
  llm.generateStructured.mockImplementation(async (_schema, prompt) => {
    const data = JSON.parse(prompt);
    if (data.task === 'output_contract') return fixture.outputContract(turn.message);
    if (data.task === 'turn_controls') return { missingInformation: [] };
    return {
      tokens: data.candidates.map(({ index }) => ({
        index,
        category: 'code',
        family: '',
        meaningRequested: true,
      })),
    };
  });
  const value = turn.expect.rules.codes[0];
  const result = await classifyCodeTokens(
    turn.message,
    [{ term: value, meaning: fixture.meaning, kind: 'other' }],
    {}
  );
  expect(result.references).toContainEqual(expect.objectContaining({ value }));
});

test('a mode-only misclassification cannot suppress independently established requested questions', async () => {
  const message = fixture.scenarios[5].turns[1].message;
  const question = message.slice(message.indexOf('Was'));
  const missing = {
    key: 'synthetic-focused',
    question,
    reason: 'decisive',
    decisive: true,
    blocking: true,
    answered: false,
  };
  llm.generateStructured.mockImplementation(async (_schema, prompt) => {
    const data = JSON.parse(prompt);
    if (data.task === 'output_contract') return fixture.outputContract(message);
    if (data.task === 'turn_controls') return { missingInformation: [], preferenceOnly: true };
    if (data.task === 'requested_clarification')
      return { mode: 'clarify_and_answer', questions: [missing] };
    if (data.currentUserMessage)
      return {
        basis: message,
        register: 'unchanged',
        concise: 'unchanged',
        questions: 'unchanged',
        wording: [],
        forbiddenTerms: [],
        preferenceOnly: true,
      };
    if (data.candidates) return { tokens: [] };
    return fixture.situation(message, { codeReferences: [] });
  });
  const result = await understand({
    message,
    tenantId: fixture.tenantId,
    previous: fixture.situation(fixture.scenarios[5].turns[0].message, {
      conversationPreferences: { questions: 'requested' },
    }),
  });
  expect(result.preferenceOnly).toBe(false);
  expect(questionsFor(result)).toEqual([expect.objectContaining({ key: missing.key })]);
});

test('the intake expectation accepts equivalent registration states but requires substantive content', () => {
  const turn = require('../scripts/generate-practice-evaluation-fixtures')
    .generatePracticeCatalog()
    .scenarios.find((item) => item.id === 'mako-authorization').turns[0];
  const check = (responseText) =>
    require('../scripts/practice-evaluation-checks')
      .checkTurn(turn, { responseText, cetCaseId: 'synthetic-case' })
      .find((item) => item.id === 'required-1').passed;
  for (const responseText of ['Anmeldung', 'Anmeldestand', 'Anmeldestatus'])
    expect(check(responseText)).toBe(true);
  expect(check('Bedeutung nicht belegt.')).toBe(false);
});

test.each(['reference', 'other'])(
  'a shared meaning question keeps an unclassified value explicitly unproven (%s)',
  async (category) => {
    const { classifyCodeTokens } = require('../src/workbench-code-classification');
    const turn = fixture.scenarios[0].turns[0];
    llm.generateStructured.mockImplementation(async (_schema, prompt) => {
      const data = JSON.parse(prompt);
      if (data.task === 'output_contract') return fixture.outputContract(turn.message);
      if (data.task === 'turn_controls') return { missingInformation: [] };
      return {
        tokens: data.candidates.map(({ index }) => ({
          index,
          category: index === 0 ? category : 'code',
          family: '',
          meaningRequested: false,
        })),
      };
    });
    const result = await classifyCodeTokens(turn.message, [], {}, true);
    expect(result.meaningRequested).toBe(true);
    expect(result.references.map((item) => item.value)).toEqual(
      expect.arrayContaining(turn.expect.rules.codes)
    );
  }
);

test('a grounded current mode stays question-free even when a refinement invents missing context', async () => {
  const message = fixture.scenarios[5].turns[0].message;
  const problem = fixture.scenarios[5].turns[1].message;
  const missing = {
    key: 'synthetic-focused',
    question: problem.slice(problem.indexOf('Was')),
    reason: 'decisive',
    decisive: true,
    blocking: true,
    answered: false,
  };
  llm.generateStructured.mockImplementation(async (_schema, prompt) => {
    const data = JSON.parse(prompt);
    if (data.task === 'output_contract') return fixture.outputContract(message);
    if (data.task === 'turn_controls') return { missingInformation: [missing] };
    if (data.currentUserMessage)
      return {
        basis: message,
        register: 'unchanged',
        concise: 'unchanged',
        questions: 'ask_when_needed',
        wording: [],
        forbiddenTerms: [],
        preferenceOnly: true,
      };
    if (data.candidates) return { tokens: [] };
    return fixture.situation(message, { codeReferences: [] });
  });
  const result = await understand({ message, tenantId: fixture.tenantId });
  expect(result.preferenceOnly).toBe(true);
  expect(questionsFor(result)).toEqual([]);
  expect(result.conversationPreferences.questions).toBe('requested');
});

test('a reference family does not erase a value from a shared meaning question', async () => {
  const { classifyCodeTokens } = require('../src/workbench-code-classification');
  const turn = fixture.scenarios[0].turns[0];
  llm.generateStructured.mockImplementation(async (_schema, prompt) => {
    const data = JSON.parse(prompt);
    if (data.task === 'output_contract') return fixture.outputContract(turn.message);
    if (data.task === 'turn_controls') return { missingInformation: [] };
    return {
      tokens: data.candidates.map(({ index }) => ({
        index,
        category: index === 0 ? 'reference' : 'code',
        family: fixture.codeSourceFixture.code.family,
        meaningRequested: index !== 0,
      })),
    };
  });
  const result = await classifyCodeTokens(turn.message, [], {}, true);
  expect(result.references.map((item) => item.value)).toEqual(
    expect.arrayContaining(turn.expect.rules.codes)
  );
});

test('an empty refined section list preserves literal current sections from the original contract', async () => {
  const data = fixture.literalSections;
  const original = {
    requested: true,
    basis: data.message,
    kind: 'summary',
    parts: [{ title: '', sections: data.sections, columns: [], layout: 'sections' }],
    subjects: [],
    constraints: [],
    forbiddenTerms: [],
  };
  llm.generateStructured.mockImplementation(async (_schema, prompt) => {
    const request = JSON.parse(prompt);
    if (request.task === 'output_contract')
      return {
        requestedOutput: {
          ...original,
          parts: [{ ...original.parts[0], sections: [], sectionsExplicit: false }],
        },
      };
    if (request.task === 'turn_controls') return { missingInformation: [] };
    if (request.currentUserMessage)
      return {
        basis: '',
        register: 'unchanged',
        concise: 'unchanged',
        questions: 'unchanged',
        wording: [],
        forbiddenTerms: [],
        preferenceOnly: false,
      };
    if (request.candidates) return { tokens: [] };
    return fixture.situation(data.message, { codeReferences: [], requestedOutput: original });
  });
  const result = await understand({ message: data.message, tenantId: fixture.tenantId });
  expect(result.requestedOutput.parts[0].sections).toEqual(data.sections);
});

test.each([false, true])(
  'an unresolved token cannot silently erase the reported situation from a work answer (%s)',
  async (invalidQuote) => {
    const turn = require('../scripts/generate-practice-evaluation-fixtures')
      .generatePracticeCatalog()
      .scenarios.find((item) => item.id === 'mako-pricat').turns[0];
    const message = turn.message;
    const value = message.match(/\b[A-Z]{2,}\b/u)[0];
    const quote = message.slice(0, message.indexOf('. ') + 1);
    const base = {
      expectation: [],
      assumptions: [],
      draft: [],
      nextSteps: [fixture.claim(fixture.proposal.nextConsideration)],
    };
    llm.generateText
      .mockResolvedValueOnce(
        JSON.stringify({
          ...base,
          interpretation: [
            { ...fixture.claim(quote), inputQuote: invalidQuote ? quote + fixture.term : '' },
          ],
        })
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          ...base,
          interpretation: [{ ...fixture.claim(quote), inputQuote: quote }],
        })
      );
    const result = await answer({
      tenantId: fixture.tenantId,
      message,
      situation: fixture.situation(message, {
        turnKind: 'work',
        conversationShape: 'task',
        outputKind: 'analysis',
        codeMeaningQuestion: false,
        codeReferences: [{ value, family: fixture.codeSourceFixture.code.family, basis: value }],
        codeResolutions: [{ value, status: 'unresolved', sources: [] }],
      }),
      retrieval: { evidence: [] },
    });
    expect(result.answerAttempts).toBe(2);
    expect(result.responseText).toContain(`Berichtet: „${quote}“`);
    expect(result.responseText).toContain(`Bedeutung von ${value} nicht belegt`);
  }
);

test('structured sections render exact requested headings and retain content provenance', () => {
  const {
    materializeTables,
    validateArtifact,
    renderArtifact,
  } = require('../src/workbench-artifact');
  const data = fixture.literalSections;
  const request = {
    kind: 'summary',
    parts: [{ title: '', sections: data.sections, columns: [], layout: 'sections', letter: false }],
    subjects: [],
    constraints: [],
    forbiddenTerms: [],
  };
  const bodies = data.sections.map((section) =>
    fixture.claim(`${section}: ${fixture.proposal.nextConsideration}`)
  );
  const parsed = {
    artifact: [
      {
        title: '',
        content: [],
        sectionContents: data.sections.map((section, index) => ({
          section,
          content: [bodies[index]],
        })),
      },
    ],
  };
  materializeTables(parsed, request);
  expect(parsed.artifact[0].sectionContents).toBeUndefined();
  expect(parsed.artifact[0].content.filter((_, index) => index % 2 === 1)).toEqual(bodies);
  validateArtifact(parsed, request, {
    evidence: [],
    answerEvidence: [],
    unresolved: [],
    message: data.message,
    normalizeCondition: (value) => value || '',
    counts: new Map(),
  });
  const headings = [...renderArtifact(parsed.artifact, request).matchAll(/^### (.+)$/gm)].map(
    (match) => match[1]
  );
  expect(headings).toEqual(data.sections);
});

test('structured sections in another order or spelling are aligned to the ordered sections', () => {
  const { materializeTables } = require('../src/workbench-artifact');
  const sections = fixture.literalSections.sections;
  const sectionContents = sections
    .map((section, index) => ({
      section: `${index + 1}. ${section.toLocaleUpperCase()}:`,
      content: [fixture.claim(`${section}: ${fixture.proposal.nextConsideration}`)],
    }))
    .reverse();
  const parsed = { artifact: [{ title: '', content: [], sectionContents }] };
  materializeTables(parsed, { parts: [{ sections, layout: 'sections' }] });
  const headings = parsed.artifact[0].content
    .filter((claim) => claim.text.startsWith('### '))
    .map((claim) => claim.text.slice(4));
  expect(headings).toEqual(sections);
});

test.each(['missing', 'empty', 'mixed'])(
  'structured sections reject an incomplete or contradictory contract (%s)',
  (variant) => {
    const { materializeTables } = require('../src/workbench-artifact');
    const sections = fixture.literalSections.sections;
    let sectionContents = sections.map((section) => ({
      section,
      content: [fixture.claim(`${section}: ${fixture.proposal.nextConsideration}`)],
    }));
    if (variant === 'missing') sectionContents = sectionContents.slice(1);
    if (variant === 'empty') sectionContents[0].content = [];
    const parsed = {
      artifact: [
        {
          title: '',
          content: variant === 'mixed' ? [fixture.claim(fixture.proposal.title)] : [],
          sectionContents,
        },
      ],
    };
    expect(() => materializeTables(parsed, { parts: [{ sections, layout: 'sections' }] })).toThrow(
      expect.objectContaining({ fallbackReason: 'artifact_section_contract' })
    );
  }
);

test('a worked-out artifact that keeps missing one ordered section is delivered, not reduced to a fallback', async () => {
  const data = fixture.literalSections;
  const requestedOutput = {
    requested: true,
    basis: data.message,
    kind: 'summary',
    parts: [
      {
        title: '',
        sections: data.sections,
        columns: [],
        layout: 'sections',
        audience: 'internal',
        letter: false,
      },
    ],
    subjects: [],
    constraints: [],
    forbiddenTerms: [],
  };
  const delivered = data.sections.slice(0, -1);
  llm.generateText.mockResolvedValue(
    JSON.stringify({
      expectation: [],
      nextSteps: [],
      interpretation: [],
      assumptions: [],
      draft: [],
      artifact: [
        {
          title: '',
          content: [],
          sectionContents: delivered.map((section) => ({
            section,
            content: [fixture.claim(`${section}: ${fixture.proposal.nextConsideration}`)],
          })),
        },
      ],
    })
  );
  const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const result = await answer({
    tenantId: fixture.tenantId,
    message: data.message,
    situation: fixture.situation(data.message, { requestedOutput, codeReferences: [] }),
    retrieval: { evidence: [] },
    logger: log,
  });
  expect(result.answerStatus).not.toBe('fallback');
  for (const heading of delivered) expect(result.responseText).toContain(`### ${heading}`);
  expect(result.responseText).not.toContain('nicht zustande gekommen');
  expect(log.info).toHaveBeenCalledWith(
    'Workbench artifact salvaged',
    expect.objectContaining({ reason: 'artifact_section_contract' })
  );
  expect(result.metadata.partial).toEqual({
    part: 'artifact',
    cause: 'artifact_section_contract',
    // Mitdenken 1.2: the ordered section the salvage lacks is named.
    missing: [expect.objectContaining({ sections: [data.sections.at(-1)], whole: false })],
  });
});

test('a section artifact is delivered from the closed structure without generated Markdown headings', async () => {
  const data = fixture.literalSections;
  const requestedOutput = {
    requested: true,
    basis: data.message,
    kind: 'summary',
    parts: [
      {
        title: '',
        sections: data.sections,
        columns: [],
        layout: 'sections',
        audience: 'internal',
        letter: false,
      },
    ],
    subjects: [],
    constraints: [],
    forbiddenTerms: [],
  };
  llm.generateText.mockResolvedValue(
    JSON.stringify({
      expectation: [],
      nextSteps: [],
      interpretation: [],
      assumptions: [],
      draft: [],
      artifact: [
        {
          title: '',
          content: [],
          sectionContents: data.sections.map((section) => ({
            section,
            content: [fixture.claim(`${section}: ${fixture.proposal.nextConsideration}`)],
          })),
        },
      ],
    })
  );
  const result = await answer({
    tenantId: fixture.tenantId,
    message: data.message,
    situation: fixture.situation(data.message, { requestedOutput, codeReferences: [] }),
    retrieval: { evidence: [] },
  });
  expect(result.answerAttempts).toBe(1);
  for (const heading of data.sections) expect(result.responseText).toContain(`### ${heading}`);
});

test.each(['unique', 'ambiguous', 'compound'])(
  'reported context recovery uses only an unambiguous literal input (%s)',
  async (variant) => {
    const turn = require('../scripts/generate-practice-evaluation-fixtures')
      .generatePracticeCatalog()
      .scenarios.find((item) => item.id === 'mako-pricat').turns[0];
    const value =
      variant === 'compound'
        ? fixture.compoundReference.split(' ')[0]
        : turn.message.match(/\b[A-Z]{2,}\b/u)[0];
    const quote =
      variant === 'compound'
        ? `${value} ${fixture.proposal.title}.`
        : turn.message.slice(0, turn.message.indexOf('. ') + 1);
    const initial =
      variant === 'compound' ? `${quote} ${fixture.proposal.nextConsideration}.` : turn.message;
    const message =
      variant === 'ambiguous' ? `${initial} ${value} ${fixture.proposal.title}.` : initial;
    const invalidQuote = quote + fixture.term;
    llm.generateText.mockResolvedValue(
      JSON.stringify({
        expectation: [],
        assumptions: [],
        draft: [],
        nextSteps: [fixture.claim(fixture.proposal.nextConsideration)],
        interpretation: [
          { ...fixture.claim(quote), inputQuote: invalidQuote, codeDependencies: [value] },
        ],
      })
    );
    const result = await answer({
      tenantId: fixture.tenantId,
      message,
      situation: fixture.situation(message, {
        turnKind: 'work',
        conversationShape: 'task',
        outputKind: 'analysis',
        codeMeaningQuestion: false,
        codeReferences: [{ value, family: fixture.codeSourceFixture.code.family, basis: value }],
        codeResolutions: [{ value, status: 'unresolved', sources: [] }],
      }),
      retrieval: { evidence: [] },
    });
    expect(result.answerAttempts).toBe(2);
    expect(result.responseText).not.toContain(invalidQuote);
    expect(result.metadata.degraded).toBe(variant === 'ambiguous');
    if (variant !== 'ambiguous') expect(result.responseText).toContain(`Berichtet: „${quote}“`);
  }
);

test('a refinement keeps an independently recognized source requirement and receives its shared schema meaning', async () => {
  const turn = fixture.scenarios[4].turns.find((item) => item.id === 'regulation');
  const message = turn.message;
  llm.generateStructured.mockImplementation(async (_schema, prompt) => {
    const data = JSON.parse(prompt);
    if (data.task === 'output_contract') return fixture.outputContract(message);
    if (data.task === 'turn_controls') {
      expect(data.regulatoryInstruction).toBe(
        require('../src/workbench-communication').SCHEMAS.regulatoryQuestion.description
      );
      expect(data.regulatoryInstruction).toBeTruthy();
      return { missingInformation: [], regulatoryQuestion: false };
    }
    if (data.currentUserMessage)
      return {
        basis: '',
        register: 'unchanged',
        concise: 'unchanged',
        questions: 'unchanged',
        wording: [],
        forbiddenTerms: [],
        preferenceOnly: false,
      };
    if (data.candidates) return { tokens: [] };
    return fixture.situation(message, {
      regulatoryQuestion: true,
      codeReferences: [],
      turnKind: 'work',
      conversationShape: 'task',
    });
  });
  const result = await understand({ message, tenantId: fixture.tenantId });
  expect(result.regulatoryQuestion).toBe(true);
});

test.each(['structured', 'legacy'])(
  'regulatory qualification preserves requested section headings (%s)',
  (variant) => {
    const {
      materializeTables,
      validateArtifact,
      renderArtifact,
    } = require('../src/workbench-artifact');
    const data = fixture.literalSections;
    const request = {
      kind: 'summary',
      parts: [
        { title: '', sections: data.sections, columns: [], layout: 'sections', letter: false },
      ],
      subjects: [],
      constraints: [],
      forbiddenTerms: [],
    };
    const part = { title: '', content: [] };
    if (variant === 'structured')
      part.sectionContents = data.sections.map((section) => ({
        section,
        content: [fixture.claim(`${section}: ${fixture.proposal.nextConsideration}`)],
      }));
    else
      part.content = [
        fixture.claim(
          data.sections
            .map((section) => `### ${section}\n\n${section}: ${fixture.proposal.nextConsideration}`)
            .join('\n\n')
        ),
      ];
    const parsed = { artifact: [part] };
    materializeTables(parsed, request);
    validateCommunication(parsed, { regulatoryQuestion: true, conversationPreferences: {} }, []);
    validateArtifact(parsed, request, {
      evidence: [],
      answerEvidence: [],
      unresolved: [],
      message: data.message,
      normalizeCondition: (value) => value || '',
      counts: new Map(),
    });
    const text = renderArtifact(parsed.artifact, request);
    expect([...text.matchAll(/^### (.+)$/gm)].map((match) => match[1])).toEqual(data.sections);
    expect(text).toContain('Zu prüfende Annahme');
  }
);

test.each([false, true])(
  'status recall uses stored turn preferences even without requested artifacts or work fields (%s)',
  async (preferencesInCase) => {
    const app = await createCaseBroker();
    const meta = auth(fixture.statusActorId, ['ROLE_ALPHA'], 'tenant-a');
    const message = fixture.statusQueryMessage;
    try {
      await app.broker.start();
      const created = await app.create([], meta, {
        knownContext: {
          identifiers: [],
          situation: fixture.situation(message, {
            ...(preferencesInCase
              ? { conversationPreferences: fixture.statusRecallMemory.conversationPreferences }
              : {}),
          }),
        },
      });
      await app.workbench.store.saveTurnMemory({
        tenantId: 'tenant-a',
        actorId: fixture.statusActorId,
        caseId: created.cetCaseId,
        caseStateVersion: created.caseStateVersion,
        memory: fixture.statusRecallMemory,
      });
      const displayRef = await app.workbench.store.caseDisplayRef({
        tenantId: 'tenant-a',
        caseId: created.cetCaseId,
      });
      const situation = fixture.situation(message);
      llm.generateStructured.mockImplementation(async (_schema, prompt) =>
        JSON.parse(prompt).cases ? { caseIds: [created.cetCaseId] } : situation
      );
      const reply = await app.call(
        'workbench.query',
        {
          channel: 'api',
          conversationId: fixture.tenantId,
          userRequest: message,
          intentMode: 'status_query',
          cetCaseId: created.cetCaseId,
        },
        meta
      );
      expect(reply.responseText).toContain(displayRef);
      expect(reply.responseText).toContain(fixture.proposal.nextConsideration);
      expect(reply.responseText).toContain('Frist');
      expect(reply.responseText).not.toContain(fixture.statusActorId);
      expect(reply.cetCaseId).toBe(created.cetCaseId);
      expect(
        (
          await app.router.loadCase(
            {
              tenantId: 'tenant-a',
              actorId: fixture.statusActorId,
              roles: ['ROLE_ALPHA'],
              clearance: [],
            },
            created.cetCaseId
          )
        ).caseStateVersion
      ).toBe(created.caseStateVersion);
    } finally {
      await app.cleanup();
    }
  }
);

test('preference activity follows the shared schema and ignores empty defaults', () => {
  const { hasConversationPreferences, PREFERENCES } = require('../src/workbench-communication');
  const empty = Object.fromEntries(
    Object.entries(PREFERENCES.properties).map(([key, definition]) => [
      key,
      definition.type === 'array' ? [] : definition.enum ? definition.enum[0] : '',
    ])
  );
  empty.questions = 'usual';
  expect(hasConversationPreferences()).toBe(false);
  expect(hasConversationPreferences(null)).toBe(false);
  expect(hasConversationPreferences(empty)).toBe(false);
  expect(hasConversationPreferences(fixture.statusRecallMemory.conversationPreferences)).toBe(true);
  for (const key of ['register', 'concise', 'questions'])
    for (const value of PREFERENCES.properties[key].enum.filter(
      (entry) => entry !== 'unchanged' && entry !== 'usual'
    ))
      expect(hasConversationPreferences({ ...empty, [key]: value })).toBe(true);
});

test.each([
  ['Ich bin neu im Team und komme nicht aus der Energiewirtschaft.', true],
  ['Ich bin seit Kurzem Teamleitung Netzservice.', true],
  ['Mein Kollege ist unzuverlässig.', false],
  ['Ich glaube, Herr Beispiel blockiert das absichtlich.', false],
  ['Ich finde, die Kollegin arbeitet nachlässig.', false],
  ['Ich arbeite mit ihr zusammen, sie ist chaotisch.', false],
])('only a pure self-description leaves the protective path: %s', (basis, self) => {
  expect(require('../src/workbench-understanding').selfDescriptionOnly(basis)).toBe(self);
});

test('a rule backed by the company knowledge is not labelled as an unsourced assumption', () => {
  const backed = {
    ...fixture.claim('Vor der Freigabe ist der Nachweis zu prüfen.'),
    origin: 'evidence',
    evidenceIds: ['MA1'],
  };
  const unbacked = {
    ...fixture.claim('Vor der Freigabe ist der Nachweis zu prüfen.'),
    origin: 'evidence',
    evidenceIds: ['MA2'],
  };
  const parsed = { interpretation: [backed, unbacked] };
  validateCommunication(parsed, { regulatoryQuestion: true }, [
    {
      evidenceId: 'MA1',
      retrievalSource: 'micro-agent',
      metadata: { answerOnly: 'micro-agent', pack: 'wissen' },
    },
    {
      evidenceId: 'MA2',
      retrievalSource: 'micro-agent',
      metadata: { answerOnly: 'micro-agent', pack: 'finanzen' },
    },
  ]);
  expect(parsed.interpretation[0].text).toBe('Vor der Freigabe ist der Nachweis zu prüfen.');
  expect(parsed.interpretation[1].text).toMatch(/^Zu prüfende Annahme, ohne belegte Fundstelle: /u);
});

// Gate G1 T8 / G3 T4: "Was soll ich … antworten?" was read as live help while the same reading took
// the work as written correspondence, so no draft came.
test('a reply wish read as live help but as written correspondence becomes work with a draft', async () => {
  const message = 'Was soll ich dem Lieferanten antworten?';
  llm.generateStructured.mockResolvedValue(
    fixture.situation(message, {
      conversationShape: 'assistance',
      responseMode: 'correspondence',
      outputKind: 'correspondence',
    })
  );
  const understood = await understand({ message, tenantId: fixture.tenantId });
  expect(understood.conversationShape).toBe('task');
  expect(understood.turnKind).toBe('work');
  expect(understood.requestedAction.draftRequested).toBe(true);
});

test('live help with someone present keeps its short form', async () => {
  const message = 'Er ist gerade am Telefon, was sage ich ihm?';
  llm.generateStructured.mockResolvedValue(
    fixture.situation(message, {
      conversationShape: 'assistance',
      responseMode: 'conversation',
      outputKind: 'correspondence',
    })
  );
  const understood = await understand({ message, tenantId: fixture.tenantId });
  expect(understood.conversationShape).toBe('assistance');
});

// Gate G1 T6: a turn read as analysis told the person what to pass on to the recipient and named the
// other party; the case already knew both, so the review runs from the case state.
test('the case recipient and restricted parties review a later analysis turn', async () => {
  const dictated =
    'Verfasse die Rückmeldung an Lieferant A und weise darauf hin, dass Lieferant B zugeordnet war.';
  const diagnosis = 'Lieferant A war nie zugeordnet, laut Register war es Lieferant B.';
  const parsed = {
    interpretation: [fixture.claim(diagnosis)],
    nextSteps: [fixture.claim(dictated)],
  };
  const situation = {
    ...fixture.situation('', { outputKind: 'analysis' }),
    caseDisclosure: { recipient: 'Lieferant A', restricted: ['Lieferant B'] },
  };
  llm.generateStructured.mockResolvedValue({
    paragraphs: [
      { index: 0, safe: true, replacement: '', reason: '', audience: 'internal' },
      { index: 1, safe: true, replacement: '', reason: '', audience: 'external' },
    ],
  });
  await reviewDisclosure(parsed, situation, { tenantId: fixture.tenantId });
  // The review, one repair for the literal hit and one more attempt (both answer no repair: neutral).
  expect(llm.generateStructured).toHaveBeenCalledTimes(3);
  expect(parsed.interpretation[0].text).toBe(diagnosis);
  expect(parsed.nextSteps[0].text).not.toMatch(/Lieferant B/u);
  expect(parsed.nextSteps[0].text).toMatch(/^Antworte Lieferant A nur mit Angaben/u);
});

// Gate G1 T8: the answer only paraphrased what to tell the recipient ("Teile … mit, dass …").
test('a paraphrase of what to tell the recipient is reviewed like the draft', async () => {
  const paraphrase = 'Teile Lieferant A mit, dass der Zeitraum Lieferant B zugeordnet war.';
  const parsed = { interpretation: [fixture.claim(paraphrase)] };
  const situation = {
    ...fixture.situation('', { outputKind: 'correspondence' }),
    caseDisclosure: { recipient: 'Lieferant A', restricted: ['Lieferant B'] },
  };
  llm.generateStructured.mockResolvedValue({
    paragraphs: [{ index: 0, safe: true, replacement: '', reason: '', audience: 'external' }],
  });
  await reviewDisclosure(parsed, situation, { tenantId: fixture.tenantId });
  expect(JSON.parse(llm.generateStructured.mock.calls[0][1]).instruction).toMatch(
    /auch als Umschreibung des Inhalts/u
  );
  expect(parsed.interpretation[0].text).not.toMatch(/Lieferant B/u);
});

// Gate G3 T4: the letter named a party known only from a case document, which no turn had listed
// as restricted; the case's parties restrict it, the own organisation stays.
test('a party known only from a case document is removed from the letter, the own one stays', async () => {
  const caseState = require('../src/case-state');
  const state = caseState.keepDisclosure(
    caseState.keepDisclosure(caseState.createCaseState(), {
      participants: ['Lieferant C', 'Eigene Organisation'],
    }),
    { disclosure: { external: true, recipient: 'Lieferant A' } }
  );
  const letter =
    'Guten Tag Lieferant A,\nder Zeitraum war Lieferant C zugeordnet.\nEigene Organisation';
  const parsed = { draft: [fixture.claim(letter)] };
  const situation = caseState.withCaseDisclosure(
    fixture.situation('', { outputKind: 'correspondence' }),
    state,
    { identifiers: ['9900000000003'], names: ['Eigene Organisation'] }
  );
  llm.generateStructured.mockResolvedValue({
    paragraphs: [{ index: 0, safe: true, replacement: '', reason: '', audience: 'external' }],
  });
  await reviewDisclosure(parsed, situation, { tenantId: fixture.tenantId });
  const sent = JSON.parse(llm.generateStructured.mock.calls[0][1]);
  expect(sent.restricted).toContain('Lieferant C');
  expect(sent.restricted).not.toContain('Eigene Organisation');
  expect(parsed.draft.map((claim) => claim.text).join('\n')).not.toMatch(/Lieferant C/u);
});

// Gate G3 T4: the condition of a draft variant named a party from a case document; the
// variant heading is shown to the recipient and goes through the same review and boundary.
test('the condition of a draft variant is reviewed and bounded like the paragraphs', async () => {
  const caseState = require('../src/case-state');
  const { renderDraft } = require('../src/workbench-understanding');
  const state = caseState.keepDisclosure(
    caseState.keepDisclosure(caseState.createCaseState(), { participants: ['Lieferant C'] }),
    { disclosure: { external: true, recipient: 'Lieferant A' } }
  );
  const contract = 'der Vertrag der Lieferant C gilt';
  const parsed = {
    draft: [
      {
        ...fixture.claim('Guten Tag Lieferant A,\nder Zeitraum ist zugeordnet.'),
        condition: contract,
      },
      { ...fixture.claim('Die Zuordnung bleibt bestehen.'), condition: contract },
      {
        ...fixture.claim('Guten Tag Lieferant A,\nder Zeitraum ist frei.'),
        condition: 'kein Vertrag besteht',
      },
    ],
  };
  const situation = caseState.withCaseDisclosure(
    fixture.situation('', { outputKind: 'correspondence' }),
    state
  );
  llm.generateStructured.mockResolvedValue({
    paragraphs: [0, 1, 2, 3, 4].map((index) => ({
      index,
      safe: true,
      replacement: '',
      reason: '',
      audience: 'external',
    })),
  });
  await reviewDisclosure(parsed, situation, { tenantId: fixture.tenantId });
  const sent = JSON.parse(llm.generateStructured.mock.calls[0][1]);
  expect(sent.paragraphs.filter((item) => item.role === 'condition')).toHaveLength(2);
  expect(parsed.draft.map((claim) => claim.condition)).toEqual([
    'das Prüfergebnis A vorliegt',
    'das Prüfergebnis A vorliegt',
    'kein Vertrag besteht',
  ]);
  const rendered = renderDraft(parsed.draft);
  expect(rendered).not.toMatch(/Lieferant C/u);
  expect(rendered).toMatch(/Variante A – wenn das Prüfergebnis A vorliegt:/u);
  expect(rendered).toMatch(/Variante B – wenn kein Vertrag besteht:/u);
});

test('two conditions the review words alike keep two variants', async () => {
  const parsed = {
    draft: [
      { ...fixture.claim('Guten Tag Lieferant A,\nerstens.'), condition: 'Prüfung eins passt' },
      { ...fixture.claim('Guten Tag Lieferant A,\nzweitens.'), condition: 'Prüfung zwei passt' },
    ],
  };
  llm.generateStructured.mockResolvedValue({
    paragraphs: [
      { index: 0, safe: true, replacement: '', reason: '', audience: 'external' },
      { index: 1, safe: true, replacement: '', reason: '', audience: 'external' },
      {
        index: 2,
        safe: false,
        replacement: 'die Prüfung passt',
        reason: 'x',
        audience: 'external',
      },
      {
        index: 3,
        safe: false,
        replacement: 'die Prüfung passt',
        reason: 'x',
        audience: 'external',
      },
    ],
  });
  await reviewDisclosure(parsed, fixture.situation('', { outputKind: 'correspondence' }), {
    tenantId: fixture.tenantId,
  });
  expect(parsed.draft.map((claim) => claim.condition)).toEqual([
    'die Prüfung passt',
    'das Prüfergebnis B vorliegt',
  ]);
});

// Connect review of #454: without a configured own organisation the letter keeps the recipient's
// full name and the own signature (common addressee of the case messages), the third party goes.
test('without configuration the letter keeps the recipient and own names, not the third party', async () => {
  const caseState = require('../src/case-state');
  const state = caseState.keepDisclosure(
    caseState.keepDisclosure(
      caseState.createCaseState(),
      {
        participants: [
          'Lieferant A GmbH',
          'Lieferant C (9900000000010)',
          'Eigene Organisation (9900000000003)',
          'Eigene Organisation',
        ],
      },
      { addresses: [{ from: '9900000000010', to: '9900000000003' }] }
    ),
    { disclosure: { external: true, recipient: 'Lieferant A', restricted: ['Lieferant A GmbH'] } }
  );
  const parsed = {
    draft: [
      fixture.claim('Guten Tag Lieferant A GmbH,\nder Zeitraum ist zugeordnet.'),
      fixture.claim('Der Zeitraum war Lieferant C (9900000000010) zugeordnet.'),
      fixture.claim('Mit freundlichen Grüßen\nEigene Organisation'),
    ],
  };
  const situation = caseState.withCaseDisclosure(
    fixture.situation('', {
      outputKind: 'correspondence',
      disclosure: { external: true, recipient: 'Lieferant A', restricted: ['Lieferant A GmbH'] },
      participants: ['Lieferant A GmbH', 'Eigene Organisation'],
    }),
    state
  );
  llm.generateStructured.mockResolvedValue({
    paragraphs: [0, 1, 2].map((index) => ({
      index,
      safe: true,
      replacement: '',
      reason: '',
      audience: 'external',
    })),
  });
  await reviewDisclosure(parsed, situation, { tenantId: fixture.tenantId });
  const sent = JSON.parse(llm.generateStructured.mock.calls[0][1]);
  // Identifiers go to the model masked.
  expect(sent.restricted).toHaveLength(1);
  expect(sent.restricted[0]).toMatch(/^Lieferant C \(/u);
  const letter = parsed.draft.map((claim) => claim.text).join('\n');
  expect(letter).toMatch(/Guten Tag Lieferant A GmbH/u);
  expect(letter).toMatch(/Mit freundlichen Grüßen\nEigene Organisation/u);
  expect(letter).not.toMatch(/Lieferant C/u);
});

// Connect review of #454: without a configured own organisation the understanding names the own
// organisation without its identifier; the letter's signature still stays as it is.
test("the sender's signature stays unchanged through the review and the boundary", async () => {
  const caseState = require('../src/case-state');
  const state = caseState.keepDisclosure(
    caseState.keepDisclosure(caseState.createCaseState(), {
      participants: ['Eigene Organisation', 'Lieferant C'],
    }),
    { disclosure: { external: true, recipient: 'Lieferant A' } }
  );
  const parsed = {
    draft: [
      fixture.claim('Guten Tag Lieferant A,\nder Zeitraum war Lieferant C zugeordnet.'),
      fixture.claim(
        'Die Eigene Organisation prüft.\n\nMit freundlichen Grüßen\nEigene Organisation'
      ),
      fixture.claim('Mit freundlichen Grüßen'),
      fixture.claim('Eigene Organisation\nAbteilung Netz'),
    ],
  };
  const situation = caseState.withCaseDisclosure(
    fixture.situation('', { outputKind: 'correspondence' }),
    state
  );
  llm.generateStructured.mockResolvedValue({
    paragraphs: [
      { index: 0, safe: true, replacement: '', reason: '', audience: 'external' },
      {
        index: 1,
        safe: false,
        replacement: 'Wir prüfen.\n\nMit freundlichen Grüßen',
        reason: 'x',
        audience: 'external',
      },
      { index: 2, safe: true, replacement: '', reason: '', audience: 'external' },
    ],
  });
  await reviewDisclosure(parsed, situation, { tenantId: fixture.tenantId });
  const sent = JSON.parse(llm.generateStructured.mock.calls[0][1]);
  // The signature paragraph is not sent for review, the signature lines of the second are cut off.
  expect(sent.paragraphs).toHaveLength(3);
  expect(sent.paragraphs[1].text).toBe('Die Eigene Organisation prüft.\n\nMit freundlichen Grüßen');
  expect(parsed.draft.map((claim) => claim.text)).toEqual([
    'Guten Tag Lieferant A,\n\nDer Sachstand ist in Klärung mit beteiligten Stellen.\n\nMit freundlichen Grüßen',
    'Wir prüfen.\n\nMit freundlichen Grüßen\nEigene Organisation',
    'Mit freundlichen Grüßen',
    'Eigene Organisation\nAbteilung Netz',
  ]);
});

test('a line after the closing formula that names a restricted term is no signature', async () => {
  const parsed = {
    draft: [
      fixture.claim('Guten Tag Lieferant A,\nder Stand ist offen.\nMit freundlichen Grüßen'),
      fixture.claim('Lieferant B im Auftrag'),
    ],
  };
  llm.generateStructured.mockResolvedValue({
    paragraphs: [0, 1].map((index) => ({ index, safe: true, replacement: '', reason: '' })),
  });
  await reviewDisclosure(
    parsed,
    fixture.situation('', {
      disclosure: { external: true, recipient: 'Lieferant A', restricted: ['Lieferant B'] },
    }),
    { tenantId: fixture.tenantId }
  );
  expect(parsed.draft.map((claim) => claim.text).join('\n')).not.toMatch(/Lieferant B/u);
});

// Connect review of #454: a restricted party named by a short form ("Musterfeld" for "Musterfeld
// Energie GmbH") is a hit by its core words; words that stand outside its name in the case material
// and the recipient's own words are none.
describe('short forms of a restricted party (gate G3 T4)', () => {
  const caseState = require('../src/case-state');
  const review = async (texts, recipient, parties) => {
    const state = caseState.keepDisclosure(
      caseState.keepDisclosure(caseState.createCaseState(), { participants: parties }),
      { disclosure: { external: true, recipient } }
    );
    const parsed = { draft: texts.map((text) => fixture.claim(text)) };
    llm.generateStructured.mockResolvedValue({
      paragraphs: texts.map((_text, index) => ({
        index,
        safe: true,
        replacement: '',
        reason: '',
        audience: 'external',
      })),
    });
    const material = [
      {
        value:
          'Der Vertrag lief mit der Musterfeld Energie GmbH bis September. Energie und Strom liefert die Übertragungsnetz West GmbH weiter.',
      },
    ];
    await reviewDisclosure(
      parsed,
      caseState.withCaseDisclosure(fixture.situation('', { outputKind: 'correspondence' }), state),
      { tenantId: fixture.tenantId, evidence: material }
    );
    return parsed.draft.map((claim) => claim.text);
  };

  test('the short form of the restricted party is removed', async () => {
    const letter = await review(
      ['Guten Tag Lieferant A,\nder Zeitraum lag bei Musterfeld.', 'Bitte prüfen Sie Ihre Daten.'],
      'Lieferant A',
      ['Musterfeld Energie GmbH', 'Übertragungsnetz West GmbH']
    );
    expect(letter.join('\n')).not.toMatch(/Musterfeld/u);
    expect(letter).toContain('Bitte prüfen Sie Ihre Daten.');
  });

  test('generic words of the party name that stand in the running text stay', async () => {
    const texts = ['Guten Tag Lieferant A,\ndie Energie und der Strom werden weiter geliefert.'];
    expect(
      await review(texts, 'Lieferant A', ['Musterfeld Energie GmbH', 'Übertragungsnetz West GmbH'])
    ).toEqual(texts);
  });

  test("the recipient's own short form stays", async () => {
    const texts = ['Guten Tag Nordhafen,\nder Zeitraum ist geklärt.'];
    const kept = await review(texts, 'Nordhafen Vertrieb', [
      'Nordhafen Netz GmbH',
      'Musterfeld Energie GmbH',
    ]);
    expect(kept).toEqual(texts);
    // The restricted party sharing the recipient's word is still found by its own core word.
    const other = await review(['Der Zähler gehört der Netz-Sparte.'], 'Nordhafen Vertrieb', [
      'Nordhafen Netz GmbH',
    ]);
    expect(other.join('\n')).not.toMatch(/Netz-Sparte/u);
  });
});

// Connect review of #454 (replay r1..r5): a literal hit emptied the letter. One repair call per
// letter replaces only the names by their role; a paragraph whose only statement is the
// restricted content goes; a failed repair leaves the neutral fallback.
describe('the period of a restricted organisation (gate G3 replay)', () => {
  const caseState = require('../src/case-state');
  const safeReview = (count) => ({
    paragraphs: Array.from({ length: count }, (_value, index) => ({
      index,
      safe: true,
      replacement: '',
      reason: '',
      audience: 'external',
    })),
  });
  const situation = () =>
    caseState.withCaseDisclosure(
      fixture.situation('', { outputKind: 'correspondence' }),
      caseState.keepDisclosure(
        caseState.keepDisclosure(
          caseState.createCaseState(),
          { participants: [] },
          {
            names: ['Lieferant C GmbH'],
            periods: [{ name: 'Lieferant C GmbH', from: '2026-01-01', to: '2026-09-30' }],
          }
        ),
        { disclosure: { external: true, recipient: 'Lieferant A' } }
      )
    );
  const range =
    'Der Marktlokation war der zugeteilte Anmeldezeitraum vom 1. Januar 2026 bis 30. September 2026 zugeordnet; er endete am 30. September 2026.';

  test('a paragraph with the range goes to the repair: the range goes, the end finding stays', async () => {
    const parsed = {
      draft: [fixture.claim('Guten Tag Lieferant A,'), fixture.claim(range)],
    };
    llm.generateStructured.mockResolvedValueOnce(safeReview(2)).mockResolvedValueOnce({
      paragraphs: [
        {
          index: 1,
          text: 'Der bisherige Anmeldezeitraum der Marktlokation endete am 30. September 2026.',
          drop: false,
        },
      ],
    });
    const logger = { info: jest.fn(), warn: jest.fn() };
    await reviewDisclosure(parsed, situation(), { tenantId: fixture.tenantId, logger });
    expect(llm.generateStructured).toHaveBeenCalledTimes(2);
    const asked = JSON.parse(llm.generateStructured.mock.calls[1][1]);
    expect(asked.paragraphs.map((paragraph) => paragraph.index)).toEqual([1]);
    expect(asked.periods).toEqual([{ from: '2026-01-01', to: '2026-09-30' }]);
    expect(asked.instruction).toMatch(/periods/u);
    const letter = parsed.draft.map((claim) => claim.text).join('\n');
    expect(letter).not.toMatch(/1\. Januar 2026|01\.01\.2026/u);
    expect(letter).toMatch(/endete am 30\. September 2026/u);
    expect(logger.info).toHaveBeenCalledWith(
      'Workbench disclosure review',
      expect.objectContaining({ hits: 1, repaired: 1, neutral: 0 })
    );
  });

  test('a repair that keeps the start in another format does not stand', async () => {
    const parsed = { draft: [fixture.claim(range)] };
    llm.generateStructured.mockResolvedValueOnce(safeReview(1)).mockResolvedValueOnce({
      paragraphs: [{ index: 0, text: 'Zugeordnet war der Zeitraum ab 01.01.2026.', drop: false }],
    });
    await reviewDisclosure(parsed, situation(), { tenantId: fixture.tenantId });
    expect(parsed.draft[0].text).not.toMatch(/2026/u);
  });

  // Connect replay of #455: the repair spliced "endete am <Ende>" into a sentence and left "[…]" in
  // a letter. It rewrites the whole sentence; a gap it leaves gets one more attempt.
  test('the repair rewrites the sentence and never splices a fragment in', async () => {
    const parsed = { draft: [fixture.claim(range)] };
    llm.generateStructured.mockResolvedValueOnce(safeReview(1)).mockResolvedValueOnce({
      paragraphs: [
        { index: 0, text: 'Der bisherige Vertrag endete am 30. September 2026.', drop: false },
      ],
    });
    await reviewDisclosure(parsed, situation(), { tenantId: fixture.tenantId });
    const { instruction } = JSON.parse(llm.generateStructured.mock.calls[1][1]);
    expect(instruction).toMatch(/vollständiger, grammatisch korrekter deutscher Satz/u);
    expect(instruction).toMatch(/keine Platzhalter, eckigen Klammern oder Auslassungspunkte/u);
    expect(instruction).not.toMatch(/endete am <to>/u);
    expect(parsed.draft[0].text).toBe('Der bisherige Vertrag endete am 30. September 2026.');
  });

  test('a repair that leaves a placeholder gets one more attempt', async () => {
    const parsed = { draft: [fixture.claim(range)] };
    llm.generateStructured
      .mockResolvedValueOnce(safeReview(1))
      .mockResolvedValueOnce({
        paragraphs: [{ index: 0, text: 'Der Zeitraum war [...] zugeordnet.', drop: false }],
      })
      .mockResolvedValueOnce({
        paragraphs: [
          {
            index: 0,
            text: 'Der bisherige Anmeldezeitraum endete am 30. September 2026.',
            drop: false,
          },
        ],
      });
    const logger = { info: jest.fn(), warn: jest.fn() };
    await reviewDisclosure(parsed, situation(), { tenantId: fixture.tenantId, logger });
    expect(llm.generateStructured).toHaveBeenCalledTimes(3);
    const again = JSON.parse(llm.generateStructured.mock.calls[2][1]);
    expect(again.repairInstruction).toMatch(/Platzhalter/u);
    expect(again.paragraphs.map((paragraph) => paragraph.index)).toEqual([0]);
    expect(parsed.draft[0].text).toBe(
      'Der bisherige Anmeldezeitraum endete am 30. September 2026.'
    );
    expect(logger.info).toHaveBeenCalledWith(
      'Workbench disclosure review',
      expect.objectContaining({ hits: 1, repaired: 1, neutral: 0 })
    );
  });

  test('a placeholder the paragraph already had is no gap of the repair', async () => {
    const withPlaceholder = `${range} Ihr Zeichen: [… Referenz]`;
    const parsed = { draft: [fixture.claim(withPlaceholder)] };
    llm.generateStructured.mockResolvedValueOnce(safeReview(1)).mockResolvedValueOnce({
      paragraphs: [
        {
          index: 0,
          text: 'Der bisherige Vertrag endete am 30. September 2026. Ihr Zeichen: [… Referenz]',
          drop: false,
        },
      ],
    });
    await reviewDisclosure(parsed, situation(), { tenantId: fixture.tenantId });
    expect(llm.generateStructured).toHaveBeenCalledTimes(2);
    expect(parsed.draft[0].text).toMatch(/^Der bisherige Vertrag endete/u);
  });

  test('an instruction to pass on the other party, even by its role, is not allowed', async () => {
    const parsed = { draft: [fixture.claim(range)] };
    llm.generateStructured.mockResolvedValueOnce(safeReview(1)).mockResolvedValueOnce({
      paragraphs: [{ index: 0, text: 'Der bisherige Vertrag endete am 30.09.2026.', drop: false }],
    });
    await reviewDisclosure(parsed, situation(), { tenantId: fixture.tenantId });
    const review = JSON.parse(llm.generateStructured.mock.calls[0][1]).instruction;
    expect(review).toMatch(/übermitteln, senden/u);
    expect(review).toMatch(/auch nur als Rolle, etwa unter Angabe der beteiligten Stelle/u);
    expect(review).not.toMatch(/etwa als in Klärung mit beteiligten Stellen/u);
    const repair = JSON.parse(llm.generateStructured.mock.calls[1][1]).instruction;
    expect(repair).toMatch(/role=instruction ist eine Anweisung an die Person und bleibt eine/u);
  });

  test('the end date alone is the finding and no hit', async () => {
    const finding =
      'Der bisherige Vertrag endete am 30.09.2026; ein Zeitraum ist Ihnen nicht zugeordnet.';
    const parsed = { draft: [fixture.claim(finding)] };
    llm.generateStructured.mockResolvedValueOnce(safeReview(1));
    await reviewDisclosure(parsed, situation(), { tenantId: fixture.tenantId });
    expect(llm.generateStructured).toHaveBeenCalledTimes(1);
    expect(parsed.draft[0].text).toBe(finding);
  });
});

describe('one repair of the literal hits per letter', () => {
  const caseState = require('../src/case-state');
  const safeReview = (count) => ({
    paragraphs: Array.from({ length: count }, (_value, index) => ({
      index,
      safe: true,
      replacement: '',
      reason: '',
      audience: 'external',
    })),
  });
  const situation = () =>
    caseState.withCaseDisclosure(
      fixture.situation('', { outputKind: 'correspondence' }),
      caseState.keepDisclosure(
        caseState.keepDisclosure(caseState.createCaseState(), { participants: ['Lieferant C'] }),
        { disclosure: { external: true, recipient: 'Lieferant A' } }
      )
    );
  const finding =
    'Der Vertrag mit Lieferant C endete am 30.09., daher kann Ihnen kein Zeitraum zugeordnet werden.';
  const onlyParty = 'Lieferant C war vom 01.01. bis 30.09. beliefert.';

  test('the finding stays, the name becomes its role, the statement about the party goes', async () => {
    const parsed = {
      draft: [
        fixture.claim('Guten Tag Lieferant A,'),
        fixture.claim(finding),
        fixture.claim(onlyParty),
        fixture.claim('Mit freundlichen Grüßen'),
      ],
    };
    llm.generateStructured.mockResolvedValueOnce(safeReview(4)).mockResolvedValueOnce({
      paragraphs: [
        {
          index: 1,
          text: 'Der Vertrag mit dem bisherigen Vertragspartner endete am 30.09., daher kann Ihnen kein Zeitraum zugeordnet werden.',
          drop: false,
        },
        { index: 2, text: '', drop: true },
      ],
    });
    const logger = { info: jest.fn(), warn: jest.fn() };
    await reviewDisclosure(parsed, situation(), { tenantId: fixture.tenantId, logger });
    // One repair call for both hits of the letter.
    expect(llm.generateStructured).toHaveBeenCalledTimes(2);
    const asked = JSON.parse(llm.generateStructured.mock.calls[1][1]);
    expect(asked.paragraphs.map((paragraph) => paragraph.index)).toEqual([1, 2]);
    expect(parsed.draft.map((claim) => claim.text)).toEqual([
      'Guten Tag Lieferant A,',
      'Der Vertrag mit dem bisherigen Vertragspartner endete am 30.09., daher kann Ihnen kein Zeitraum zugeordnet werden.',
      'Mit freundlichen Grüßen',
    ]);
    expect(logger.info).toHaveBeenCalledWith(
      'Workbench disclosure review',
      expect.objectContaining({ hits: 2, repaired: 1, neutral: 1 })
    );
  });

  test('a repair that keeps the name, or rewords the statement about the party, does not stand', async () => {
    const parsed = { draft: [fixture.claim(onlyParty), fixture.claim(finding)] };
    llm.generateStructured.mockResolvedValueOnce(safeReview(2)).mockResolvedValueOnce({
      paragraphs: [
        // The statement about the party reworded with its role is still the restricted content:
        // the model must drop it. Here it keeps a core word, so the boundary still holds.
        {
          index: 0,
          text: 'Der bisherige Lieferant C war vom 01.01. bis 30.09. beliefert.',
          drop: false,
        },
        { index: 1, text: finding, drop: false },
      ],
    });
    await reviewDisclosure(parsed, situation(), { tenantId: fixture.tenantId });
    const letter = parsed.draft.map((claim) => claim.text).join('\n');
    expect(letter).not.toMatch(/Lieferant C/u);
    expect(letter).toMatch(/Der Sachstand ist in Klärung mit beteiligten Stellen\./u);
  });

  test('the repair instruction keeps a finding with the role and drops a bare statement about the party', async () => {
    const parsed = { draft: [fixture.claim(finding)] };
    llm.generateStructured.mockResolvedValueOnce(safeReview(1)).mockResolvedValueOnce({
      paragraphs: [{ index: 0, text: 'x', drop: false }],
    });
    await reviewDisclosure(parsed, situation(), { tenantId: fixture.tenantId });
    const { instruction } = JSON.parse(llm.generateStructured.mock.calls[1][1]);
    expect(instruction).toMatch(/drop=true und text leer, keine Umschreibung derselben Angabe/u);
    expect(instruction).toMatch(/Befund für die Empfängerin .* bleibt er mit der Rolle/u);
    const review = JSON.parse(llm.generateStructured.mock.calls[0][1]).instruction;
    expect(review).toMatch(/ersetze nur die nicht offenzulegende Angabe/u);
    expect(review).not.toMatch(/vollständiger neutraler Ersatz/u);
  });

  test('a failed repair leaves the neutral fallback', async () => {
    const parsed = { draft: [fixture.claim('Guten Tag Lieferant A,'), fixture.claim(finding)] };
    llm.generateStructured
      .mockResolvedValueOnce(safeReview(2))
      .mockRejectedValueOnce(new Error('provider down'));
    await reviewDisclosure(parsed, situation(), { tenantId: fixture.tenantId });
    expect(parsed.draft.map((claim) => claim.text)).toEqual([
      'Guten Tag Lieferant A,',
      'Der Sachstand ist in Klärung mit beteiligten Stellen.',
    ]);
  });
});

test('without a case recipient an analysis turn is not reviewed', async () => {
  const parsed = { interpretation: [fixture.claim('Lieferant B war zugeordnet.')] };
  await reviewDisclosure(parsed, fixture.situation('', { outputKind: 'analysis' }), {
    tenantId: fixture.tenantId,
  });
  expect(llm.generateStructured).not.toHaveBeenCalled();
});

// Gate parity run: the disclosure review ran with its own full budget inside the answer's and
// ran the answer past its deadline, which discarded valid drafts. It gets only the time left;
// when that does not suffice, only the paragraphs with a literal hit change.
describe('the disclosure review within the answer budget', () => {
  const caseState = require('../src/case-state');
  const safeReview = (count) => ({
    paragraphs: Array.from({ length: count }, (_value, index) => ({
      index,
      safe: true,
      replacement: '',
      reason: '',
      audience: 'external',
    })),
  });
  const situation = () =>
    caseState.withCaseDisclosure(
      fixture.situation('', { outputKind: 'correspondence' }),
      caseState.keepDisclosure(
        caseState.keepDisclosure(
          caseState.createCaseState(),
          { participants: [] },
          {
            names: ['Lieferant C GmbH'],
            periods: [{ name: 'Lieferant C GmbH', from: '2026-01-01', to: '2026-09-30' }],
          }
        ),
        { disclosure: { external: true, recipient: 'Lieferant A' } }
      )
    );
  const letter = () => ({
    draft: [
      fixture.claim('Guten Tag Lieferant A,'),
      fixture.claim(
        'Ihre Abmeldung konnte nicht bestätigt werden. Bisher war Lieferant C GmbH zugeordnet.'
      ),
      fixture.claim('Mit freundlichen Grüßen'),
    ],
  });

  test('the review gets the time left in the answer budget, with low thinking', async () => {
    const parsed = letter();
    llm.generateStructured.mockResolvedValueOnce(safeReview(3)).mockResolvedValueOnce({
      paragraphs: [
        { index: 1, text: 'Ihre Abmeldung konnte nicht bestätigt werden.', drop: false },
      ],
    });
    await reviewDisclosure(parsed, situation(), {
      tenantId: fixture.tenantId,
      deadline: performance.now() + 9000,
    });
    const options = llm.generateStructured.mock.calls[0][2];
    expect(options.timeoutMs).toBeLessThanOrEqual(7500);
    expect(options.timeoutMs).toBeGreaterThan(4000);
    expect(options.thinking).toBe('low');
    expect(llm.generateStructured.mock.calls[1][2].timeoutMs).toBeLessThanOrEqual(7500);
  });

  test('with too little time left the literal boundary keeps the letter and drops only the hit sentence', async () => {
    const parsed = letter();
    const logger = { info: jest.fn(), warn: jest.fn() };
    await reviewDisclosure(parsed, situation(), {
      tenantId: fixture.tenantId,
      logger,
      deadline: performance.now() + 2000,
    });
    expect(llm.generateStructured).not.toHaveBeenCalled();
    expect(parsed.draft.map((claim) => claim.text)).toEqual([
      'Guten Tag Lieferant A,',
      'Ihre Abmeldung konnte nicht bestätigt werden.',
      'Mit freundlichen Grüßen',
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      'Workbench disclosure review timeout',
      expect.objectContaining({ hits: 1 })
    );
    expect(logger.info).toHaveBeenCalledWith(
      'Workbench disclosure review',
      expect.objectContaining({ reviewTimeout: 1 })
    );
  });

  test('a review that does not come back in time leaves the draft to the literal boundary', async () => {
    const parsed = letter();
    parsed.draft[1].text = 'Bisher war Lieferant C GmbH zugeordnet, ab dem 1. Januar 2026.';
    llm.generateStructured.mockImplementationOnce(() => new Promise(() => {}));
    const logger = { info: jest.fn(), warn: jest.fn() };
    const started = performance.now();
    await reviewDisclosure(parsed, situation(), {
      tenantId: fixture.tenantId,
      logger,
      deadline: performance.now() + 5600,
    });
    expect(performance.now() - started).toBeLessThan(5600);
    // The paragraph's only sentence named the other party: it goes, the letter frame stays.
    expect(parsed.draft.map((claim) => claim.text)).toEqual([
      'Guten Tag Lieferant A,',
      'Mit freundlichen Grüßen',
    ]);
    expect(parsed.draft.join(' ')).not.toMatch(/in Klärung mit beteiligten Stellen/u);
  }, 10000);

  test('only an instruction sentence with a literal hit is reviewed, the period end included', async () => {
    const parsed = {
      draft: [fixture.claim('Guten Tag Lieferant A,')],
      interpretation: [
        fixture.claim('Prüfe den Vorgang im Abrechnungssystem.'),
        fixture.claim('Teile ihr mit, dass der bisherige Vertrag am 30. September 2026 endete.'),
      ],
    };
    llm.generateStructured.mockResolvedValueOnce(safeReview(2));
    const logger = { info: jest.fn(), warn: jest.fn() };
    await reviewDisclosure(parsed, situation(), { tenantId: fixture.tenantId, logger });
    const asked = JSON.parse(llm.generateStructured.mock.calls[0][1]).paragraphs;
    expect(asked.map((paragraph) => [paragraph.role, paragraph.text])).toEqual([
      ['draft', 'Guten Tag Lieferant A,'],
      ['instruction', 'Teile ihr mit, dass der bisherige Vertrag am 30. September 2026 endete.'],
    ]);
    expect(parsed.interpretation).toHaveLength(2);
    expect(logger.info).toHaveBeenCalledWith(
      'Workbench disclosure review',
      expect.objectContaining({ instructions: 1, reviewTimeout: 0 })
    );
  });

  test('a replacement far longer than its paragraph does not stand', async () => {
    const parsed = letter();
    const long = safeReview(3);
    long.paragraphs[1] = {
      index: 1,
      safe: false,
      replacement: 'Ihre Abmeldung konnte nicht bestätigt werden. '.repeat(40),
      reason: 'Drittstelle',
      audience: 'external',
    };
    const short = safeReview(3);
    short.paragraphs[1] = {
      index: 1,
      safe: false,
      replacement: 'Ihre Abmeldung konnte nicht bestätigt werden.',
      reason: 'Drittstelle',
      audience: 'external',
    };
    llm.generateStructured.mockResolvedValueOnce(long).mockResolvedValueOnce(short);
    await reviewDisclosure(parsed, situation(), { tenantId: fixture.tenantId });
    expect(llm.generateStructured).toHaveBeenCalledTimes(2);
    expect(JSON.parse(llm.generateStructured.mock.calls[0][1]).instruction).toMatch(
      /höchstens so lang wie sein Absatz/u
    );
    expect(parsed.draft[1].text).toBe('Ihre Abmeldung konnte nicht bestätigt werden.');
  });

  test('the review reads each case source clipped', async () => {
    const parsed = letter();
    llm.generateStructured.mockResolvedValueOnce(safeReview(3)).mockResolvedValueOnce({
      paragraphs: [
        { index: 1, text: 'Ihre Abmeldung konnte nicht bestätigt werden.', drop: false },
      ],
    });
    const logger = { info: jest.fn(), warn: jest.fn() };
    await reviewDisclosure(parsed, situation(), {
      tenantId: fixture.tenantId,
      logger,
      evidence: [
        { evidenceId: 'e1', source: 'case-document', value: 'Zeile ohne Belang. '.repeat(600) },
      ],
    });
    const asked = JSON.parse(llm.generateStructured.mock.calls[0][1]);
    expect(asked.evidence[0].value.length).toBeLessThanOrEqual(2000);
    expect(logger.info).toHaveBeenCalledWith(
      'Workbench disclosure review',
      expect.objectContaining({ inputChars: expect.any(Number) })
    );
  });
});

test('the reply a case owes reaches the understanding as a given fact (gate G1 T8)', async () => {
  const { owedReply } = require('../src/case-state');
  const message = fixture.scenarios[2].turns[0].message;
  llm.generateStructured.mockReset();
  llm.generateStructured.mockResolvedValue(fixture.situation(message));
  const to = 'Synthetischer Lieferant';
  const state = { disclosure: { recipient: to, restricted: ['Synthetischer Altlieferant'] } };
  await understand({ message, tenantId: fixture.tenantId, owedReply: owedReply(state) });
  const prompt = JSON.parse(llm.generateStructured.mock.calls.at(-1)[1]);
  expect(prompt.owedReply.to).toBe(to);
  expect(prompt.owedReply.instruction).toContain('draftRequested=true');
  // The restricted parties stay out: only the recipient is the given fact.
  expect(JSON.stringify(prompt.owedReply)).not.toContain('Altlieferant');
  // Without a recipient the prompt carries no such fact.
  await understand({ message, tenantId: fixture.tenantId, owedReply: owedReply({}) });
  expect(JSON.parse(llm.generateStructured.mock.calls.at(-1)[1]).owedReply).toBeUndefined();
  expect(owedReply(null)).toBe('');
});
