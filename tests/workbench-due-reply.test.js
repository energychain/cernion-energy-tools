'use strict';
// K2/K3 (practice test, bilateral clarification): a reply the case owes its counterpart is drafted
// when the person asks in a later turn how or what to answer, until a draft has been delivered.
jest.mock('../src/llm-client', () => ({ generateText: jest.fn(), generateStructured: jest.fn() }));
const llm = require('../src/llm-client');
const { answer, dueReplyDraft } = require('../src/workbench-understanding');

const claim = (text, extra = {}) => ({
  text,
  origin: 'model',
  supported: 'model',
  specific: false,
  completedAction: false,
  evidenceIds: [],
  ...extra,
});
const dueSituation = (overrides = {}) => ({
  concern: 'Ein Marktpartner verlangt eine Antwort auf eine Klärungsanfrage.',
  situation: '',
  participants: ['Synthetischer Netzbetreiber', 'Synthetischer Lieferant'],
  identifiers: [],
  deadlines: [],
  hypotheses: [],
  missingInformation: [],
  requestedAction: {
    description: 'Klärungsanfrage beantworten',
    draftRequested: true,
    externalEffect: false,
  },
  turnKind: 'work',
  followupKind: 'next_step',
  outputKind: 'correspondence',
  retrievalTerms: [],
  conversationShape: 'task',
  ...overrides,
});
const reply = {
  interpretation: [claim('Die Antwort hängt vom Grund der Ablehnung ab.')],
  expectation: [],
  nextSteps: [
    claim('Prüfe in der Vorgangsansicht den Ablehnungsgrund der synthetischen Meldung.'),
    claim('Danach die passende Variante durch die zuständige Funktion freigeben und versenden.'),
  ],
  draft: [
    claim(
      'Guten Tag, die Abmeldung wurde abgelehnt, weil keine Zuordnung bestand. Freundliche Grüße',
      {
        condition: 'die Prüfung keine Zuordnung zeigt',
      }
    ),
    claim('Guten Tag, wir bestätigen die Abmeldung zum genannten Termin. Freundliche Grüße', {
      condition: 'die Prüfung eine Zuordnung zeigt',
    }),
  ],
};
// A reply to the counterpart passes the disclosure review; here it releases every paragraph.
const releaseAll = (_schema, prompt) => ({
  paragraphs: JSON.parse(prompt).paragraphs.map(({ index }) => ({
    index,
    safe: true,
    replacement: '',
    reason: '',
  })),
});
beforeEach(() => {
  jest.resetAllMocks();
  llm.generateStructured.mockImplementation(releaseAll);
});

test('a due reply is drafted on "what do I answer?" in a later turn, with conditional variants', async () => {
  llm.generateText.mockResolvedValue(JSON.stringify(reply));
  const result = await answer({
    situation: dueSituation(),
    message: 'Was soll ich nun antworten?',
    followup: true,
    nextStepOnly: true,
    retrieval: { evidence: [] },
    tenantId: 'synthetic',
  });
  const prompt = JSON.parse(llm.generateText.mock.calls[0][0]);
  expect(prompt.turnInstruction).toContain('vollständigen Antwortentwurf an das Gegenüber');
  expect(prompt.turnInstruction).toContain('Weg zum Abschluss');
  // Each variant tells the counterparty a result and gives its reasons from the case documents.
  expect(prompt.turnInstruction).toContain(
    'begründet es mit den belegten Angaben aus den Fallunterlagen'
  );
  expect(prompt.turnInstruction).toContain('Zwischenbescheid ohne Ergebnis');
  // Colleague tone: result first, plain sentences, no question echo, no talk about sources.
  expect(prompt.instruction).toContain('Ton (bester Kollege)');
  expect(prompt.instruction).toContain('Zuerst das Ergebnis oder deine Einschätzung in einem Satz');
  expect(prompt.instruction).toContain('Wiederhole die Frage nicht');
  expect(prompt.instruction).not.toContain('– sonst sag Bescheid');
  expect(prompt.nextStepInstruction).toBe('');
  expect(result.draft).toContain('keine Zuordnung bestand');
  expect(result.draft).toContain('bestätigen die Abmeldung');
  expect(result.responseText).toContain('Entwurf:');
});

test('once a draft was delivered, a next-step question stays short', async () => {
  llm.generateText.mockResolvedValue(JSON.stringify({ ...reply, draft: [] }));
  const result = await answer({
    situation: dueSituation(),
    message: 'Und jetzt?',
    followup: true,
    nextStepOnly: true,
    previousDraft: 'Guten Tag, wir bestätigen die Abmeldung.',
    retrieval: { evidence: [] },
    tenantId: 'synthetic',
  });
  const prompt = JSON.parse(llm.generateText.mock.calls[0][0]);
  expect(prompt.nextStepInstruction).toContain('draft muss [] bleiben');
  expect(result.draft).toBe('');
});

test.each([
  ['analysis', { outputKind: 'analysis' }],
  ['a conversation with someone present', { responseMode: 'conversation' }],
  ['filing', { conversationShape: 'filing' }],
  ['no reply due', { requestedAction: { description: 'x', draftRequested: false } }],
  ['a review', { turnKind: 'review' }],
])('no due reply draft for %s', (_label, overrides) => {
  expect(dueReplyDraft(dueSituation(overrides))).toBe(false);
});

test('the due reply reading is the understanding’s, not the wording of the question', () => {
  expect(dueReplyDraft(dueSituation())).toBe(true);
  expect(dueReplyDraft(dueSituation(), 'bereits geliefert')).toBe(false);
});

// Practice replay 3: in a running case the understanding read "Was soll ich nun antworten?" as a
// knowledge question; the running case keeps the due reply.
test('in a running work case a question what to answer gets the draft even when read as knowledge', async () => {
  llm.generateText.mockResolvedValue(JSON.stringify(reply));
  const result = await answer({
    situation: dueSituation({
      turnKind: 'knowledge',
      conversationShape: 'knowledge',
      requestedAction: { description: '', draftRequested: false, externalEffect: false },
    }),
    message: 'Was soll ich nun antworten?',
    followup: true,
    nextStepOnly: true,
    caseView: { workIntent: { task: 'Klärungsanfrage beantworten' } },
    retrieval: { evidence: [] },
    tenantId: 'synthetic',
  });
  const prompt = JSON.parse(llm.generateText.mock.calls[0][0]);
  expect(prompt.turnInstruction).toContain('vollständigen Antwortentwurf an das Gegenüber');
  expect(result.draft).toContain('bestätigen die Abmeldung');
});

test('without a running case a knowledge reading stays without draft', () => {
  const knowledge = dueSituation({ turnKind: 'knowledge', conversationShape: 'knowledge' });
  expect(dueReplyDraft(knowledge)).toBe(false);
  expect(dueReplyDraft(knowledge, '', { workCase: true })).toBe(true);
  expect(dueReplyDraft({ ...knowledge, turnKind: 'review' }, '', { workCase: true })).toBe(false);
  expect(dueReplyDraft({ ...knowledge, outputKind: 'analysis' }, '', { workCase: true })).toBe(
    false
  );
});

// Gate G1 T8 after #453: the checks removed the one-line classification (a completed action) and
// the whole reply, draft included, fell back.
test('a due reply whose classification the checks removed keeps its draft', async () => {
  llm.generateText.mockResolvedValue(
    JSON.stringify({
      ...reply,
      interpretation: [claim('Die Abmeldung wurde verworfen.', { completedAction: true })],
    })
  );
  const result = await answer({
    situation: dueSituation(),
    message: 'Was soll ich nun antworten?',
    followup: true,
    nextStepOnly: true,
    retrieval: { evidence: [] },
    tenantId: 'synthetic',
  });
  expect(result.answerStatus).not.toBe('fallback');
  expect(result.draft).toContain('keine Zuordnung bestand');
});

// Gate G1 T8 / G3 T4: the reply the case owes is the understanding's reading of the work
// (correspondence, nobody present), not of the conversation's form.
test('a reply owed gets its draft whatever form of conversation the turn was read as', () => {
  expect(dueReplyDraft(dueSituation({ conversationShape: 'assistance' }))).toBe(true);
  expect(
    dueReplyDraft(dueSituation({ conversationShape: 'assistance', responseMode: 'conversation' }))
  ).toBe(false);
  expect(
    dueReplyDraft(
      dueSituation({
        turnKind: 'knowledge',
        conversationShape: 'orientation',
        requestedAction: { description: '', draftRequested: false, externalEffect: false },
      }),
      '',
      { workCase: true }
    )
  ).toBe(true);
});

// Gate parity run: the disclosure review of the answer runs within the answer's budget.
test('the disclosure review of a due reply gets the time left in the answer budget', async () => {
  const previous = process.env.WORKBENCH_LLM_TIMEOUT_MS;
  process.env.WORKBENCH_LLM_TIMEOUT_MS = '30000';
  try {
    llm.generateText.mockResolvedValue(JSON.stringify(reply));
    llm.generateStructured.mockImplementation(releaseAll);
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const result = await answer({
      situation: dueSituation({
        disclosure: { external: true, recipient: 'Synthetischer Lieferant', restricted: [] },
      }),
      message: 'Was soll ich nun antworten?',
      followup: true,
      retrieval: { evidence: [] },
      tenantId: 'synthetic',
      logger,
    });
    const reviewCall = llm.generateStructured.mock.calls.find(([, prompt]) =>
      String(JSON.parse(prompt).instruction || '').startsWith('Bestimme NACH Erstellung')
    );
    expect(reviewCall).toBeDefined();
    expect(reviewCall[2].timeoutMs).toBeLessThanOrEqual(30000 - 1500);
    expect(reviewCall[2].thinking).toBe('minimal');
    expect(result.draft).toContain('bestätigen die Abmeldung');
    expect(logger.info).toHaveBeenCalledWith(
      'Workbench draft decision',
      expect.objectContaining({ dueReply: true, outputKind: 'correspondence' })
    );
  } finally {
    if (previous === undefined) delete process.env.WORKBENCH_LLM_TIMEOUT_MS;
    else process.env.WORKBENCH_LLM_TIMEOUT_MS = previous;
  }
});
