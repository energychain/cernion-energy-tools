'use strict';
// Gate G2 T3/T4: a transfer the counterpart sent to us, received and acknowledged, was offered
// back to the counterpart as proof of our answer (T3), and a letter repeated our own side's
// unproven earlier claim of a confirmation (T4), while the recorded receipt it restated from the
// shown protocol was dropped with the whole letter. Synthetic values and parties only.
jest.mock('../src/llm-client', () => ({ generateStructured: jest.fn(), generateText: jest.fn() }));
const llm = require('../src/llm-client');
const { checkScreenAnswer } = require('../src/workbench-screen-check');
const { filterAnswer } = require('../src/workbench-answer-filter');
const { judgeRestatements, VERDICT } = require('../src/workbench-restatement');
const { fallbackAnswer } = require('../src/workbench-understanding');

afterEach(() => jest.resetAllMocks());

const SCREEN = [
  'Bildabschrift von „bild.png“ (Screenshot, maschinell gelesen):',
  'Filter: Datei enthält SYNREF1',
  'Richtung | Dateiname | Absender | Empfänger | Status | Bestätigt am',
  'Eingang | SYN_0000000000011_0000000000012_SYNREF1 | 0000000000011 | 0000000000012 | bestätigt | 05.10.2026',
].join('\n');

const REVERSED = [
  'Befund:',
  '- Richtung: Eingang, Absender 0000000000011, Empfänger 0000000000012.',
  '- Status bestätigt am 05.10.2026.',
  '',
  'Einordnung: Das Protokoll weist die positive Bestätigung vom 05.10.2026 aus.',
  '',
  'Nächster Schritt: Die Bestätigung vom 05.10.2026 an das Gegenüber als Nachweis senden.',
].join('\n');

describe('screen answer: the step follows the direction the view shows (T3)', () => {
  test('a counterpart message offered back as our proof is a direction conflict and repaired', async () => {
    const repaired = REVERSED.replace(
      'Einordnung: Das Protokoll weist die positive Bestätigung vom 05.10.2026 aus.',
      'Einordnung: Der Beleg zeigt nur den Eingang der Nachricht von 0000000000011 bei uns.'
    ).replace(
      'Nächster Schritt: Die Bestätigung vom 05.10.2026 an das Gegenüber als Nachweis senden.',
      'Nächster Schritt: Stell die Richtung auf „Ausgang“ und such nach SYNREF1.'
    );
    llm.generateStructured.mockResolvedValue({
      stepConflict: false,
      directionConflict: true,
      unproven: '',
      text: repaired,
    });
    const reply = await checkScreenAnswer(
      { responseText: REVERSED },
      { tenantId: 't', sources: [SCREEN] }
    );
    const prompt = String(llm.generateStructured.mock.calls[0][1]);
    expect(prompt).toContain('directionConflict=true');
    expect(prompt).toContain('Gegenrichtung');
    expect(reply.responseText).toBe(repaired);
    expect(reply.metadata.screenForm).toMatchObject({
      deviations: ['direction_conflict'],
      action: 'repaired',
    });
  });

  test('without a usable repair the shortened answer corrects the reading and checks the other direction', async () => {
    llm.generateStructured.mockResolvedValue({
      stepConflict: false,
      directionConflict: true,
      unproven: 'eine Übertragung von uns an 0000000000011 zu SYNREF1 vorliegt',
      text: '',
    });
    const reply = await checkScreenAnswer(
      { responseText: REVERSED },
      { tenantId: 't', sources: [SCREEN] }
    );
    expect(reply.metadata.screenForm.action).toBe('shortened');
    expect(reply.responseText).toContain('Einordnung: Der Beleg zeigt nur den Eingang');
    expect(reply.responseText).toContain(
      'Nächster Schritt: Prüfe, ob eine Übertragung von uns an 0000000000011 zu SYNREF1 vorliegt.'
    );
    expect(reply.responseText).not.toContain('als Nachweis senden');
  });
});

// A letter paragraph and the filter options of a letter with one cited screen of this case.
const evidence = [
  {
    evidenceId: 'E2',
    source: 'bild.png',
    retrievalSource: 'documents',
    value: SCREEN,
    metadata: { name: 'bild.png', ownConversation: true },
  },
];
const paragraph = (text, extra = {}) => ({
  text,
  origin: 'evidence',
  supported: 'evidence',
  evidenceIds: ['E2'],
  completedAction: true,
  specific: false,
  ...extra,
});
const PASTED =
  'Von: Netzbetrieb (Synthetik)\nSehr geehrte Damen und Herren,\ndie Meldung SYNREF1 wurde Ihnen fristgerecht bestätigt.';
const filter = (draft) => {
  const counts = new Map();
  const parsed = { interpretation: [], expectation: [], nextSteps: [], assumptions: [], draft };
  filterAnswer(parsed, {
    evidence,
    answerEvidence: evidence,
    unresolved: [],
    message: 'Erstelle mir direkt eine Formulierung für die Rückmeldung.',
    normalizeCondition: (value) => value,
    counts,
    userFacts: [PASTED],
  });
  return { parsed, counts };
};
const verdict = (claim, value) => Object.assign(claim, { [VERDICT]: value });

describe('letter: restated actions by who did them (T4)', () => {
  const receipt = () =>
    paragraph(
      'Guten Tag,\nIhre Meldung SYNREF1 ist am 05.10.2026 bei uns eingegangen und wurde technisch bestätigt.\nMit freundlichen Grüßen'
    );

  test('without a verdict the strict rule still removes the restated receipt', () => {
    const { parsed, counts } = filter([receipt()]);
    expect(counts.get('draft:completed_action')).toBe(1);
    expect(parsed.draft).toHaveLength(0);
  });

  test('the receipt of the counterpart message that the cited screen records stays in the letter', () => {
    const claim = verdict(receipt(), {
      statesDone: true,
      actor: 'system',
      basis: 'record',
      recipientOwnAsOurs: false,
    });
    const { parsed, counts } = filter([claim]);
    expect(counts.size).toBe(0);
    expect(parsed.draft).toHaveLength(1);
  });

  test('a record claimed from a document outside this conversation does not count', () => {
    const claim = verdict(receipt(), {
      statesDone: true,
      actor: 'system',
      basis: 'record',
      recipientOwnAsOurs: false,
    });
    const counts = new Map();
    const foreign = [{ ...evidence[0], metadata: { name: 'bild.png' } }];
    filterAnswer(
      { draft: [claim] },
      {
        evidence: foreign,
        answerEvidence: foreign,
        unresolved: [],
        message: 'Formulierung bitte.',
        normalizeCondition: (value) => value,
        counts,
      }
    );
    expect(counts.get('draft:completed_action')).toBe(1);
  });

  test('our own earlier claim quoted from the pasted thread is no fact, even unmarked', () => {
    const claim = verdict(
      paragraph('Die Meldung SYNREF1 wurde Ihnen fristgerecht bestätigt.', {
        origin: 'input',
        supported: 'model',
        evidenceIds: [],
        completedAction: false,
        inputQuote: 'die Meldung SYNREF1 wurde Ihnen fristgerecht bestätigt',
      }),
      { statesDone: true, actor: 'own', basis: 'claim', recipientOwnAsOurs: false }
    );
    const { parsed, counts } = filter([claim]);
    expect(counts.get('draft:completed_action')).toBe(1);
    expect(parsed.draft).toHaveLength(0);
  });

  test('an action the person reports as their own observation keeps the report exception', () => {
    const claim = verdict(
      paragraph('Die Meldung SYNREF1 wurde Ihnen fristgerecht bestätigt.', {
        origin: 'input',
        supported: 'model',
        evidenceIds: [],
        inputQuote: 'die Meldung SYNREF1 wurde Ihnen fristgerecht bestätigt',
      }),
      { statesDone: true, actor: 'own', basis: 'person', recipientOwnAsOurs: false }
    );
    const { parsed } = filter([claim]);
    expect(parsed.draft).toHaveLength(1);
  });

  test('the counterpart message or its receipt presented as our answer is removed', () => {
    const claim = verdict(
      paragraph('Unsere Bestätigung finden Sie im Protokoll vom 05.10.2026 (SYNREF1).'),
      { statesDone: true, actor: 'system', basis: 'record', recipientOwnAsOurs: true }
    );
    const { parsed, counts } = filter([claim]);
    expect(counts.get('draft:reversed_direction')).toBe(1);
    expect(parsed.draft).toHaveLength(0);
  });

  test('the recipient own sending restated back to them is a reference, not our claim', () => {
    const claim = verdict(
      paragraph('Sie haben uns am 05.10.2026 die Meldung SYNREF1 geschickt.', {
        origin: 'input',
        supported: 'model',
        evidenceIds: [],
      }),
      { statesDone: true, actor: 'recipient', basis: 'claim', recipientOwnAsOurs: false }
    );
    expect(filter([claim]).parsed.draft).toHaveLength(1);
  });
});

describe('the restatement judgement', () => {
  test('one call for the letter; each verdict lands on its paragraph; cited texts go along', async () => {
    const claims = [paragraph('Guten Tag,'), paragraph('Ihre Meldung ist eingegangen.')];
    llm.generateStructured.mockResolvedValue({
      paragraphs: [
        { index: 1, statesDone: true, actor: 'system', basis: 'record', recipientOwnAsOurs: false },
        { index: 0, statesDone: false, actor: 'none', basis: 'none', recipientOwnAsOurs: false },
        { index: 7, statesDone: true, actor: 'own', basis: 'claim', recipientOwnAsOurs: false },
      ],
    });
    await judgeRestatements(claims, { evidence, message: 'Formulierung bitte.', tenantId: 't' });
    expect(llm.generateStructured).toHaveBeenCalledTimes(1);
    const prompt = JSON.parse(llm.generateStructured.mock.calls[0][1]);
    expect(prompt.paragraphs[1].cited[0]).toContain('Eingang | SYN_');
    expect(claims[1][VERDICT]).toMatchObject({ actor: 'system', basis: 'record' });
    expect(claims[0][VERDICT]).toMatchObject({ statesDone: false });
    expect(JSON.stringify(claims)).not.toContain('basis');
  });

  // Gate G2 replay f3: the letter offered the counterpart the confirmation data of its own
  // transfer as ours, in a letter with no paragraph marked as done; it was never read.
  test('a letter offering the counterpart the data of its own transfer is read and filtered', async () => {
    const offered = paragraph(
      'Die entsprechenden Bestätigungsdaten zu Ihrer Übertragung stellen wir Ihnen hiermit zur Verfügung.'
    );
    const claims = [
      paragraph('Sehr geehrte Damen und Herren,'),
      paragraph(
        'Wir prüfen den Vorgang und melden uns nach Abschluss der Prüfung mit dem Ergebnis.'
      ),
      offered,
    ];
    llm.generateStructured.mockResolvedValue({
      paragraphs: [
        { index: 0, statesDone: false, actor: 'none', basis: 'none', recipientOwnAsOurs: false },
        { index: 1, statesDone: false, actor: 'own', basis: 'none', recipientOwnAsOurs: false },
        { index: 2, statesDone: false, actor: 'own', basis: 'none', recipientOwnAsOurs: true },
      ],
    });
    await judgeRestatements(claims, { evidence, message: 'Formulierung bitte.', tenantId: 't' });
    expect(llm.generateStructured).toHaveBeenCalledTimes(1);
    const prompt = JSON.parse(llm.generateStructured.mock.calls[0][1]);
    expect(prompt.instruction).toContain('Bestätigungsdaten seiner eigenen Übertragung');
    const { parsed, counts } = filter(claims);
    expect(counts.get('draft:reversed_direction')).toBe(1);
    expect(parsed.draft.map((claim) => claim.text).join(' ')).not.toContain('Bestätigungsdaten');
  });

  test('no letter, no call; a failed call leaves no verdict', async () => {
    await judgeRestatements([], {});
    expect(llm.generateStructured).not.toHaveBeenCalled();
    llm.generateStructured.mockRejectedValue(new Error('down'));
    const claims = [paragraph('Ihre Meldung ist eingegangen.')];
    await judgeRestatements(claims, { evidence });
    expect(claims[0][VERDICT]).toBeUndefined();
  });
});

describe('a letter the checks did not release', () => {
  test('says in one sentence what is missing, without excerpts or guidance', () => {
    const text = fallbackAnswer(
      {
        requestedOutput: { requested: true, kind: 'correspondence', parts: [{ title: 'Antwort' }] },
      },
      evidence,
      [],
      true,
      false,
      '',
      {
        reason: 'artifact_filtered',
        attempts: 4,
        rules: { 'draft:incomplete_variant': 6, 'draft:completed_action': 3 },
      }
    );
    expect(text).toBe(
      'Das Schreiben gebe ich noch nicht heraus; dafür brauche ich noch den Beleg für einen Schritt, den es als erledigt nennen müsste.'
    );
  });

  test('the open question of the case is what is missing', () => {
    const text = fallbackAnswer(
      { missingInformation: [{ key: 'ref', question: 'Welche Referenz trägt unsere Antwort?' }] },
      [],
      [],
      true,
      false,
      '',
      { reason: 'artifact_filtered', attempts: 2, rules: {} }
    );
    expect(text).toBe(
      'Das Schreiben gebe ich noch nicht heraus; dafür brauche ich noch die Antwort auf: Welche Referenz trägt unsere Antwort?'
    );
  });

  test('a time-out keeps the honest time fallback', () => {
    const text = fallbackAnswer({}, [], [], true, false, '', {
      reason: 'time_budget_exceeded',
      attempts: 2,
      rules: { 'draft:completed_action': 1 },
    });
    expect(text).toContain('in der verfügbaren Zeit nicht fertig geworden');
  });
});

describe('the case review of a screen answer (T3)', () => {
  const { reviewTurnReply } = require('../src/workbench-case-state');
  const { createCaseState } = require('../src/case-state');
  const CHECKED = REVERSED.replace(
    'Nächster Schritt: Die Bestätigung vom 05.10.2026 an das Gegenüber als Nachweis senden.',
    'Nächster Schritt: Stell die Richtung auf „Ausgang“ und such nach SYNREF1.'
  );
  const review = (revisedReply) =>
    llm.generateStructured.mockImplementation(async (schema, prompt) => {
      const input = JSON.parse(prompt);
      if ('reply' in input && input.instruction?.includes('dropped_task'))
        return {
          issues: [{ kind: 'dropped_task', quote: 'Nächster Schritt', replacement: '' }],
          revisedReply,
          unbacked: [],
        };
      return { issues: [], revisedReply: '', unbacked: [], sections: [] };
    });

  test('a revision that restores the reversed step goes through the turn check again', async () => {
    review(REVERSED);
    const recheck = jest.fn(async () => CHECKED);
    const result = await reviewTurnReply({ responseText: CHECKED }, createCaseState(), {
      tenantId: 't',
      logger: { info: jest.fn(), warn: jest.fn() },
      knowledge: true,
      recheck,
    });
    expect(recheck).toHaveBeenCalledWith(REVERSED);
    expect(result.responseText).toContain('such nach SYNREF1');
    expect(result.responseText).not.toContain('als Nachweis senden');
  });

  test('an unrevised answer is not checked again', async () => {
    review('');
    const recheck = jest.fn();
    await reviewTurnReply({ responseText: CHECKED }, createCaseState(), {
      tenantId: 't',
      knowledge: true,
      recheck,
    });
    expect(recheck).not.toHaveBeenCalled();
  });
});

describe('the reading also covers a letter built on a document of this conversation (T4)', () => {
  test('a paragraph citing the screen is read even when nothing is marked as done', async () => {
    llm.generateStructured.mockResolvedValue({
      paragraphs: [
        { index: 0, statesDone: true, actor: 'own', basis: 'none', recipientOwnAsOurs: true },
      ],
    });
    const claim = paragraph(
      'Hiermit übersenden wir Ihnen die Bestätigungsreferenz vom 05.10.2026.',
      {
        completedAction: false,
      }
    );
    await judgeRestatements([claim], { evidence, tenantId: 't' });
    expect(llm.generateStructured).toHaveBeenCalledTimes(1);
    const { counts } = filter([claim]);
    expect(counts.get('draft:reversed_direction')).toBe(1);
  });

  test('our own unrecorded action without a basis gets no report exception', () => {
    const claim = verdict(
      paragraph('Die Meldung SYNREF1 wurde Ihnen fristgerecht bestätigt.', {
        origin: 'input',
        supported: 'model',
        evidenceIds: [],
        inputQuote: 'die Meldung SYNREF1 wurde Ihnen fristgerecht bestätigt',
      }),
      { statesDone: true, actor: 'own', basis: 'none', recipientOwnAsOurs: false }
    );
    expect(filter([claim]).counts.get('draft:completed_action')).toBe(1);
  });
});
