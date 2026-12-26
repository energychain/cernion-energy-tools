'use strict';

// Self-diagnosis (Mitdenken 3.3, operator decision E3): once a week CET bundles per tenant why its
// turns broke off (a source not usable, an answer only in reduced operation, a part of the output
// not delivered, no regular answer) and which of its own check rules fired (failure signals,
// docs/self-improvement-signals.md), each with frequency, share of affected turns (never above 1),
// rate per turn, trend against the previous period (only when that period is fully recorded) and at
// most one example. The report "Woran ich gescheitert bin" goes to the
// operators. A development proposal derived from it is a separate, optional record: prose for
// people, never applied, never code. The running system never writes code.
//
// Only structured outcomes are read, never message or answer text. Every value of a reason key or
// an example passes a format check for system codes (a safety check, not a meaning gate): a value
// that could be an identifier, a name or an address is withheld, and an example holding one is
// dropped entirely.

const { detailTokens } = require('./micro-agents/provenance');
const { scrubPromptText } = require('./prompt-scrubber');
const { sourceFaults, sourceLabel } = require('./turn-source-faults');
const { EXPECTED_REASONS, UNANSWERED_STATUSES } = require('./failure-signals');

const DAY_MS = 86400000;
const PERIOD_DAYS = 7;
const MAX_REASONS = 20;
const PROPOSAL_REASONS = 5;
const PROPOSAL_TEXT = 600;
// The previous period is a baseline only when its oldest recorded turn lies at most this long
// after its start (turn transcripts expire; the oldest part of the previous period may be gone).
const BASELINE_SLACK_MS = DAY_MS;
// Turn counts of both periods are comparable when the smaller is at least this share of the
// larger; the trend then follows the counts, otherwise the rate per turn.
const COMPARABLE_TURNS = 0.8;
const WITHHELD = 'withheld';
const OFF = new Set(['off', 'false', '0', 'no']);
// System codes: lowercase start, ASCII letters, underscore, dot and hyphen; no digit, no space,
// no @. Names, case numbers, e-mail addresses and amounts never have this shape.
const CODE_SHAPE = /^[a-z][A-Za-z_.-]{0,79}$/u;
// Signs of code or a patch in a proposal text; such an item is dropped.
const CODE_MARKERS = [
  '```',
  '~~~',
  'diff --git',
  '@@ ',
  '+++ ',
  '--- a/',
  '<<<<<<<',
  '>>>>>>>',
  '=>',
  'require(',
  'module.exports',
  'function(',
  'const ',
  '</',
];

const FAMILIES = Object.freeze({
  source: { group: 'abort', description: 'Eine Quelle war im Turn nicht nutzbar' },
  degraded: { group: 'abort', description: 'Antwort nur im eingeschränkten Betrieb' },
  partial: {
    group: 'abort',
    description: 'Ein Teil der verlangten Ausgabe wurde nicht geliefert',
  },
  answer: { group: 'abort', description: 'Keine reguläre Antwort' },
  state: { group: 'abort', description: 'Das Anliegen konnte nicht erfasst werden' },
  rule: { group: 'check_rule', description: 'Eine Prüfregel der Selbstbeobachtung schlug an' },
});

const list = (value) => (Array.isArray(value) ? value : []);
const finite = (value) => (Number.isFinite(value) ? value : null);
const ratio = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 1000 : null);

function settings(env = process.env) {
  return {
    enabled: !OFF.has(
      String(env.CET_SELF_DIAGNOSIS || 'on')
        .trim()
        .toLowerCase()
    ),
    days: PERIOD_DAYS,
  };
}

// The period ends at the start of the current UTC day, so every instance names the same period.
function periodOf(now = new Date(), days = PERIOD_DAYS) {
  const to = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const iso = (ms) => new Date(ms).toISOString();
  return {
    from: iso(to - days * DAY_MS),
    to: iso(to),
    previousFrom: iso(to - 2 * days * DAY_MS),
    days,
  };
}

// A value may appear in a report only as a system code that echoes nothing of the tenant.
function safeCode(value, originals = []) {
  const text = String(value ?? '');
  if (!CODE_SHAPE.test(text) || detailTokens(text).length) return false;
  if (scrubPromptText(text, { always: true }) !== text) return false;
  const lower = text.toLowerCase();
  return !originals.some(
    (item) => String(item || '').length >= 4 && lower.includes(String(item).toLowerCase())
  );
}

function safeValue(value, originals) {
  if (value == null || value === '' || typeof value === 'number' || typeof value === 'boolean')
    return true;
  if (typeof value === 'string') return safeCode(value, originals);
  if (Array.isArray(value)) return value.every((entry) => safeValue(entry, originals));
  if (typeof value === 'object')
    return Object.values(value).every((entry) => safeValue(entry, originals));
  return false;
}

const EMPTY = new Set([null, undefined, '', 0]);
const compact = (example) =>
  Object.fromEntries(
    Object.entries(example).filter(
      ([, value]) => !EMPTY.has(value) && !(Array.isArray(value) && !value.length)
    )
  );

// One reason of one turn or signal: key parts that are no safe code are withheld, and the example
// is kept only when every key part and every example value is a safe code.
function entry(family, parts, example, originals) {
  const coded = parts.map((part) => (safeCode(part, originals) ? part : WITHHELD));
  const clean = !coded.includes(WITHHELD) && safeValue(example, originals);
  return { key: [family, ...coded].join(':'), family, example: clean ? compact(example) : null };
}

function slowestPhase(phaseTimes) {
  const rows = Object.entries(phaseTimes && typeof phaseTimes === 'object' ? phaseTimes : {})
    .filter(([, ms]) => Number.isFinite(ms) && ms > 0)
    .sort((a, b) => b[1] - a[1]);
  return rows.length ? { phase: rows[0][0], ms: rows[0][1] } : null;
}

// Faults named by the turn and sources it reports as not usable, once per source.
function faultsOf(turn) {
  const timing = new Map(list(turn.sources).map((row) => [row?.source || row?.name, row?.ms]));
  const seen = new Set();
  const rows = [];
  for (const row of [...list(turn.faults), ...sourceFaults(list(turn.sources))]) {
    if (!row?.name || seen.has(row.name)) continue;
    seen.add(row.name);
    rows.push({
      name: row.name,
      status: row.status || 'unknown',
      ms: finite(timing.get(row.name)),
    });
  }
  return rows;
}

// The abort reasons of one turn, each once.
function turnReasons(turn, originals) {
  const timing = {
    latencyMs: finite(turn.latencyMs),
    slowestPhase: slowestPhase(turn.phaseTimes),
  };
  const rows = faultsOf(turn).map((fault) =>
    entry(
      'source',
      [fault.name, fault.status],
      { source: fault.name, status: fault.status, sourceMs: fault.ms, ...timing },
      originals
    )
  );
  const degraded = turn.degraded?.reason || 'unknown';
  if (turn.degraded && !EXPECTED_REASONS.has(degraded))
    rows.push(
      entry(
        'degraded',
        [degraded],
        { reason: degraded, phase: turn.degraded.phase, ...timing },
        originals
      )
    );
  if (turn.partial) {
    const part = turn.partial.part || 'unknown';
    const cause = turn.partial.cause || 'unknown';
    rows.push(
      entry(
        'partial',
        [part, cause],
        { part, cause, dropped: finite(turn.partial.dropped) },
        originals
      )
    );
  }
  if (UNANSWERED_STATUSES.has(turn.answerStatus))
    rows.push(
      entry(
        'answer',
        [turn.answerStatus],
        { answerStatus: turn.answerStatus, state: turn.state, ...timing },
        originals
      )
    );
  if (turn.state === 'understanding_unavailable')
    rows.push(entry('state', [turn.state], { state: turn.state, ...timing }, originals));
  const seen = new Set();
  return rows.filter((row) => !seen.has(row.key) && seen.add(row.key));
}

function signalReason(signal, originals) {
  const parts = signal.reason ? [signal.kind, signal.reason] : [signal.kind];
  const sources = list(signal.sources)
    .map((row) => (typeof row === 'string' ? row : row?.source))
    .filter(Boolean)
    .slice(0, 5);
  return entry('rule', parts, { kind: signal.kind, reason: signal.reason, sources }, originals);
}

// Per reason: occurrences (events), the distinct turns they belong to and the occurrences without
// a turn reference; the most recent safe example wins (items arrive oldest first). An abort reason
// occurs once per turn; a check rule counts per signal, grouped by the turn number the signal
// register gives within one window (failure-signals.window `turn`).
function tally(turns, signals, originals) {
  const counts = new Map();
  const add = (row) => {
    const current = counts.get(row.key) || {
      family: row.family,
      events: 0,
      turns: new Set(),
      unreferenced: 0,
      example: null,
    };
    current.events += 1;
    if (row.example) current.example = row.example;
    counts.set(row.key, current);
    return current;
  };
  let affected = 0;
  list(turns).forEach((turn, index) => {
    const rows = turnReasons(turn || {}, originals);
    if (rows.length) affected += 1;
    for (const row of rows) add(row).turns.add(`transcript:${index}`);
  });
  const signalTurns = new Set();
  for (const signal of list(signals)) {
    if (!signal?.kind) continue;
    const current = add(signalReason(signal, originals));
    if (Number.isInteger(signal.turn)) {
      current.turns.add(`signal:${signal.turn}`);
      signalTurns.add(signal.turn);
    } else current.unreferenced += 1;
  }
  return { counts, affected, signalTurns: signalTurns.size };
}

// Turns are counted when every occurrence names its turn; otherwise occurrences (signals).
function measureOf(row) {
  if (!row) return { unit: null, count: 0, events: 0 };
  const unit = row.unreferenced ? 'signals' : 'turns';
  return { unit, count: unit === 'turns' ? row.turns.size : row.events, events: row.events };
}

// A share of turns exists only for a count of turns and never exceeds the recorded turns.
const shareOf = (measure, turns) =>
  measure.unit === 'turns' && measure.count <= turns ? ratio(measure.count, turns) : null;

// Deterministic baseline rule: a period with recorded turns whose oldest one starts at most a day
// after the period start, and with at least as many recorded turns as distinct turns its failure
// signals name. Otherwise its turn transcripts are incomplete.
function coveredOf(turns, from, signalTurns) {
  const times = list(turns)
    .map((turn) => Date.parse(turn?.at))
    .filter(Number.isFinite);
  if (!times.length || times.length < list(turns).length) return false;
  const oldest = times.reduce((min, value) => Math.min(min, value), Infinity);
  return oldest <= Date.parse(from) + BASELINE_SLACK_MS && signalTurns <= times.length;
}

function direction(delta, tolerance = 0) {
  if (Math.abs(delta) <= tolerance) return 'flat';
  return delta > 0 ? 'up' : 'down';
}

// Comparable turn counts: the trend follows the counts. Otherwise it follows the rate per turn.
function trendOf(current, previous, turns, previousTurns, baselineComplete) {
  if (!previousTurns || !baselineComplete) return 'no_baseline';
  if (!current.count) return 'gone';
  if (!previous.count) return 'new';
  const field = current.unit === previous.unit ? 'count' : 'events';
  if (Math.min(turns, previousTurns) / Math.max(turns, previousTurns) >= COMPARABLE_TURNS)
    return direction(current[field] - previous[field]);
  return direction(current[field] / Math.max(turns, 1) - previous[field] / previousTurns, 0.001);
}

function describe(key, family) {
  const description = FAMILIES[family].description;
  const source = key.split(':')[1];
  return family === 'source' && source !== WITHHELD
    ? `${description}: ${sourceLabel(source)}`
    : description;
}

function percentile(values, share) {
  if (!values.length) return null;
  return values[Math.min(values.length - 1, Math.floor(share * values.length))];
}

function latencyOf(turns) {
  const values = list(turns)
    .map((turn) => turn?.latencyMs)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  return { medianMs: percentile(values, 0.5), p90Ms: percentile(values, 0.9) };
}

/**
 * The report of one tenant and period. `turns` are structured turn outcomes (turn-transcript
 * diagnostics), `signals` failure signals (kind, reason, source types) or null when the register
 * could not be read. Message text, cases, conversations and people are never read.
 */
function buildReport({
  tenantId,
  period,
  turns = [],
  previousTurns = [],
  signals = [],
  previousSignals = [],
  generatedAt = new Date().toISOString(),
}) {
  const originals = [tenantId];
  const now = tally(turns, signals, originals);
  const before = tally(previousTurns, previousSignals, originals);
  const turnCount = list(turns).length;
  const previousTurnCount = list(previousTurns).length;
  const baselineComplete = coveredOf(previousTurns, period?.previousFrom, before.signalTurns);
  const keys = new Set([...now.counts.keys(), ...before.counts.keys()]);
  const reasons = Array.from(keys, (key) =>
    reasonRow(key, now.counts.get(key), before.counts.get(key), {
      turnCount,
      previousTurnCount,
      baselineComplete,
    })
  )
    .sort(
      (a, b) =>
        b.count - a.count || b.previousCount - a.previousCount || a.reason.localeCompare(b.reason)
    )
    .slice(0, MAX_REASONS);
  return {
    type: 'self_diagnosis_report',
    title: 'Woran ich gescheitert bin',
    tenantId,
    period,
    generatedAt,
    totals: {
      turns: turnCount,
      affectedTurns: now.affected,
      affectedShare: ratio(now.affected, turnCount),
      previousTurns: previousTurnCount,
      previousAffectedTurns: before.affected,
      previousAffectedShare: ratio(before.affected, previousTurnCount),
      baselineComplete,
      latency: latencyOf(turns),
      signals: signals === null ? null : list(signals).length,
      signalTurns: now.signalTurns,
      previousSignals: previousSignals === null ? null : list(previousSignals).length,
      previousSignalTurns: before.signalTurns,
    },
    reasons,
    notes: [
      'count zählt je Abbruchgrund die betroffenen Turns; je Prüfregel ebenso, wenn jede Meldung ihren Turn nennt (unit "turns"), sonst die Meldungen (unit "signals"). share ist der Anteil betroffener Turns an allen aufgezeichneten Turns des Zeitraums, nie über 1, und fehlt (null) bei Meldungen ohne Turn-Bezug; perTurn ist die Rate der Vorkommen je aufgezeichnetem Turn und kann über 1 liegen.',
      'trend: bei vergleichbarer Turn-Zahl beider Zeiträume (die kleinere mindestens 80 % der größeren) nach der Anzahl, sonst nach der Rate je Turn; no_baseline, wenn der Vorzeitraum fehlt oder unvollständig aufgezeichnet ist (baselineComplete false: älteste Aufzeichnung mehr als einen Tag nach seinem Beginn oder weniger Aufzeichnungen als Turns mit Meldungen). Dann fehlen auch previousShare und previousPerTurn.',
      'Beispiele enthalten nur strukturierte Angaben (Quelle, Status, Phase, Zeiten), nie Text aus dem Gespräch; eine Angabe, die eine Kennung oder ein Name sein könnte, wird nicht gezeigt.',
      signals === null ? 'Das Register der Fehlersignale war nicht lesbar.' : null,
    ].filter(Boolean),
  };
}

function reasonRow(key, current, previous, { turnCount, previousTurnCount, baselineComplete }) {
  const family = (current || previous).family;
  const measure = measureOf(current);
  const before = measureOf(previous);
  return {
    reason: key,
    family,
    group: FAMILIES[family].group,
    description: describe(key, family),
    unit: measure.unit || before.unit,
    count: measure.count,
    share: shareOf(measure, turnCount),
    perTurn: ratio(measure.events, turnCount),
    previousCount: before.count,
    previousShare: baselineComplete ? shareOf(before, previousTurnCount) : null,
    previousPerTurn: baselineComplete ? ratio(before.events, previousTurnCount) : null,
    trend: trendOf(measure, before, turnCount, previousTurnCount, baselineComplete),
    example: current?.example || null,
  };
}

// What the proposal step sees: the anonymised aggregate of the strongest reasons, nothing else.
function proposalInput(report) {
  return {
    turns: report.totals.turns,
    affectedShare: report.totals.affectedShare,
    baselineComplete: report.totals.baselineComplete,
    reasons: report.reasons
      .filter((row) => row.count > 0 && !row.reason.includes(WITHHELD))
      .slice(0, PROPOSAL_REASONS)
      .map((row) => ({
        reason: row.reason,
        group: row.group,
        description: row.description,
        unit: row.unit,
        count: row.count,
        share: row.share,
        perTurn: row.perTurn,
        previousShare: row.previousShare,
        previousPerTurn: row.previousPerTurn,
        trend: row.trend,
        example: row.example,
      })),
  };
}

const text = (max) => ({ type: 'string', maxLength: max });

function proposalSchema(input) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['items'],
    properties: {
      items: {
        type: 'array',
        maxItems: PROPOSAL_REASONS,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['reason', 'change', 'why', 'check'],
          properties: {
            reason: { type: 'string', enum: input.reasons.map((row) => row.reason) },
            change: text(PROPOSAL_TEXT),
            why: text(PROPOSAL_TEXT),
            check: text(PROPOSAL_TEXT),
          },
        },
      },
    },
  };
}

function proposalPrompt(input) {
  return [
    'Du berätst die Entwicklung von CET. Unten steht die anonymisierte Wochenbilanz, woran CET gescheitert ist: Gründe mit Häufigkeit (count, gezählt in unit: betroffene Turns oder Meldungen), Anteil betroffener Turns (share, leer wenn nicht je Turn zählbar), Rate je Turn (perTurn), Verlauf gegenüber dem Vorzeitraum (trend; no_baseline heißt: Vorzeitraum fehlt oder ist unvollständig, dann keinen Verlauf behaupten) und höchstens einem strukturierten Beispiel.',
    'Schlage für die wichtigsten Gründe je eine mögliche Verbesserung vor, in Prosa für Menschen: was zu ändern wäre (change), warum (why) und woran man nach der Änderung prüft, ob sie gewirkt hat (check).',
    'Regeln: kein Code, kein Patch, keine Befehle, keine Dateipfade und keine Konfigurationswerte. reason wörtlich aus der Liste übernehmen. Nichts behaupten, was die Zahlen nicht tragen. Einen Grund, der zu selten oder erwartbar ist, weglassen. Die Vorschläge gehen an Menschen und werden nie automatisch umgesetzt.',
    '',
    JSON.stringify(input),
  ].join('\n');
}

const looksLikeCode = (value) => CODE_MARKERS.some((marker) => value.includes(marker));

// Only prose items for reasons of the input survive; anything that looks like code is dropped.
function cleanProposal(raw, input) {
  const known = new Set(input.reasons.map((row) => row.reason));
  const seen = new Set();
  const items = [];
  for (const item of list((raw?.data || raw)?.items)) {
    const row = {
      reason: String(item?.reason || ''),
      change: String(item?.change || '')
        .trim()
        .slice(0, PROPOSAL_TEXT),
      why: String(item?.why || '')
        .trim()
        .slice(0, PROPOSAL_TEXT),
      check: String(item?.check || '')
        .trim()
        .slice(0, PROPOSAL_TEXT),
    };
    const texts = [row.change, row.why, row.check];
    if (!known.has(row.reason) || seen.has(row.reason)) continue;
    if (texts.some((value) => !value || looksLikeCode(value))) continue;
    seen.add(row.reason);
    items.push(row);
  }
  return items;
}

/**
 * The development proposal for a report (phase self_diagnosis). Throws when the model call fails;
 * the caller keeps the report without a proposal.
 */
async function generateProposal(report, { llm = require('./llm-client'), timeoutMs } = {}) {
  const input = proposalInput(report);
  if (!input.reasons.length) return { state: 'nothing_to_propose', items: [] };
  const raw = await llm.generateStructured(proposalSchema(input), proposalPrompt(input), {
    phase: 'self_diagnosis',
    tenantId: report.tenantId,
    ...(timeoutMs ? { timeoutMs } : {}),
  });
  const items = cleanProposal(raw, input);
  return { state: items.length ? 'proposed' : 'rejected_format', items };
}

module.exports = {
  settings,
  periodOf,
  safeCode,
  buildReport,
  proposalInput,
  proposalSchema,
  cleanProposal,
  generateProposal,
  WITHHELD,
};
