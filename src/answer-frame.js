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

// An ordered single-part output for an analysis assignment with listed sub-questions follows the
// person's questions when its sections do not name each of them: generic sub-headings taken from
// the wording ("Begründung", "Rollen") or a left-out part became the outline (Iserlohn reviewer
// run F-31: empty headings in T1, the ordered "Tag-30-Liefergegenstände" missing in T2).
function withQuestionOutline(request, questions = []) {
  const asked = questions.map(String).filter((question) => question.trim());
  if (!request?.requested || asked.length < 2 || request.parts?.length !== 1) return request;
  const [part] = request.parts;
  if (['table', 'steps'].includes(part.layout) || part.letter || part.audience === 'external')
    return request;
  const { questionLabel, outlineTokens } = require('./case-state');
  const named = (question) => {
    const label = outlineTokens(questionLabel(question));
    return (part.sections || []).some((section) => {
      const own = outlineTokens(section);
      return label.length > 0 && label.every((token) => own.includes(token));
    });
  };
  if (asked.every(named)) return request;
  return {
    ...request,
    parts: [
      {
        ...part,
        sections: asked.map((question) => questionLabel(question)),
        sectionsExplicit: true,
        layout: 'sections',
      },
    ],
  };
}

// The outline the answer review checks for completeness: several parts the person ordered (each
// with its title), else the listed sub-questions.
function outlineQuestions(request, questions = []) {
  const titles = (request?.requested ? request.parts || [] : [])
    .map((part) => String(part?.title || '').trim())
    .filter(Boolean);
  return titles.length > 1 ? titles : questions;
}

// With several ordered parts the parts are the outline; the person's listed work orders are
// then checked on their own, as assignments worked out inside those parts.
function outlineAssignments(request, questions = []) {
  return outlineQuestions(request, questions) === questions ? [] : questions;
}
module.exports = {
  requestedOutputFor,
  withQuestionOutline,
  outlineQuestions,
  outlineAssignments,
  FRAMES,
};
