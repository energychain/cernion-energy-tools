'use strict';

jest.mock('../src/llm-client', () => ({ generateText: jest.fn(), generateStructured: jest.fn() }));
const llm = require('../src/llm-client');
const { answer } = require('../src/workbench-understanding');
const { freeAnswerEnabled, freeAnswerPrompt, paragraphs } = require('../src/workbench-free-answer');

const situation = {
  concern: 'Fehlende fachliche Rückmeldung zu einem Vorgang',
  situation: 'Transportquittung liegt vor, fachliche Rückmeldung nicht gefunden.',
  participants: [],
  identifiers: [],
  deadlines: [],
  hypotheses: [],
  retrievalTerms: ['Rückmeldung'],
  missingInformation: [],
  requestedAction: { description: '', draftRequested: false, externalEffect: false },
  turnKind: 'work',
  conversationShape: 'task',
};
const evidence = [
  {
    evidenceId: 'E1',
    source: 'Prozessbeschreibung',
    retrievalSource: 'knowledge-gateway',
    value: 'Transportquittung und fachliche Rückmeldung sind getrennte Belegarten.',
    metadata: { sourceId: 'doc_1', sectionId: 'Belegarten' },
  },
];
const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
  jest.clearAllMocks();
});

test('the switch enables all tenants or listed ones only', () => {
  expect(freeAnswerEnabled('t', {})).toBe(false);
  expect(freeAnswerEnabled('t', { WORKBENCH_FREE_ANSWER: 'all' })).toBe(true);
  expect(freeAnswerEnabled('t', { WORKBENCH_FREE_ANSWER: 'a, t' })).toBe(true);
  expect(freeAnswerEnabled('t', { WORKBENCH_FREE_ANSWER: 'a' })).toBe(false);
});

test('a free answer reads receipts by direction and corrects an earlier recommendation aloud', () => {
  const { instruction } = JSON.parse(freeAnswerPrompt({ message: 'x' }));
  expect(instruction).toContain('Richtung (Eingang oder Ausgang)');
  expect(instruction).toContain('Meine Empfehlung von vorhin trägt nicht');
});

test('headings stay with the block that follows them', () => {
  expect(paragraphs('## Lage\n\nText eins.\n\nText zwei.')).toEqual([
    '## Lage\n\nText eins.',
    'Text zwei.',
  ]);
});

test('a free answer is annotated and then runs through the same checks', async () => {
  process.env.WORKBENCH_FREE_ANSWER = 'all';
  llm.generateText.mockResolvedValue(
    [
      'Belegt ist nur der technische Eingang; eine fachliche Rückmeldung fehlt bisher.',
      'Die Transportquittung ersetzt die fachliche Rückmeldung nicht, beide sind getrennte Belegarten.',
      'Ich habe die Rückmeldung bereits beim Gegenüber nachgefordert.',
      'Prüfe als Nächstes die Suche mit der exakten Referenz, weil ein Treffer dort die Lücke schließt.',
      'Liegt dir die Originalnachricht als Datei vor?',
    ].join('\n\n')
  );
  llm.generateStructured.mockImplementation(async (schema, raw) => {
    const input = JSON.parse(raw);
    expect(input.instruction).toMatch(/Kennzeichne jeden Absatz/u);
    return {
      paragraphs: [
        {
          index: 0,
          kind: 'statement',
          origin: 'input',
          evidenceIds: [],
          ruleClaim: false,
          completedAction: false,
          specific: false,
        },
        {
          index: 1,
          kind: 'statement',
          origin: 'evidence',
          evidenceIds: ['E1'],
          ruleClaim: true,
          completedAction: false,
          specific: false,
        },
        {
          index: 2,
          kind: 'statement',
          origin: 'model',
          evidenceIds: [],
          ruleClaim: false,
          completedAction: true,
          specific: false,
        },
        {
          index: 3,
          kind: 'step',
          origin: 'model',
          evidenceIds: [],
          ruleClaim: false,
          completedAction: false,
          specific: false,
        },
        {
          index: 4,
          kind: 'question',
          origin: 'model',
          evidenceIds: [],
          ruleClaim: false,
          completedAction: false,
          specific: false,
        },
      ],
    };
  });
  const result = await answer({
    situation,
    retrieval: { evidence },
    message: 'Was ist belegt und was fehlt?',
    tenantId: 't',
    conversation: [{ role: 'user', content: 'Die Rückmeldung fehlt.' }],
  });
  const prompt = JSON.parse(llm.generateText.mock.calls[0][0]);
  expect(prompt.instruction).toMatch(/direkten Antwort/u);
  expect(prompt.conversation).toEqual([{ role: 'user', text: 'Die Rückmeldung fehlt.' }]);
  expect(llm.generateText.mock.calls[0][1].responseMimeType).toBe('text/plain');
  expect(result.responseText).toContain('Belegt ist nur der technische Eingang');
  expect(result.responseText).toContain('getrennte Belegarten');
  expect(result.responseText).toContain('Prüfe als Nächstes');
  // The check removes the invented completed action; the follow-up question is kept.
  expect(result.responseText).not.toContain('bereits beim Gegenüber nachgefordert');
  expect(result.responseText).toContain('Liegt dir die Originalnachricht als Datei vor?');
  expect(result.answerStatus).not.toBe('fallback');
});

test('a reported or sourced past action is kept; only an own claim of execution is removed', async () => {
  process.env.WORKBENCH_FREE_ANSWER = 'all';
  llm.generateText.mockResolvedValue(
    [
      'Wie du berichtet hast, wurde Archiv B für den exakten Suchwert ohne Treffer geprüft.',
      'Laut Quelle wurde die Transportquittung angenommen; eine fachliche Rückmeldung ist getrennt davon.',
      'Ich habe den Vorgang bereits auf beantwortet gesetzt.',
      'Prüfe als Nächstes die übrigen Suchräume, weil der Negativbefund nur für Archiv B gilt.',
    ].join('\n\n')
  );
  const row = (index, kind, origin, extra = {}) => ({
    index,
    kind,
    origin,
    evidenceIds: [],
    ruleClaim: false,
    completedAction: index < 3,
    specific: false,
    ...extra,
  });
  llm.generateStructured.mockResolvedValue({
    paragraphs: [
      row(0, 'statement', 'input', {
        inputQuote: 'Archiv B wurde für den exakten Suchwert geprüft',
      }),
      row(1, 'statement', 'evidence', { evidenceIds: ['E1'] }),
      // An own claim of execution mislabelled as a report, without the person's words.
      row(2, 'statement', 'input'),
      row(3, 'step', 'model'),
    ],
  });
  const result = await answer({
    situation,
    retrieval: { evidence },
    message:
      'Archiv B wurde für den exakten Suchwert geprüft; kein Treffer. Aktualisiere den Befund.',
    tenantId: 't',
  });
  expect(result.responseText).toContain('Wie du berichtet hast, wurde Archiv B');
  expect(result.responseText).toContain('Transportquittung angenommen');
  expect(result.responseText).not.toContain('bereits auf beantwortet gesetzt');
  expect(result.responseText).toContain('Prüfe als Nächstes');
});

test('a requested draft keeps the structured path', async () => {
  process.env.WORKBENCH_FREE_ANSWER = 'all';
  llm.generateText.mockResolvedValue(
    JSON.stringify({
      expectation: [],
      nextSteps: [],
      interpretation: [],
      assumptions: [],
      draft: [],
    })
  );
  await answer({
    situation: {
      ...situation,
      requestedAction: {
        description: 'Antwort schreiben',
        draftRequested: true,
        externalEffect: false,
      },
    },
    retrieval: { evidence },
    message: 'Schreib mir bitte den Entwurf.',
    tenantId: 't',
  });
  const prompt = JSON.parse(llm.generateText.mock.calls[0][0]);
  expect(prompt.instruction).not.toMatch(/Kennzeichne jeden Absatz/u);
  expect(llm.generateText.mock.calls[0][1].responseMimeType).toBe('application/json');
});

test('a reply to an outside party keeps the structured path even without a due draft', async () => {
  process.env.WORKBENCH_FREE_ANSWER = 'all';
  llm.generateText.mockResolvedValue(
    JSON.stringify({
      expectation: [],
      nextSteps: [],
      interpretation: [],
      assumptions: [],
      draft: [],
    })
  );
  for (const variant of [
    { outputKind: 'correspondence' },
    { disclosure: { external: true, recipient: 'Lieferant A', restricted: [] } },
  ]) {
    llm.generateText.mockClear();
    await answer({
      situation: { ...situation, ...variant },
      retrieval: { evidence },
      message: 'Was soll ich dem Lieferanten antworten?',
      tenantId: 't',
    }).catch(() => null);
    const prompt = JSON.parse(llm.generateText.mock.calls[0][0]);
    expect(prompt.instruction).not.toMatch(/Kennzeichne jeden Absatz/u);
    expect(llm.generateText.mock.calls[0][1].responseMimeType).toBe('application/json');
  }
});

test('a code fence around the whole answer is dropped', () => {
  expect(paragraphs('```markdown\nErster Absatz.\n\nZweiter Absatz.\n```')).toEqual([
    'Erster Absatz.',
    'Zweiter Absatz.',
  ]);
});

test('a free answer that fails the checks is repaired on the structured path', async () => {
  process.env.WORKBENCH_FREE_ANSWER = 'all';
  llm.generateText
    .mockResolvedValueOnce('Ich habe das bereits beim Gegenüber erledigt.')
    .mockResolvedValueOnce(
      JSON.stringify({
        interpretation: [
          {
            text: 'Belegt ist der technische Eingang; die fachliche Rückmeldung fehlt.',
            origin: 'model',
            supported: 'model',
            completedAction: false,
            specific: false,
            evidenceIds: [],
          },
        ],
        expectation: [],
        nextSteps: [],
      })
    );
  llm.generateStructured.mockResolvedValue({
    paragraphs: [
      {
        index: 0,
        kind: 'statement',
        origin: 'model',
        evidenceIds: [],
        ruleClaim: false,
        completedAction: true,
        specific: false,
      },
    ],
  });
  const result = await answer({
    situation,
    retrieval: { evidence },
    message: 'Was ist belegt?',
    tenantId: 't',
  });
  expect(llm.generateText).toHaveBeenCalledTimes(2);
  expect(llm.generateText.mock.calls[1][1].responseMimeType).toBe('application/json');
  expect(result.responseText).toContain('fachliche Rückmeldung fehlt');
});

const parkNote = {
  requested: true,
  basis: 'übergabefähige Parknotiz mit Anlass, gesichertem Stand und offenen Punkten',
  kind: 'internal',
  parts: [
    {
      title: 'Parknotiz',
      audience: 'internal',
      letter: false,
      sections: ['Anlass', 'Gesicherter Stand', 'Offene Punkte'],
      columns: [],
      layout: 'sections',
      sectionsExplicit: true,
    },
  ],
  subjects: [],
  constraints: [],
  forbiddenTerms: [],
};
const annotateAll = async (schema, raw) => {
  const input = JSON.parse(raw);
  return {
    paragraphs: input.paragraphs.map(({ index }) => ({
      index,
      kind: 'statement',
      origin: 'input',
      evidenceIds: [],
      ruleClaim: false,
      completedAction: false,
      specific: false,
    })),
  };
};

test('an ordered internal deliverable is written as Markdown and passes the artifact checks', async () => {
  process.env.WORKBENCH_FREE_ANSWER = 'all';
  llm.generateText.mockResolvedValue(
    [
      '# Parknotiz',
      '## Anlass\n\nFür den Zielvorgang fehlt die fachliche Rückmeldung.',
      '## Gesicherter Stand\n\nNur die Transportquittung liegt vor; der Scan gehört zum Vergleichsvorgang.',
      '## Offene Punkte\n\nDie fachliche Rückmeldung ist weiterhin offen.',
    ].join('\n\n')
  );
  llm.generateStructured.mockImplementation(annotateAll);
  const result = await answer({
    situation: { ...situation, requestedOutput: parkNote },
    retrieval: { evidence },
    message: `Parke den Vorgang. Ich brauche eine ${parkNote.basis}.`,
    tenantId: 't',
  });
  expect(llm.generateText).toHaveBeenCalledTimes(1);
  const prompt = JSON.parse(llm.generateText.mock.calls[0][0]);
  expect(prompt.deliverable).toEqual(parkNote.parts);
  expect(llm.generateText.mock.calls[0][1].responseMimeType).toBe('text/plain');
  expect(result.answerStatus).not.toBe('fallback');
  for (const heading of ['## Anlass', '## Gesicherter Stand', '## Offene Punkte'])
    expect(result.responseText).toContain(heading);
  expect(result.responseText).toContain('der Scan gehört zum Vergleichsvorgang');
  expect(result.responseText).not.toContain('# Parknotiz\n\n# Parknotiz');
});

test('a free deliverable that misses only the ordered form is given as written, without repairs', async () => {
  process.env.WORKBENCH_FREE_ANSWER = 'all';
  llm.generateText.mockResolvedValue(
    [
      '## Anlass\n\nFür den Zielvorgang fehlt die fachliche Rückmeldung.',
      '## Stand\n\nNur die Transportquittung liegt vor.',
    ].join('\n\n')
  );
  llm.generateStructured.mockImplementation(annotateAll);
  const result = await answer({
    situation: { ...situation, requestedOutput: parkNote },
    retrieval: { evidence },
    message: `Parke den Vorgang. Ich brauche eine ${parkNote.basis}.`,
    tenantId: 't',
  });
  expect(llm.generateText).toHaveBeenCalledTimes(1);
  expect(result.answerStatus).not.toBe('fallback');
  expect(result.responseText).toContain('Nur die Transportquittung liegt vor.');
});

test('correspondence keeps the structured path', () => {
  const { freeDeliverable } = require('../src/workbench-free-answer');
  expect(freeDeliverable(parkNote)).toBe(true);
  expect(freeDeliverable({ ...parkNote, kind: 'correspondence' })).toBe(false);
  expect(
    freeDeliverable({ ...parkNote, parts: [{ ...parkNote.parts[0], audience: 'external' }] })
  ).toBe(false);
  expect(freeDeliverable({ ...parkNote, requested: false })).toBe(false);
});

test('several ordered parts are split at their part headings', () => {
  const { deliverableBlocks } = require('../src/workbench-free-answer');
  const request = { parts: [{ title: 'Kurzfassung' }, { title: 'Langfassung' }] };
  expect(
    deliverableBlocks('# Kurzfassung\n\nA.\n\n# Langfassung\n\n## Teil\n\nB.\n\nC.', request)
  ).toEqual([
    { title: 'Kurzfassung', blocks: ['A.'] },
    { title: 'Langfassung', blocks: ['## Teil\n\nB.', 'C.'] },
  ]);
});

test('a filtered paragraph is removed from a free deliverable; the rest is given without repairs', async () => {
  process.env.WORKBENCH_FREE_ANSWER = 'all';
  llm.generateText.mockResolvedValue(
    [
      '## Anlass\n\nFür den Zielvorgang fehlt die fachliche Rückmeldung.',
      '## Gesicherter Stand\n\nNur die Transportquittung liegt vor.',
      'Ich habe den Vorgang bereits im Bestand geschlossen.',
      '## Offene Punkte\n\nDie fachliche Rückmeldung ist weiterhin offen.',
    ].join('\n\n')
  );
  llm.generateStructured.mockImplementation(async (schema, raw) => {
    const input = JSON.parse(raw);
    return {
      paragraphs: input.paragraphs.map(({ index, text }) => ({
        index,
        kind: 'statement',
        origin: 'input',
        evidenceIds: [],
        ruleClaim: false,
        completedAction: /bereits/u.test(text),
        specific: false,
      })),
    };
  });
  const result = await answer({
    situation: { ...situation, requestedOutput: parkNote },
    retrieval: { evidence },
    message: `Parke den Vorgang. Ich brauche eine ${parkNote.basis}.`,
    tenantId: 't',
  });
  expect(llm.generateText).toHaveBeenCalledTimes(1);
  expect(result.answerStatus).not.toBe('fallback');
  expect(result.responseText).toContain('Nur die Transportquittung liegt vor.');
  expect(result.responseText).toContain('Die fachliche Rückmeldung ist weiterhin offen.');
  expect(result.responseText).not.toContain('bereits im Bestand geschlossen');
});

test('when the checks remove too much of a free deliverable, it is written once more freely with the reasons', async () => {
  process.env.WORKBENCH_FREE_ANSWER = 'all';
  llm.generateText
    .mockResolvedValueOnce(
      [
        '## Anlass\n\nFür den Zielvorgang fehlt die fachliche Rückmeldung.',
        'Ich habe den Vorgang bereits geschlossen.',
        'Die Antwort wurde bereits versendet.',
        'Der Bestand wurde bereits geändert.',
      ].join('\n\n')
    )
    .mockResolvedValueOnce(
      [
        '## Anlass\n\nFür den Zielvorgang fehlt die fachliche Rückmeldung.',
        '## Gesicherter Stand\n\nNur die Transportquittung liegt vor.',
        '## Offene Punkte\n\nDie fachliche Rückmeldung ist weiterhin offen.',
      ].join('\n\n')
    );
  llm.generateStructured.mockImplementation(async (schema, raw) => {
    const input = JSON.parse(raw);
    return {
      paragraphs: input.paragraphs.map(({ index, text }) => ({
        index,
        kind: 'statement',
        origin: 'input',
        evidenceIds: [],
        ruleClaim: false,
        completedAction: /bereits/u.test(text),
        specific: false,
      })),
    };
  });
  const result = await answer({
    situation: { ...situation, requestedOutput: parkNote },
    retrieval: { evidence },
    message: `Parke den Vorgang. Ich brauche eine ${parkNote.basis}.`,
    tenantId: 't',
  });
  expect(llm.generateText).toHaveBeenCalledTimes(2);
  const second = llm.generateText.mock.calls[1];
  expect(second[1].responseMimeType).toBe('text/plain');
  expect(JSON.parse(second[0]).repairInstruction).toBeTruthy();
  expect(result.answerStatus).not.toBe('fallback');
  expect(result.responseText).toContain('Nur die Transportquittung liegt vor.');
  expect(result.responseText).not.toContain('bereits');
});

test('a second free attempt that the checks empty again is not given as the deliverable', async () => {
  process.env.WORKBENCH_FREE_ANSWER = 'all';
  const gutted = [
    '## Hypothesen',
    'Ich habe den Vorgang bereits geschlossen.',
    'Die Antwort wurde bereits versendet.',
    'Der Bestand wurde bereits geändert.',
  ].join('\n\n');
  llm.generateText.mockResolvedValue(gutted);
  llm.generateStructured.mockImplementation(async (schema, raw) => {
    const input = JSON.parse(raw);
    return {
      paragraphs: input.paragraphs.map(({ index, text }) => ({
        index,
        kind: 'statement',
        origin: 'input',
        evidenceIds: [],
        ruleClaim: false,
        completedAction: /bereits/u.test(text),
        specific: false,
      })),
    };
  });
  const logger = { info: jest.fn(), warn: jest.fn() };
  const result = await answer({
    situation: { ...situation, requestedOutput: parkNote },
    retrieval: { evidence },
    message: `Parke den Vorgang. Ich brauche eine ${parkNote.basis}.`,
    tenantId: 't',
    logger,
  });
  // Two free attempts, then the structured repair path (here without a valid answer).
  expect(llm.generateText.mock.calls[0][1].responseMimeType).toBe('text/plain');
  expect(llm.generateText.mock.calls[1][1].responseMimeType).toBe('text/plain');
  expect(llm.generateText.mock.calls.length).toBeGreaterThan(2);
  expect(result.responseText.trim()).not.toBe('## Hypothesen');
  const rejected = logger.info.mock.calls.find(([message]) =>
    String(message).includes('Free deliverable rejected')
  );
  expect(rejected[1].filters['draft:completed_action']).toBeGreaterThan(0);
});

test('rule lines are no paragraphs; evidence ids stay only on evidence-based paragraphs', async () => {
  const { annotateFreeAnswer } = require('../src/workbench-free-answer');
  expect(paragraphs('## Lage\n\nText eins.\n\n---\n\nText zwei.\n\n***')).toEqual([
    '## Lage\n\nText eins.',
    'Text zwei.',
  ]);
  const client = {
    generateStructured: jest.fn(async (_schema, raw) => {
      const input = JSON.parse(raw);
      expect(input.instruction).toMatch(/was die Person oder eine Quelle über bereits Erledigtes/u);
      return {
        paragraphs: [
          {
            index: 0,
            kind: 'statement',
            origin: 'input',
            evidenceIds: ['E1'],
            ruleClaim: false,
            completedAction: false,
            specific: false,
          },
          {
            index: 1,
            kind: 'statement',
            origin: 'evidence',
            evidenceIds: ['E1'],
            ruleClaim: false,
            completedAction: false,
            specific: false,
          },
        ],
      };
    }),
  };
  const result = await annotateFreeAnswer(
    'Laut deiner Rückmeldung hat der Fachbereich bestätigt.\n\nDas Archiv zeigt die Quittung.',
    { evidence, llm: client }
  );
  expect(result.interpretation.map((claim) => [claim.origin, claim.evidenceIds])).toEqual([
    ['input', []],
    ['evidence', ['E1']],
  ]);
});

test('a paragraph labelled as a question stays in the answer unless it asks something', async () => {
  const { annotateFreeAnswer } = require('../src/workbench-free-answer');
  const row = (index) => ({
    index,
    kind: 'question',
    origin: 'model',
    evidenceIds: [],
    ruleClaim: false,
    completedAction: false,
    specific: false,
  });
  const client = { generateStructured: jest.fn(async () => ({ paragraphs: [row(0), row(1)] })) };
  const result = await annotateFreeAnswer(
    '### Hypothesen\n* Der Bezug R-17? gehört vermutlich zu R-17A; es fehlt die Bestätigung.\n\nWelche Quelle ist maßgeblich?',
    { evidence, llm: client }
  );
  expect(result.interpretation.map((claim) => claim.text)).toEqual([
    '### Hypothesen\n* Der Bezug R-17? gehört vermutlich zu R-17A; es fehlt die Bestätigung.',
  ]);
  expect(result.questions).toEqual(['Welche Quelle ist maßgeblich?']);
});

test('answers stay short with the next step in front; context from the application is fetched first', () => {
  const { BRIEF_ANSWER_RULE } = require('../src/workbench-free-answer');
  const { instruction } = JSON.parse(freeAnswerPrompt({ message: 'x' }));
  expect(instruction).toContain(BRIEF_ANSWER_RULE);
  expect(BRIEF_ANSWER_RULE).toContain('höchstens etwa 120 Wörter');
  expect(BRIEF_ANSWER_RULE).toContain('über den Companion');
  expect(BRIEF_ANSWER_RULE).toContain('Bildschirmfoto oder Datei');
  expect(instruction).not.toContain('nenne Grenzen und offene Punkte');
});
