'use strict';

// Iserlohn reviewer run (F-31, 2026-12-16), synthetic: an ordered output kept a method note, a
// work-step block and the case number; an internal case-state id appeared; an order became a
// prohibition; an ordered part was missing; a correction blamed the person's material.

const {
  applyCaseUpdate,
  createCaseState,
  reviewAnswer,
  CASE_VIEW_RULES,
} = require('../src/case-state');
const { withQuestionOutline } = require('../src/answer-frame');
const { caseReferenceLine } = require('../src/workbench-chat-presentation');

const state = () =>
  applyCaseUpdate(createCaseState(), {
    workIntent: { object: 'Rückstände', task: 'reflektieren' },
    hypothesisUpdates: [{ statement: 'Ursache P.', status: 'open', evidenceRefs: [], reason: 'r' }],
  });
const quiet = () => ({
  generateStructured: jest.fn(async () => ({ issues: [], revisedReply: '' })),
});
const sent = (llm, call = 0) => JSON.parse(llm.generateStructured.mock.calls[call][1]);

describe('V1 ordered output', () => {
  test('the case view rules keep the closing step and method note out of an ordered output', () => {
    const rules = CASE_VIEW_RULES.join(' ');
    expect(rules).toMatch(/Ist orderedOutput gesetzt, hat die Person die Ausgabe bestellt/u);
    expect(rules).toMatch(/nicht bei orderedOutput/u);
  });

  test('an unrequested block is removed whole, only around an ordered output', async () => {
    const draft = [
      'Für diesen Fall liegt keine Unternehmensmethode vor.',
      '',
      '## Teil A',
      '',
      `Inhalt A. ${'a'.repeat(200)}`,
      '',
      '## Teil B',
      '',
      `Inhalt B. ${'b'.repeat(200)}`,
      '',
      '**Nächster Arbeitsschritt:** Prüfung der Bestände.\n- **Input:** Liste.\n- **Abschlusskriterium:** Zahlen.',
    ].join('\n');
    const issues = [
      {
        kind: 'unrequested_block',
        excerpt: 'Für diesen Fall liegt keine Unternehmensmethode vor.',
        fix: 'x',
        replacement: '',
      },
      {
        kind: 'unrequested_block',
        excerpt: '**Nächster Arbeitsschritt:** Prüfung der Bestände.',
        fix: 'x',
        replacement: '',
      },
      { kind: 'unrequested_block', excerpt: 'Inhalt A.', fix: 'x', replacement: '' },
    ];
    const llm = { generateStructured: jest.fn().mockResolvedValue({ issues, revisedReply: '' }) };
    const ordered = await reviewAnswer(draft, state(), { llm, orderedOutput: true });
    expect(ordered.reply).toBe(
      `## Teil A\n\nInhalt A. ${'a'.repeat(200)}\n\n## Teil B\n\nInhalt B. ${'b'.repeat(200)}`
    );
    expect(sent(llm).orderedOutput).toBe(true);
    const free = await reviewAnswer(draft, state(), {
      llm: { generateStructured: jest.fn().mockResolvedValue({ issues, revisedReply: '' }) },
    });
    expect(free.reply).toBe(draft);
  });

  test('the case reference is labelled under an ordered output and left out later', () => {
    expect(caseReferenceLine({ displayRef: 'F-7' })).toBe('Fall F-7');
    expect(caseReferenceLine({ displayRef: 'F-7', ordered: true, opened: true })).toBe(
      '---\nCET-Referenz (nicht Teil der Ausgabe): Fall F-7'
    );
    expect(caseReferenceLine({ displayRef: 'F-7', ordered: true, opened: false })).toBe('');
    expect(caseReferenceLine({ displayRef: 'F-7', hint: true, register: 'Sie' })).toContain(
      'können Sie ihn verwerfen'
    );
    expect(caseReferenceLine({ displayRef: '' })).toBe('');
  });
});

describe('V2 internal case-state ids', () => {
  test('ids the person never used are named to the review and a labelled one is dropped', async () => {
    const llm = quiet();
    llm.generateStructured.mockResolvedValueOnce({
      issues: [
        {
          kind: 'internal_reference',
          excerpt: 'Ursache P',
          fix: 'x',
          replacement: 'die Ursache P',
        },
      ],
      revisedReply: '',
    });
    const draft =
      'Als Nächstes prüfen (Hypothese H1), ob Ursache P trägt; Wasserstoff (H2) bleibt.';
    const review = await reviewAnswer(draft, state(), { llm, personMessages: ['Bitte prüfen.'] });
    expect(sent(llm).internalIds).toEqual(['H1']);
    expect(review.reply).toBe(
      'Als Nächstes prüfen, ob die Ursache P trägt; Wasserstoff (H2) bleibt.'
    );
    expect(sent(llm).instruction).toMatch(/eine Kennung aus caseState/u);
  });

  test('an id the person wrote is theirs', async () => {
    const llm = quiet();
    await reviewAnswer('Zu H1: offen.', state(), { llm, personMessages: ['Wie steht H1?'] });
    expect(sent(llm).internalIds).toBeUndefined();
  });

  test('the case view rules forbid case-state ids in answers', () => {
    expect(CASE_VIEW_RULES.join(' ')).toMatch(/Kennungen aus caseState .* sind intern/u);
  });
});

describe('V3 an order of the person is no prohibition', () => {
  test('rule and review kind are in place', async () => {
    expect(CASE_VIEW_RULES.join(' ')).toMatch(
      /nie als Verbot, Sperre oder Stopp für die Organisation/u
    );
    const llm = {
      generateStructured: jest.fn().mockResolvedValue({
        issues: [
          {
            kind: 'imposed_prohibition',
            excerpt: 'bleibt die Reaktivierung gesperrt',
            fix: 'x',
            replacement: 'folgt die Reaktivierung, sobald das Prüfgate erfüllt ist',
          },
        ],
        revisedReply: '',
      }),
    };
    const review = await reviewAnswer('Bis dahin bleibt die Reaktivierung gesperrt.', state(), {
      llm,
    });
    expect(review.reply).toBe(
      'Bis dahin folgt die Reaktivierung, sobald das Prüfgate erfüllt ist.'
    );
    expect(sent(llm).instruction).toMatch(/imposed_prohibition/u);
  });
});

describe('V4 every ordered part is answered', () => {
  const questions = [
    'Korrigierte Top-5',
    'Präzise Tag-30-Liefergegenstände',
    'RPA-Prüfgate',
    'Verbleibende blinde Flecken',
  ];
  const draft = [
    '## Korrigierte Top-5',
    '',
    'Fünf Felder.',
    '',
    '## RPA-Prüfgate',
    '',
    'Kriterien.',
    '',
    '## Verbleibende blinde Flecken',
    '',
    'Vier Punkte.',
  ].join('\n');

  test('a missing unnumbered part is written and inserted in order', async () => {
    const llm = {
      generateStructured: jest
        .fn()
        .mockResolvedValueOnce({ issues: [], revisedReply: '' })
        .mockResolvedValueOnce({ sections: [{ number: 2, text: 'Drei Liefergegenstände.' }] }),
    };
    const review = await reviewAnswer(draft, state(), { llm, questions });
    expect(sent(llm, 1).missing).toEqual([{ number: 2, question: questions[1] }]);
    expect(review.reply).toBe(
      [
        '## Korrigierte Top-5',
        '',
        'Fünf Felder.',
        '',
        '## Präzise Tag-30-Liefergegenstände',
        '',
        'Drei Liefergegenstände.',
        '',
        '## RPA-Prüfgate',
        '',
        'Kriterien.',
        '',
        '## Verbleibende blinde Flecken',
        '',
        'Vier Punkte.',
      ].join('\n')
    );
  });

  test('a complete outline, or a label before a colon, needs no completion', async () => {
    const llm = quiet();
    await reviewAnswer(
      '## Kritische Prüfung des Lagebilds\n\nA.\n\n## Top-5 der Stabilisierungsfelder\n\nB.',
      state(),
      {
        llm,
        questions: [
          'A. Kritische Prüfung: Was ist tragfähig?',
          'B. Eine priorisierte Top-5 der Stabilisierungsfelder mit Begründung.',
        ],
      }
    );
    expect(llm.generateStructured).toHaveBeenCalledTimes(1);
  });

  test('questions answered as labelled items under a frame section are not written again', async () => {
    const llm = quiet();
    const framed = [
      '### Fachliches Zwischenurteil',
      '',
      'Urteil.',
      '',
      '### Antworten auf die Teilfragen',
      '',
      '1. A. Kritische Prüfung: Was ist tragfähig? Tragfähig ist der Befund.',
      '',
      '2. **B. Eine priorisierte Top-5 der Stabilisierungsfelder mit Begründung.** Priorität 1 bis 5.',
      '',
      '### Grenzen der Aussage',
      '',
      'Grenzen.',
    ].join('\n');
    const review = await reviewAnswer(framed, state(), {
      llm,
      questions: [
        'A. Kritische Prüfung: Was ist tragfähig?',
        'B. Eine priorisierte Top-5 der Stabilisierungsfelder mit Begründung.',
      ],
    });
    expect(llm.generateStructured).toHaveBeenCalledTimes(1);
    expect(review.reply).toBe(framed);
  });

  test('an item that does not carry the question label leaves the question missing', async () => {
    const llm = {
      generateStructured: jest
        .fn()
        .mockResolvedValueOnce({ issues: [], revisedReply: '' })
        .mockResolvedValueOnce({ sections: [{ number: 2, text: 'Drei Liefergegenstände.' }] }),
    };
    const withItems = draft.replace('Fünf Felder.', '1. Fünf Felder mit Begründung.');
    const review = await reviewAnswer(withItems, state(), { llm, questions });
    expect(sent(llm, 1).missing).toEqual([{ number: 2, question: questions[1] }]);
    expect(review.reply).toContain('## Präzise Tag-30-Liefergegenstände');
  });

  test('an ordered output whose sections miss a listed question follows the questions', () => {
    const request = {
      requested: true,
      kind: 'internal',
      parts: [{ title: '', sections: ['Korrigierte Top-5', 'RPA-Prüfgate'], layout: 'sections' }],
    };
    expect(withQuestionOutline(request, questions).parts[0].sections).toEqual(questions);
    const generic = {
      ...request,
      parts: [{ title: '', sections: ['Begründung', 'Hypothesen'], layout: 'sections' }],
    };
    expect(
      withQuestionOutline(generic, [
        'A. Kritische Prüfung: Was trägt?',
        'C. Ursachen als Hypothesen',
      ]).parts[0].sections
    ).toEqual(['A. Kritische Prüfung', 'C. Ursachen als Hypothesen']);
    const covered = { ...request, parts: [{ ...request.parts[0], sections: questions }] };
    expect(withQuestionOutline(covered, questions)).toBe(covered);
    const table = { ...request, parts: [{ ...request.parts[0], layout: 'table' }] };
    expect(withQuestionOutline(table, questions)).toBe(table);
    expect(withQuestionOutline({ requested: false }, questions)).toEqual({ requested: false });
  });
});

describe('several ordered parts are the outline, not the instructions of the message', () => {
  const { outlineQuestions } = require('../src/answer-frame');
  // Zweitprüfer replay 19.12. (synthetic): six numbered correction points and five ordered parts;
  // the points without a heading of their own were inserted inside the part "RPA-Prüfgate".
  const corrections = [
    'Trenne bearbeitete historische Menge, aktuellen Restbestand und Ursachenanalyse.',
    'Formuliere ein fachliches Prüfgate mit Kriterien und Entscheidungspunkt.',
    'Grenze die offene Schnittstelle auf Übergabeobjekt und Eskalation ein.',
    'Entferne erfundene Kennungen und Fallnummern.',
    'Ordne die weiteren Steuerungsthemen über ein Priorisierungsgate ein.',
    'Beantworte den zusätzlichen Erkenntniswert.',
  ];
  const parts = [
    'korrigierte Top-5 einschließlich notwendiger Parallelspur',
    'präzise Tag-30-Liefergegenstände',
    'RPA-Prüfgate',
    'zusätzliche Erkenntniswert-Bewertung',
    'verbleibende blinde Flecken',
  ];
  const request = {
    requested: true,
    kind: 'internal',
    parts: parts.map((title) => ({ title, sections: [], layout: 'sections' })),
  };

  test('the ordered part titles are checked instead of the numbered instructions', () => {
    expect(outlineQuestions(request, corrections)).toEqual(parts);
    expect(outlineQuestions({ ...request, parts: request.parts.slice(0, 1) }, corrections)).toBe(
      corrections
    );
    expect(outlineQuestions({ requested: false, parts: [] }, corrections)).toBe(corrections);
    // An analysis frame has one untitled part: its sub-questions stay the outline.
    expect(
      outlineQuestions(
        { requested: true, parts: [{ title: '', sections: ['Belegte Tatsachen'] }] },
        corrections
      )
    ).toBe(corrections);
  });

  test('an answer with every ordered part gets no inserted instruction sections', async () => {
    const draft = parts
      .map((title) => `## ${title[0].toUpperCase()}${title.slice(1)}\n\nInhalt.`)
      .join('\n\n');
    const llm = quiet();
    const review = await reviewAnswer(draft, state(), {
      llm,
      questions: outlineQuestions(request, corrections),
      orderedOutput: true,
    });
    expect(review.reply).toBe(draft);
    expect(llm.generateStructured).toHaveBeenCalledTimes(1);
  });

  test('a missing ordered part is still written and inserted', async () => {
    const draft = parts
      .filter((title) => !title.startsWith('präzise'))
      .map((title) => `## ${title[0].toUpperCase()}${title.slice(1)}\n\nInhalt.`)
      .join('\n\n');
    const llm = {
      generateStructured: jest
        .fn()
        .mockResolvedValueOnce({ issues: [], revisedReply: '' })
        .mockResolvedValueOnce({ sections: [{ number: 2, text: 'Drei Liefergegenstände.' }] }),
    };
    const review = await reviewAnswer(draft, state(), {
      llm,
      questions: outlineQuestions(request, corrections),
      orderedOutput: true,
    });
    expect(sent(llm, 1).missing).toEqual([{ number: 2, question: parts[1] }]);
    expect(review.reply).toContain('Drei Liefergegenstände.');
    expect(review.reply).not.toMatch(/Entferne erfundene Kennungen/u);
  });
});

describe('V5 a correction keeps its own error', () => {
  test('the previous answer reaches the review with the new kind', async () => {
    const llm = quiet();
    await reviewAnswer('Das Lagebild vermengte Zahlen.', state(), {
      llm,
      previousAnswer: 'Rückstand: 500 Fälle.',
    });
    const input = sent(llm);
    expect(input.previousAnswer).toBe('Rückstand: 500 Fälle.');
    expect(input.instruction).toMatch(
      /misattributed_correction, nur wenn previousAnswer gesetzt ist/u
    );
  });
});

describe('ordered parts keep one heading each', () => {
  const { renderArtifact } = require('../src/workbench-artifact');
  const claim = (text) => ({ text, origin: 'input' });

  test('a leading section heading that repeats the part title is dropped', () => {
    const output = renderArtifact([
      { title: 'Korrigierte Top-5', content: [claim('1. Schnittstellen.')] },
      {
        title: 'Präzise Tag-30-Liefergegenstände',
        content: [claim('### Liefergegenstände'), claim('1. Schnittstellenvereinbarung.')],
      },
    ]);
    expect(output).toContain(
      '## Präzise Tag-30-Liefergegenstände\n\n1. Schnittstellenvereinbarung.'
    );
    expect(output).not.toMatch(/^#{1,6} Liefergegenstände$/mu);
  });

  test('a heading with words of its own stays', () => {
    const output = renderArtifact([
      { title: 'RPA-Prüfgate', content: [claim('### Prüfkriterien'), claim('Vier Kriterien.')] },
      { title: 'Blinde Flecken', content: [claim('Drei Punkte.')] },
    ]);
    expect(output).toContain('## RPA-Prüfgate\n\n### Prüfkriterien');
  });
});
