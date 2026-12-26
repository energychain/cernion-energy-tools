'use strict';

/**
 * Compares two recorded versions of a CET Companion building block.
 *
 * A block is not edited but recorded again; comparing the new recording with the old one shows
 * where the block is imprecise. Steps both versions agree on are stable; a step whose target
 * is described differently, sits elsewhere on the screen or types something else is unsharp; a
 * step only one version has is missing or added.
 *
 * Steps are aligned by action type and recorded position (deterministic). Whether two target
 * descriptions mean the same element is a judgement of the language model (`buildJudgePrompt`
 * / `JUDGE_SCHEMA`); identical descriptions need no judgement.
 */

const POINTED = new Set(['click', 'double_click', 'right_click', 'scroll']);
// Relative screen distance (diagonal share) above which the same step counts as moved.
const MOVED_DISTANCE = 0.08;
// Up to this distance a pairing gets a bonus, so the nearest same-type step wins.
const NEAR_DISTANCE = 0.25;
const SAME_ELEMENT = new Set(['same', 'different', 'unclear']);
const CLEARER = new Set(['old', 'new', 'equal']);

function relativeDistance(a, b) {
  if (!a?.hint || !b?.hint) return null;
  const dx = a.hint.x / a.hint.width - b.hint.x / b.hint.width;
  const dy = a.hint.y / a.hint.height - b.hint.y / b.hint.height;
  return Math.hypot(dx, dy);
}

function pairScore(a, b) {
  if (a.action.type !== b.action.type) return null;
  const distance = relativeDistance(a, b);
  const near = distance == null ? 0.5 : 1 - Math.min(distance / NEAR_DISTANCE, 1);
  const sameTarget = a.target && b.target && a.target.trim() === b.target.trim() ? 1 : 0;
  return 1 + near + sameTarget;
}

/**
 * Global alignment of two step lists (Needleman-Wunsch, gaps free, only same action types
 * pair). Returns rows in order: { base, candidate } with step indices or null.
 */
function alignSteps(base, candidate) {
  const n = base.length;
  const m = candidate.length;
  const score = alignmentScores(base, candidate);
  const rows = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    const row = nextRow(score, base, candidate, i, j);
    rows.push(row);
    if (row.base != null) i += 1;
    if (row.candidate != null) j += 1;
  }
  return rows;
}

// score[i][j]: best alignment score of base[i..] and candidate[j..].
function alignmentScores(base, candidate) {
  const n = base.length;
  const m = candidate.length;
  const score = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      const pair = pairScore(base[i], candidate[j]);
      score[i][j] = Math.max(
        score[i + 1][j],
        score[i][j + 1],
        pair == null ? -Infinity : pair + score[i + 1][j + 1]
      );
    }
  }
  return score;
}

// One traceback step from (i, j): pair both, or skip one side.
function nextRow(score, base, candidate, i, j) {
  if (i >= base.length) return { base: null, candidate: j };
  if (j >= candidate.length) return { base: i, candidate: null };
  const pair = pairScore(base[i], candidate[j]);
  if (pair != null && score[i][j] === pair + score[i + 1][j + 1]) return { base: i, candidate: j };
  if (score[i][j] === score[i + 1][j]) return { base: i, candidate: null };
  return { base: null, candidate: j };
}

/** Paired steps whose target descriptions differ and need the model's judgement. */
function pairsToJudge(rows, base, candidate) {
  return rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => row.base != null && row.candidate != null)
    .map(({ row, index }) => ({
      index,
      old: String(base[row.base].target || '').trim(),
      new: String(candidate[row.candidate].target || '').trim(),
    }))
    .filter((pair) => pair.old && pair.new && pair.old !== pair.new);
}

function clip(value, max) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function buildJudgePrompt(pairs) {
  return [
    'Zwei Aufnahmen desselben Bausteins einer Bildschirmanwendung werden verglichen. Für jeden Schritt gibt es die Beschreibung des angeklickten Elements aus der alten und aus der neuen Aufnahme.',
    'Beurteile je Paar:',
    '- "sameElement": "same", wenn beide Beschreibungen sicher dasselbe Element meinen; "different", wenn sie verschiedene Elemente meinen; "unclear", wenn eine Beschreibung so allgemein ist, dass man es nicht sicher sagen kann (z. B. nur eine Ortsangabe ohne Beschriftung).',
    '- "clearer": welche Beschreibung das Element eindeutiger wiederfinden lässt: "old", "new" oder "equal".',
    '- "reason": ein kurzer Satz.',
    'Paare:',
    ...pairs.map(
      (pair) => `- id ${pair.index}: alt „${clip(pair.old, 300)}“ | neu „${clip(pair.new, 300)}“`
    ),
    'Antworte nur mit JSON: {"pairs": [{"id": 0, "sameElement": "same|different|unclear", "clearer": "old|new|equal", "reason": "…"}]}.',
  ].join('\n');
}

// Plain values of Gemini's SchemaType, so this module needs no provider SDK.
const JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    pairs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          // Allowed values are in the prompt and checked in readJudgements.
          sameElement: { type: 'string' },
          clearer: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['id', 'sameElement', 'clearer'],
      },
    },
  },
  required: ['pairs'],
};

/** Model answer → Map(row index → judgement); anything unreadable is left out (→ unclear). */
function readJudgements(data, pairs) {
  const asked = new Set(pairs.map((pair) => pair.index));
  const judgements = new Map();
  for (const item of Array.isArray(data?.pairs) ? data.pairs : []) {
    const id = Number(item?.id);
    if (!asked.has(id)) continue;
    judgements.set(id, {
      sameElement: SAME_ELEMENT.has(item.sameElement) ? item.sameElement : 'unclear',
      clearer: CLEARER.has(item.clearer) ? item.clearer : 'equal',
      reason: clip(item.reason, 200),
    });
  }
  return judgements;
}

function typedValue(step) {
  const { action } = step;
  if (action.variable) return { variable: action.variable };
  return { text: action.text ?? '' };
}

function sameTyped(a, b) {
  const x = typedValue(a);
  const y = typedValue(b);
  if (x.variable || y.variable) return x.variable === y.variable;
  return x.text === y.text;
}

function publicStep(step) {
  if (!step) return null;
  const { action } = step;
  return {
    type: action.type,
    ...(step.target ? { target: step.target } : {}),
    ...(action.key ? { key: action.key } : {}),
    ...(action.direction ? { direction: action.direction } : {}),
    ...(action.until ? { until: action.until } : {}),
    ...(action.type === 'type' ? typedValue(step) : {}),
  };
}

/**
 * Builds the comparison rows. `judgements` maps row index → model judgement for pairs whose
 * descriptions differ; a missing judgement counts as unclear.
 */
function compareSteps(base, candidate, rows, judgements = new Map()) {
  return rows.map((row, index) => {
    const a = row.base == null ? null : base[row.base];
    const b = row.candidate == null ? null : candidate[row.candidate];
    const out = {
      base: row.base == null ? null : row.base + 1,
      candidate: row.candidate == null ? null : row.candidate + 1,
      old: publicStep(a),
      new: publicStep(b),
    };
    if (!a) return { ...out, verdict: 'added', reasons: [] };
    if (!b) return { ...out, verdict: 'missing', reasons: [] };
    const type = a.action.type;
    const reasons =
      POINTED.has(type) || a.target || b.target
        ? targetReasons(out, a, b, judgements.get(index))
        : [];
    reasons.push(...actionReasons(type, a, b));
    return { ...out, verdict: reasons.length ? 'unsharp' : 'stable', reasons };
  });
}

// Description and position of a pointed step; adds judgement and distance to the row.
function targetReasons(out, a, b, judged) {
  const reasons = [];
  if (String(a.target || '').trim() !== String(b.target || '').trim()) {
    const judgement = judged || { sameElement: 'unclear', clearer: 'equal', reason: '' };
    out.judgement = judgement;
    if (judgement.sameElement !== 'same') reasons.push('description');
  }
  const distance = relativeDistance(a, b);
  if (distance != null) {
    out.distance = Math.round(distance * 1000) / 1000;
    if (distance > MOVED_DISTANCE) reasons.push('position');
  }
  return reasons;
}

// What a step of the given type carries besides its target: typed text, key, scroll direction.
function actionReasons(type, a, b) {
  if (type === 'type' && !sameTyped(a, b)) return ['typed'];
  if (type === 'key' && a.action.key !== b.action.key) return ['key'];
  if (type === 'scroll' && a.action.direction !== b.action.direction) return ['direction'];
  return [];
}

function summarize(rows) {
  const summary = { stable: 0, unsharp: 0, missing: 0, added: 0 };
  for (const row of rows) summary[row.verdict] += 1;
  return summary;
}

module.exports = {
  JUDGE_SCHEMA,
  MOVED_DISTANCE,
  alignSteps,
  buildJudgePrompt,
  compareSteps,
  pairsToJudge,
  readJudgements,
  summarize,
};
