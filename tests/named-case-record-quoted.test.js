'use strict';

// COR-004 chat-notes29 (synthetic): asked for the notes and original references of a case named
// by its number, the answer announced them "im Wortlaut" and then showed only its limits
// paragraph. The verbatim notes and references were removed as copies of the evidence, and CET's
// own earlier answer to the same request (itself without notes) came first in the evidence.

jest.mock('../src/llm-client', () => ({ generateText: jest.fn(), generateStructured: jest.fn() }));
const llm = require('../src/llm-client');
const { answer } = require('../src/workbench-understanding');
const { filterAnswer } = require('../src/workbench-answer-filter');
const { prepareAnswerEvidence } = require('../src/workbench-answer-evidence');
const { caseRecord, renderCaseMemory } = require('../src/workbench-case-search');
const { createCaseState } = require('../src/case-state');

const NOTE_1 =
  'Klärung zur Vorgangsnummer SYN-VG-1. Der Lieferant SYN-L-1 reklamiert den Betrag der Rechnung SYN-RE-1. Aufgabe: Betrag gegen den Lieferschein SYN-LS-1 prüfen.';
const NOTE_2 =
  'Der Lieferant hat telefonisch bestätigt, dass Betrag und Gutschrift zusammenhängen.';
const SUBJECT =
  'Klärung zur Vorgangsnummer SYN-VG-1 bezüglich der Reklamation des Betrags der Rechnung SYN-RE-1 durch den Lieferanten SYN-L-1 und Prüfung gegen den Lieferschein SYN-LS-1.';

function caseHit(displayRef = 'F-9') {
  const state = {
    ...createCaseState(),
    evidence: [
      { id: 'E1', kind: 'user_reported', source: 'message', content: NOTE_1, turn: 1 },
      {
        id: 'E2',
        kind: 'user_reported',
        source: 'message',
        content: NOTE_2,
        turn: 2,
        copiedFrom: { case: 'F-10' },
      },
      {
        id: 'E3',
        kind: 'source_observed',
        source: 'workbench.turnMemory',
        content: 'Zuständig ist laut Organisationsmodell die Abrechnung.',
        turn: 3,
      },
    ],
    nextActions: [{ actionId: 'A1', action: 'Lieferschein SYN-LS-1 anfordern', updatedAtTurn: 3 }],
  };
  const record = caseRecord(state);
  return {
    source: 'cases',
    retrievalSource: 'cases',
    value: renderCaseMemory({ memory: { topic: SUBJECT }, record }, displayRef),
    metadata: { name: `Fall ${displayRef}`, displayRef, caseRecord: record },
  };
}

// CET's own earlier answer to the same request, which had lost its notes (#311 marks it).
const priorAnswer = {
  source: 'workbench.turnMemory',
  value:
    'Frühere CET-Antwort (nachrangig, Stand 2026-12-01T10:00:00.000Z):\nHier sind die zu Fall F-9 hinterlegten Notizen und Originalreferenzen: ### Grenzen und offene Punkte Owner und Frist sind nicht hinterlegt.',
  metadata: { priorAnswer: true, evidencePriority: 'secondary', sourceType: 'case' },
};

const situation = {
  concern: 'Anfrage nach Notizen und Originalreferenzen zu Fall F-9.',
  situation: '',
  participants: [],
  identifiers: [],
  deadlines: [],
  hypotheses: [],
  retrievalTerms: ['Notizen', 'Originalreferenzen', 'F-9'],
  missingInformation: [],
  requestedAction: { description: '', draftRequested: false, externalEffect: false },
  requestedOutput: null,
  turnKind: 'knowledge',
  outputKind: 'analysis',
  conversationShape: 'task',
};

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
  jest.clearAllMocks();
});

test('the notes and references of a named case survive when quoted word for word', async () => {
  process.env.WORKBENCH_FREE_ANSWER = 'all';
  const written = [
    'Hier sind die zu Fall F-9 hinterlegten Notizen und Originalreferenzen im Wortlaut der Quelldokumentation:',
    `### Notizen\n\n- ${NOTE_1}\n- ${NOTE_2}`,
    `### Originalreferenzen\n\n- ${SUBJECT}`,
    '### Grenzen und offene Punkte\n\nOwner, Frist und Wiedervorlage sind nicht hinterlegt.',
  ];
  llm.generateText.mockResolvedValue(written.join('\n\n'));
  llm.generateStructured.mockImplementation(async (_schema, raw) => {
    const input = JSON.parse(raw);
    const caseId = input.evidence.find((hit) => hit.source === 'cases').evidenceId;
    return {
      paragraphs: written.map((_, index) => ({
        index,
        kind: 'statement',
        origin: 'evidence',
        evidenceIds: [caseId],
        ruleClaim: false,
        completedAction: false,
        specific: false,
      })),
    };
  });
  const result = await answer({
    situation,
    retrieval: { evidence: [priorAnswer, caseHit()] },
    message: 'Zeig mir alle Notizen und Originalreferenzen von Fall F-9.',
    tenantId: 't',
  });
  expect(result.responseText).toContain(NOTE_1);
  expect(result.responseText).toContain(NOTE_2);
  expect(result.responseText).toContain(SUBJECT);
  expect(result.responseText).toContain('Grenzen und offene Punkte');
  // The case record comes before CET's own earlier answer, and the answer is told its rank.
  const prompt = JSON.parse(llm.generateText.mock.calls[0][0]);
  expect(prompt.evidence.map((hit) => hit.source)).toEqual(['cases', 'workbench.turnMemory']);
  expect(prompt.priorAnswerRule).toMatch(/nachrangige Belege/u);
  expect(prompt.priorAnswerRule).toMatch(/kein Maßstab/u);
});

test('without a named case, a verbatim copy of evidence is still removed', () => {
  const hit = { ...caseHit(), evidenceId: 'E1' };
  const claim = () => ({
    text: `### Notizen\n\n- ${NOTE_1}\n- ${NOTE_2}`,
    origin: 'evidence',
    supported: 'evidence',
    evidenceIds: ['E1'],
    completedAction: false,
    specific: false,
  });
  const options = (quotable) => ({
    evidence: [hit],
    answerEvidence: [hit],
    unresolved: [],
    message: 'Was ist der Stand?',
    normalizeCondition: (value) => value,
    counts: new Map(),
    quotable,
  });
  const strict = options([]);
  expect(filterAnswer({ interpretation: [claim()] }, strict).interpretation).toHaveLength(0);
  expect(strict.counts.get('interpretation:copies_evidence')).toBe(1);
  expect(filterAnswer({ interpretation: [claim()] }, options([hit])).interpretation).toHaveLength(
    1
  );
});

test('a note names its source in words, never by an internal name', () => {
  const text = caseHit().value;
  expect(text).toContain(`- ${NOTE_1} — Quelle: Nachricht im Gespräch`);
  expect(text).toContain('— Quelle: frühere CET-Antwort');
  expect(text).not.toContain('workbench.turnMemory');
  expect(text).not.toContain('Quelle: message');
});

test('earlier own answers rank after primary evidence, whatever their overlap', () => {
  const prepared = prepareAnswerEvidence(
    [
      { ...priorAnswer, evidenceId: 'E1' },
      { source: 'documents', evidenceId: 'E2', value: 'Lieferschein liegt nicht vor.' },
      { ...caseHit(), evidenceId: 'E3' },
    ],
    situation
  );
  expect(prepared.map((hit) => hit.evidenceId)).toEqual(['E3', 'E2', 'E1']);
});

// Gate G3 T4 after #453: every letter paragraph came marked as evidence without any evidence id
// and the whole reply draft was dropped.
test('a letter paragraph marked as evidence without ids is kept as model text', () => {
  const letter = (ids, text = 'Guten Tag,\nwir haben Ihre Anfrage erhalten.') => ({
    text,
    origin: 'model',
    supported: 'evidence',
    evidenceIds: ids,
    completedAction: false,
    specific: false,
  });
  const options = () => ({
    evidence: [],
    answerEvidence: [],
    unresolved: [],
    message: 'Was soll ich antworten?',
    normalizeCondition: (value) => value,
    counts: new Map(),
  });
  const kept = filterAnswer({ draft: [letter([])] }, options()).draft;
  expect(kept).toHaveLength(1);
  expect(kept[0].supported).toBe('model');
  // A letter shows no citation: an unknown id is dropped, a known one keeps the evidence mark.
  const hit = { source: 'workbench.documents', value: 'Register', evidenceId: 'E1' };
  const cited = { ...options(), evidence: [hit], answerEvidence: [hit] };
  const marks = filterAnswer(
    { draft: [letter(['E9']), letter(['E1', 'E9'], 'Mit freundlichen Grüßen')] },
    cited
  ).draft;
  expect(marks.map((claim) => [claim.supported, claim.evidenceIds])).toEqual([
    ['model', []],
    ['evidence', ['E1']],
  ]);
});
