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

describe('the compact analysis frame (practice test 2026-12-13)', () => {
  test('follows the person’s questions without repeating sections', () => {
    const output = requestedOutputFor('analysis_compact', { questions: ['A?', 'B?', 'C?'] });
    expect(output.parts[0].sections).toEqual([
      'Fachliches Zwischenurteil',
      'Erkenntnisgewinn',
      'Antworten auf die Teilfragen',
      'Grenzen der Aussage',
    ]);
    const rules = output.constraints.join(' ');
    expect(rules).toContain('jeder Inhalt nur einmal');
    expect(rules).toContain('Arbeitshypothese, nie festgestellte Ursache');
    expect(rules).toContain('nicht sichtbare Zwischenkomponenten');
  });
});

test('sources are named, not numbered, and rule content is no case fact (Iserlohn run on 8444143)', () => {
  for (const frame of ['analysis', 'analysis_compact']) {
    const rules = requestedOutputFor(frame, { questions: ['A?', 'B?'] }).constraints.join(' ');
    expect(rules).toContain('interne Kennungen mitgelieferter Quellen');
    expect(rules).toContain('keine belegte Tatsache des Falls');
  }
});

test('checks guide the person to screenshots instead of asking for system access (practice feedback 2026-12-13)', () => {
  for (const frame of ['analysis', 'analysis_compact']) {
    const rules = requestedOutputFor(frame, { questions: ['A?', 'B?'] }).constraints.join(' ');
    expect(rules).toContain('welches Bildschirmfoto oder welcher Export zurückkommen soll');
    expect(rules).toContain('Kein Zugriff auf Systeme oder Protokolle verlangen');
  }
});
