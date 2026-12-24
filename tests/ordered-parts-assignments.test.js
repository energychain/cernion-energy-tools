'use strict';

// T5 validation chat9 (20.12.), synthetic: nine work orders and eight ordered parts. The parts
// were checked, the work orders were not; order 7 (risks against the deployment plan) had no part
// and went missing. A review replacement that closed its sentence left the rest of the original
// sentence behind as a fragment.

const { applyCaseUpdate, createCaseState, reviewAnswer } = require('../src/case-state');
const { outlineAssignments, outlineQuestions } = require('../src/answer-frame');

const state = () =>
  applyCaseUpdate(createCaseState(), {
    workIntent: { object: 'Abteilung X', task: 'konsultieren' },
  });
const sent = (llm, call) => JSON.parse(llm.generateStructured.mock.calls[call][1]);

const orders = [
  'Ermittle alle Rollen der Abteilung.',
  'Benenne Widersprüche zwischen den Dateien mit Fundstelle.',
  'Bewerte die Risiken aus der Risikoliste gegen den Einsatzplan.',
];
const draft = [
  '## Rollen',
  '',
  'Leitung, Disposition.',
  '',
  '## Widersprüche',
  '',
  'D2 Abs. 4 gegen D3 Abs. 9.',
  '',
  '## Lücken',
  '',
  'Keine Vertretung für den Key User.',
  '',
  '## Nächste Prüfung',
  '',
  'Matrix abstimmen.',
].join('\n');

describe('work orders inside ordered parts', () => {
  test('several ordered parts are the outline; the listed orders become assignments', () => {
    const request = {
      requested: true,
      parts: [{ title: 'A Rollen' }, { title: 'B Widersprüche' }],
    };
    expect(outlineQuestions(request, orders)).toEqual(['A Rollen', 'B Widersprüche']);
    expect(outlineAssignments(request, orders)).toEqual(orders);
    const single = { requested: true, parts: [{ title: '', sections: ['Rollen'] }] };
    expect(outlineAssignments(single, orders)).toEqual([]);
  });

  test('a missing order is written at the end of the part the model names, no new heading', async () => {
    const llm = {
      generateStructured: jest
        .fn()
        .mockResolvedValueOnce({ issues: [], revisedReply: '' })
        .mockResolvedValueOnce({
          assignments: [
            {
              number: 3,
              workedOut: false,
              part: 'Lücken',
              text: 'Risiko R-4 (D14 Abs. 16) trifft auf den Einsatzplan D5 ohne Vertretung.',
            },
          ],
        }),
    };
    const review = await reviewAnswer(draft, state(), { llm, assignments: orders });
    expect(sent(llm, 1).candidates).toEqual([{ number: 3, question: orders[2] }]);
    expect(sent(llm, 1).headings).toEqual(['Rollen', 'Widersprüche', 'Lücken', 'Nächste Prüfung']);
    expect(review.revised).toBe(true);
    expect(review.reply).toBe(
      draft.replace(
        'Keine Vertretung für den Key User.',
        'Keine Vertretung für den Key User.\n\nRisiko R-4 (D14 Abs. 16) trifft auf den Einsatzplan D5 ohne Vertretung.'
      )
    );
    expect(review.reply.match(/^## /gmu)).toHaveLength(4);
  });

  test('an order the model finds worked out, or a part that is no heading, changes nothing', async () => {
    const llm = {
      generateStructured: jest
        .fn()
        .mockResolvedValueOnce({ issues: [], revisedReply: '' })
        .mockResolvedValueOnce({
          assignments: [
            { number: 3, workedOut: true, part: '', text: '' },
            { number: 3, workedOut: false, part: 'Risikobewertung', text: 'Neu.' },
          ],
        }),
    };
    const review = await reviewAnswer(draft, state(), { llm, assignments: orders });
    expect(review.reply).toBe(draft);
  });

  test('without assignments, or with every order under a fitting heading, no extra call', async () => {
    const quiet = () => ({
      generateStructured: jest.fn(async () => ({ issues: [], revisedReply: '' })),
    });
    const none = quiet();
    await reviewAnswer(draft, state(), { llm: none });
    expect(none.generateStructured).toHaveBeenCalledTimes(1);
    const covered = quiet();
    await reviewAnswer(draft, state(), { llm: covered, assignments: orders.slice(0, 2) });
    expect(covered.generateStructured).toHaveBeenCalledTimes(1);
  });

  test('the completion reads every document of the turn, not only the first three (T5 chat10)', async () => {
    const llm = {
      generateStructured: jest
        .fn()
        .mockResolvedValueOnce({ issues: [], revisedReply: '' })
        .mockResolvedValueOnce({ assignments: [] }),
    };
    const turnEvidence = Array.from({ length: 15 }, (_, index) => ({
      source: `SYN-D${String(index + 1).padStart(2, '0')}.md`,
      content: `Inhalt ${index + 1}`,
    }));
    await reviewAnswer(draft, state(), { llm, assignments: orders, turnEvidence });
    expect(sent(llm, 0).evidence.filter((item) => item.id.startsWith('w'))).toHaveLength(3);
    const evidence = sent(llm, 1).evidence;
    expect(evidence.map((item) => item.source)).toEqual(
      expect.arrayContaining(['SYN-D05.md', 'SYN-D14.md'])
    );
    expect(evidence.filter((item) => item.id.startsWith('w'))).toHaveLength(15);
    expect(sent(llm, 1).instruction).toMatch(/Nenne im Text nie die Namen dieser Eingabefelder/u);
    expect(sent(llm, 1).instruction).toMatch(/Prüfe jedes Dokument in evidence/u);
  });

  test('a failed completion keeps the answer', async () => {
    const llm = {
      generateStructured: jest
        .fn()
        .mockResolvedValueOnce({ issues: [], revisedReply: '' })
        .mockRejectedValueOnce(new Error('timeout')),
    };
    const logger = { warn: jest.fn() };
    const review = await reviewAnswer(draft, state(), { llm, assignments: orders, logger });
    expect(review.reply).toBe(draft);
    expect(logger.warn).toHaveBeenCalledWith('Assignment completion failed: timeout');
  });
});

describe('a replacement that closes its sentence', () => {
  const answer = [
    '## Widersprüche',
    '',
    'Demgegenüber nennen D6 und D7 als zuständig die Teamleitung Messwesen verortet ist. Weiter.',
    '',
    'Gemäß Abs. 31 gibt die Disposition frei, sobald bestätigt. Nächster Satz.',
  ].join('\n');
  const review = (excerpt, replacement) =>
    reviewAnswer(answer, state(), {
      llm: {
        generateStructured: jest.fn(async () => ({
          issues: [{ kind: 'unbacked_inference', excerpt, fix: 'f', replacement }],
          revisedReply: '',
        })),
      },
    });

  test('replaces up to the end of the sentence the excerpt stops in', async () => {
    const result = await review(
      'nennen D6 und D7 als zuständig die Teamleitung',
      'nennen D6 (Abs. 21) und D7 (Abs. 20) die Teamleitung Messwesen.'
    );
    expect(result.reply).toContain(
      'Demgegenüber nennen D6 (Abs. 21) und D7 (Abs. 20) die Teamleitung Messwesen. Weiter.'
    );
    expect(result.reply).not.toContain('verortet ist');
  });

  test('an abbreviation is no sentence end, and an excerpt ending its sentence keeps the next', async () => {
    const abbreviation = await review(
      'Gemäß Abs. 31 gibt die Disposition',
      'Laut Abs. 31 gibt die Disposition Montage frei.'
    );
    expect(abbreviation.reply).toContain(
      'Laut Abs. 31 gibt die Disposition Montage frei. Nächster Satz.'
    );
    const whole = await review(
      'Gemäß Abs. 31 gibt die Disposition frei, sobald bestätigt.',
      'Laut Abs. 31 gibt die Disposition Montage frei.'
    );
    expect(whole.reply).toContain('Laut Abs. 31 gibt die Disposition Montage frei. Nächster Satz.');
  });

  test('a replacement without a closing full stop keeps the rest of the sentence', async () => {
    const result = await review('die Teamleitung Messwesen', 'die Teamleitung Zählerwesen');
    expect(result.reply).toContain('die Teamleitung Zählerwesen verortet ist. Weiter.');
  });
});
