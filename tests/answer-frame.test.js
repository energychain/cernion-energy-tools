'use strict';

const { requestedOutputFor, FRAMES } = require('../src/answer-frame');

// Practical-use requirement 2026-12-09: a multi-part analysis assignment gets the analysis frame.
describe('answer frames', () => {
  test('the analysis frame lists its sections and numbers the sub-questions into its rule', () => {
    const output = requestedOutputFor('analysis', {
      basis: 'Bitte kläre: 1. … 2. …',
      questions: ['Was ist tatsächlich belegt?', 'Worauf bezieht sich der negative Status?'],
    });
    expect(output.parts[0].sections).toEqual(FRAMES.analysis.sections);
    expect(output.parts[0].sections).toEqual(
      expect.arrayContaining(['Hypothesen', 'Fristenbewertung', 'Grenzen der Aussage'])
    );
    const rule = output.constraints.find((row) => row.startsWith('Antworten auf die Teilfragen'));
    expect(rule).toContain('jede der 2 Teilfragen');
    expect(rule).toContain('1. Was ist tatsächlich belegt? 2. Worauf bezieht sich');
    expect(output.constraints.join(' ')).toContain(
      'Eine Fristverletzung ist mit der vorliegenden Evidenz nicht nachgewiesen.'
    );
  });

  test('an unknown frame gives nothing', () => {
    expect(requestedOutputFor('unknown')).toBeNull();
  });
});
