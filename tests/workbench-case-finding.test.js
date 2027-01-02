'use strict';

jest.mock('../src/llm-client', () => ({ generateStructured: jest.fn(), generateText: jest.fn() }));
const finding = require('../src/workbench-case-finding');

const caseFile = (source, value) => ({
  source,
  retrievalSource: 'documents',
  value,
  metadata: { name: source, ownConversation: true },
});
const files = [
  caseFile('Vertragsliste.xlsx', 'Objekt DEMO-OBJ-1: zugeordnet Partei B bis 30.09.2026.'),
  caseFile('Meldungen.xlsx', 'DEMO-OBJ-1: Abmeldung Partei A am 05.10.2026 abgelehnt.'),
];
const situation = { conversationShape: 'task', concern: 'Abmeldung', situation: 'abgelehnt' };
const caseView = { core: { concern: 'Abmeldung' } };
const result = {
  requester: 'Partei A',
  requesterRecords: [
    'Meldungen.xlsx: Abmeldung Partei A am 05.10.2026 abgelehnt.',
    'Vertragsliste.xlsx führt für den Gegenstand nur andere Beteiligte.',
  ],
  applies: true,
  finding:
    'Partei A ist DEMO-OBJ-1 laut Vertragsliste nicht zugeordnet; die Ablehnung war richtig.',
  basis: ['Vertragsliste.xlsx'],
  open: '',
  lateReply: true,
};

describe('case finding (letter substance)', () => {
  test('is worked out only for a case turn at work', () => {
    expect(finding.findingWanted({ situation, caseView })).toBe(true);
    expect(finding.findingWanted({ situation: { conversationShape: 'knowledge' }, caseView })).toBe(
      false
    );
    expect(finding.findingWanted({ situation, caseView: null })).toBe(false);
    // A question about this conversation's own case gets the finding; a general one does not.
    expect(
      finding.findingWanted({
        situation: { conversationShape: 'knowledge', contextScope: 'conversation' },
        caseView,
      })
    ).toBe(true);
    expect(
      finding.findingWanted({
        situation: { conversationShape: 'knowledge', contextScope: 'tenant' },
        caseView,
      })
    ).toBe(false);
    expect(
      finding.findingWanted({
        situation: { conversationShape: 'filing', contextScope: 'conversation' },
        caseView,
      })
    ).toBe(false);
    // A next step about the case gets it too (gate G1 T7); the finding call decides whether it applies.
    expect(finding.findingWanted({ situation, caseView, nextStepOnly: true })).toBe(true);
    expect(
      finding.findingWanted({
        situation: { conversationShape: 'orientation' },
        caseView,
        draftRequested: true,
      })
    ).toBe(true);
  });

  test('reads the case files of the evidence within the budget', () => {
    const many = Array.from({ length: 9 }, (_, index) =>
      caseFile(`Datei-${index}.txt`, 'x'.repeat(7000))
    );
    const read = finding.findingFiles([...many, { source: 'web', value: 'nicht im Fall' }]);
    expect(read).toHaveLength(4);
    expect(read.every((file) => file.content.length <= 6000)).toBe(true);
    expect(read.reduce((sum, file) => sum + file.content.length, 0)).toBeLessThanOrEqual(24000);
  });

  test('a case turn without a finding logs why, with labels only', async () => {
    const generate = jest.fn();
    const logger = { info: jest.fn() };
    await finding.caseFinding(
      {
        message: 'Hallo',
        situation: { conversationShape: 'orientation' },
        evidence: files,
        caseView,
        logger,
      },
      { generate }
    );
    await finding.caseFinding(
      { message: 'Was folgt?', situation, evidence: [], caseView, logger },
      { generate }
    );
    expect(logger.info.mock.calls).toEqual([
      [
        'Workbench case finding skipped',
        { reason: 'not_wanted', shape: 'orientation', scope: '', nextStepOnly: false },
      ],
      [
        'Workbench case finding skipped',
        { reason: 'no_case_files', shape: 'task', scope: '', nextStepOnly: false },
      ],
    ]);
    expect(generate).not.toHaveBeenCalled();
  });

  test('a turn without case files gets no finding call', async () => {
    const generate = jest.fn();
    const out = await finding.caseFinding(
      { message: 'Was folgt daraus?', situation, evidence: [], caseView },
      { generate }
    );
    expect(out).toBeNull();
    expect(generate).not.toHaveBeenCalled();
  });

  test('the finding comes from the case files and the question', async () => {
    const generate = jest.fn().mockResolvedValue(result);
    const out = await finding.caseFinding(
      { message: 'Was folgt daraus?', situation, evidence: files, caseView },
      { generate }
    );
    expect(out).toEqual({
      finding: result.finding,
      basis: result.basis,
      open: '',
      lateReply: true,
    });
    const prompt = JSON.parse(generate.mock.calls[0][1]);
    expect(prompt.files.map((file) => file.name)).toEqual(['Vertragsliste.xlsx', 'Meldungen.xlsx']);
    expect(prompt.instruction).toContain('formal richtige Nachricht');
    expect(prompt.instruction).toContain('requesterRecords');
    expect(prompt.instruction).toContain('nie der des Gegenübers');
    // The finding reasons with the phase model where the provider has one.
    expect(generate.mock.calls[0][2].model).toBe(
      require('../src/llm-phases').phaseSettings('case_finding').model
    );
  });

  test("the finding reads the person's earlier messages, where the counterpart's letter is", async () => {
    const generate = jest.fn().mockResolvedValue(result);
    const letter = 'Von Partei A: Bitte bestätigen Sie unsere Abmeldung bis zum 08.12.2026.';
    await finding.caseFinding(
      {
        message: 'Was soll ich antworten?',
        situation,
        evidence: files,
        caseView,
        conversation: [
          { role: 'user', content: letter },
          { role: 'assistant', content: 'Eine frühere Antwort.' },
          { role: 'user', content: 'Was soll ich antworten?' },
        ],
      },
      { generate }
    );
    const prompt = JSON.parse(generate.mock.calls[0][1]);
    expect(prompt.personMessages).toEqual([letter]);
    expect(prompt.instruction).toContain('wer das hier zu beantwortende Anliegen stellt');
  });

  test("the person's messages stay within their budget, the latest kept", () => {
    const long = (n) => ({ role: 'user', content: `${n}`.repeat(7000) });
    const kept = finding.personMessages([long(1), long(2), long(3)], '');
    expect(kept).toHaveLength(2);
    expect(kept.map((text) => text[0])).toEqual(['2', '3']);
    expect(kept.join('').length).toBeLessThanOrEqual(12000);
    expect(finding.personMessages(null, '')).toEqual([]);
  });

  test('an answer the files do not carry, or an invalid one, gives no finding', async () => {
    for (const value of [{ ...result, applies: false, finding: '' }, { finding: 'x' }]) {
      const generate = jest.fn().mockResolvedValue(value);
      expect(
        await finding.caseFinding(
          { message: 'Hallo', situation, evidence: files, caseView },
          { generate }
        )
      ).toBeNull();
    }
    const failing = jest.fn().mockRejectedValue(new Error('timeout'));
    expect(
      await finding.caseFinding(
        { message: 'Hallo', situation, evidence: files, caseView },
        { generate: failing }
      )
    ).toBeNull();
  });

  const draft = [{ text: 'Wir bestätigen Ihre Abmeldung.', condition: '' }];
  const caseFinding = { finding: result.finding, open: '', lateReply: true };

  test('a letter contradicting the finding is written once more with the reason', async () => {
    const generate = jest.fn().mockResolvedValue({
      contradicts: true,
      missing: false,
      reason: 'bestätigt statt abgelehnt',
    });
    await expect(
      finding.checkDraft({ draft }, { caseFinding, attempt: 0 }, { generate })
    ).rejects.toMatchObject({
      fallbackReason: 'draft_off_finding',
      repairInstruction: expect.stringContaining('bestätigt statt abgelehnt'),
    });
    // A second attempt stands as written.
    await expect(
      finding.checkDraft({ draft }, { caseFinding, attempt: 1 }, { generate })
    ).resolves.toBeUndefined();
  });

  test('a chat answer contradicting the finding is written once more too', async () => {
    const generate = jest.fn().mockResolvedValue({
      contradicts: true,
      missing: false,
      reason: 'hält die Anfrage für berechtigt',
    });
    const interpretation = [{ text: 'Die Abmeldung ist plausibel und kann bestätigt werden.' }];
    await expect(
      finding.checkDraft({ interpretation, draft: [] }, { caseFinding, attempt: 0 }, { generate })
    ).rejects.toMatchObject({ fallbackReason: 'draft_off_finding' });
    const prompt = JSON.parse(generate.mock.calls[0][1]);
    expect(prompt.answer).toEqual([interpretation[0].text]);
    expect(prompt.draft).toEqual([]);
  });

  test('an unusable agreement output keeps the answer and is logged', async () => {
    const logger = { warn: jest.fn() };
    const generate = jest.fn().mockResolvedValue({ contradicts: 'ja' });
    await expect(
      finding.checkDraft({ draft }, { caseFinding, attempt: 0, logger }, { generate })
    ).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith('Workbench draft agreement unavailable', {
      error: 'invalid_output',
    });
  });

  test('a letter that only leaves the finding out, or passes, stands', async () => {
    for (const value of [
      { contradicts: false, missing: true, reason: 'nur Sachstand' },
      { contradicts: false, missing: false, reason: '' },
    ]) {
      const generate = jest.fn().mockResolvedValue(value);
      await expect(
        finding.checkDraft({ draft }, { caseFinding, attempt: 0 }, { generate })
      ).resolves.toBeUndefined();
    }
    const generate = jest.fn();
    await finding.checkDraft({ draft: [] }, { caseFinding, attempt: 0 }, { generate });
    await finding.checkDraft({ draft }, { caseFinding: null, attempt: 0 }, { generate });
    expect(generate).not.toHaveBeenCalled();
  });

  test('a failed check keeps the letter', async () => {
    const generate = jest.fn().mockRejectedValue(new Error('provider'));
    await expect(
      finding.checkDraft({ draft }, { caseFinding, attempt: 0 }, { generate })
    ).resolves.toBeUndefined();
  });
});

describe('the answer states the finding of the case files', () => {
  const llm = require('../src/llm-client');
  const { answer } = require('../src/workbench-understanding');
  const claim = (text) => ({
    text,
    origin: 'input',
    supported: 'model',
    completedAction: false,
    specific: false,
    evidenceIds: [],
  });
  const taskSituation = {
    concern: 'Abmeldung',
    situation: 'Was bedeutet das für die Anfrage?',
    participants: [],
    identifiers: [],
    deadlines: [],
    hypotheses: [],
    missingInformation: [],
    retrievalTerms: [],
    turnKind: 'work',
    conversationShape: 'task',
    requestedAction: { description: '', externalEffect: false, draftRequested: false },
  };
  beforeEach(() => jest.clearAllMocks());

  test('a case turn with case files gets the finding and its rule in the answer prompt', async () => {
    llm.generateStructured.mockResolvedValue(result);
    llm.generateText.mockResolvedValue(
      JSON.stringify({
        interpretation: [claim('Die Ablehnung war richtig: keine Zuordnung laut Vertragsliste.')],
        nextSteps: [],
        expectation: [],
      })
    );
    const reply = await answer({
      situation: taskSituation,
      message: 'Was bedeutet das für die Anfrage?',
      tenantId: 'tenant-a',
      retrieval: { evidence: files },
      caseView,
    });
    expect(reply.responseText).toContain('Die Ablehnung war richtig');
    const prompt = JSON.parse(llm.generateText.mock.calls[0][0]);
    expect(prompt.caseFinding.finding).toBe(result.finding);
    expect(prompt.instruction).toContain('caseFinding ist der aus den Dateien des Falls');
    // The finding travels with the reply for the case review, never into its serialization.
    expect(reply[finding.CASE_FINDING].finding).toBe(result.finding);
    expect(JSON.stringify(reply)).not.toContain('caseFinding');
    expect({ ...reply }[finding.CASE_FINDING]).toBe(reply[finding.CASE_FINDING]);
  });

  test('the case review sees the finding, so a revision keeps it', async () => {
    const { reviewTurnReply } = require('../src/workbench-case-state');
    llm.generateStructured.mockResolvedValue({ issues: [], revisedReply: '' });
    const reply = {
      responseText: 'Die Ablehnung war richtig: keine Zuordnung laut Vertragsliste.',
      answerStatus: 'grounded',
      [finding.CASE_FINDING]: { finding: result.finding, basis: result.basis, open: '' },
    };
    const caseState = require('../src/case-state').createCaseState();
    await reviewTurnReply(reply, caseState, { tenantId: 'tenant-a', evidence: files });
    const call = llm.generateStructured.mock.calls.find(([, body]) =>
      String(body).includes('caseFindingRule')
    );
    expect(call).toBeDefined();
    const body = JSON.parse(call[1]);
    expect(body.caseFinding.finding).toBe(result.finding);
    expect(body.caseFindingRule).toContain('keine offene Frage');
  });

  test('a knowledge question gets no finding', async () => {
    llm.generateText.mockResolvedValue(
      JSON.stringify({ interpretation: [claim('Eine Erklärung.')], nextSteps: [], expectation: [] })
    );
    await answer({
      situation: { ...taskSituation, conversationShape: 'knowledge', turnKind: 'knowledge' },
      message: 'Was ist eine Abmeldung?',
      tenantId: 'tenant-a',
      retrieval: { evidence: files },
      caseView,
    });
    expect(llm.generateStructured).not.toHaveBeenCalled();
    expect(JSON.parse(llm.generateText.mock.calls[0][0]).caseFinding).toBeUndefined();
  });
});
