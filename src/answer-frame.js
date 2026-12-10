'use strict';

// Answer frames (src/answer-frames.json): a fixed order of sections with their rules for a kind of
// request, kept as configuration so the answer path only applies them. The analysis frame serves a
// multi-part analysis assignment on a matter.

const FRAMES = require('./answer-frames.json');

function fill(template, values) {
  return template.replace(/\{(\w+)\}/gu, (match, key) => (key in values ? values[key] : match));
}

// The requested output for a frame: its sections as one internal part and its rules, with the
// person's sub-questions numbered into the rule that needs them.
function requestedOutputFor(name, { basis = '', questions = [], forbiddenTerms = [] } = {}) {
  const frame = FRAMES[name];
  if (!frame) return null;
  const numbered = questions.map((question, index) => String(index + 1) + '. ' + question);
  const values = {
    questionCount: questions.length ? String(questions.length) : 'gestellten',
    questionList: numbered.length ? ` (${numbered.join(' ')})` : '',
  };
  return {
    requested: true,
    basis,
    kind: 'internal',
    parts: [{ title: '', sections: [...frame.sections], columns: [], layout: 'sections' }],
    constraints: frame.constraints.map((rule) => fill(rule, values)),
    forbiddenTerms,
    subjects: [],
  };
}

module.exports = { requestedOutputFor, FRAMES };
