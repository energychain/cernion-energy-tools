'use strict';

/**
 * Netzanschluss-Lotse: expertise of the employee.
 *
 * Every user starts as junior. After each turn the understanding grades the user's own message on
 * three graded signals in [0, 1] – no keyword lists:
 *   - precision:    uses the right terms in the right place (kWp vs. kVA, Anschlussnehmer, TAB …)
 *   - completeness: brings the relevant data without being asked
 *   - judgement:    classifies the case on their own (e.g. names the deadline or the next step)
 * plus `substance` (how much the message says about the subject at all). A turn without substance
 * (greeting, "ok") does not move the level.
 *
 * The level is a moving average with hysteresis (early turns weigh more), stored per tenant and
 * employee. The user can always ask for more or fewer explanations; that preference wins over the
 * measured level until changed.
 */

const START_SCORE = 0.2;
const ALPHA = 0.35;
const MIN_SUBSTANCE = 0.3;
const BANDS = Object.freeze([
  { level: 'junior', min: 0 },
  { level: 'fortgeschritten', min: 0.45 },
  { level: 'experte', min: 0.75 },
]);
const HYSTERESIS = 0.05;

const clamp = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : null;
};

function levelFor(score, previous) {
  let level = 'junior';
  for (const band of BANDS) if (score >= band.min) level = band.level;
  if (!previous || previous === level) return level;
  const prevBand = BANDS.find((band) => band.level === previous);
  const nextIndex = BANDS.findIndex((band) => band.level === previous) + 1;
  const upper = BANDS[nextIndex]?.min ?? Infinity;
  // Stay in the previous band until the score leaves it by the hysteresis margin.
  if (score >= prevBand.min - HYSTERESIS && score < upper + HYSTERESIS) return previous;
  return level;
}

function initialExpertise() {
  return { score: START_SCORE, level: 'junior', turns: 0, preference: null, updatedAt: null };
}

/**
 * @param {object} state   Stored expertise ({ score, level, turns, preference }).
 * @param {object} grade   { precision, completeness, judgement, substance, preference? }
 * @returns {object} new state
 */
function updateExpertise(state = initialExpertise(), grade = {}, now = new Date()) {
  const next = { ...initialExpertise(), ...state };
  if (grade.preference === 'mehr_erklaerung' || grade.preference === 'kurz')
    next.preference = grade.preference;
  if (grade.preference === 'standard') next.preference = null;
  const substance = clamp(grade.substance);
  const parts = [clamp(grade.precision), clamp(grade.completeness), clamp(grade.judgement)];
  if (substance === null || substance < MIN_SUBSTANCE || parts.some((p) => p === null)) {
    return { ...next, updatedAt: now.toISOString() };
  }
  const turnScore = 0.4 * parts[0] + 0.3 * parts[1] + 0.3 * parts[2];
  // Early turns weigh more, so an experienced user is recognised after one or two messages.
  const alpha = Math.max(ALPHA, 1 / (next.turns + 1.5));
  const score = Math.round(((1 - alpha) * next.score + alpha * turnScore) * 1000) / 1000;
  return {
    ...next,
    score,
    level: levelFor(score, next.level),
    turns: next.turns + 1,
    updatedAt: now.toISOString(),
  };
}

/** The style the answer uses: the preference wins over the measured level. */
function answerStyle(state = initialExpertise()) {
  if (state.preference === 'mehr_erklaerung') return 'junior';
  if (state.preference === 'kurz') return 'experte';
  return state.level || 'junior';
}

module.exports = { initialExpertise, updateExpertise, answerStyle, levelFor, START_SCORE };
