'use strict';

// The step log of a flow run: what the companion did when, so a run that stopped or hung can be
// understood afterwards without the person who watched it. The companion sends an event when a
// phase of a block or step starts and when it ends (with its duration, the vision model's time
// and a short outcome code). Never input values, screen contents or target descriptions.

const PHASES = Object.freeze([
  // looking for where the flow starts (a later block's start may already be on screen)
  'entry',
  'block',
  'start_check',
  'locate',
  // a proposed step, until it is confirmed (by the pause or the person) and carried out
  'step',
  'end_check',
  // waiting for the person: a decision, a value or "go on"
  'ask',
]);
// stall: the phase was reported as hanging (it is still open).
const EDGES = Object.freeze(['start', 'end', 'stall']);
// Outcome codes such as ok, not_found, ambiguous, vision_failed, self, rejected, timeout.
const CODE = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_EVENTS = 600;
// Kept from the start of a long run when its log is full; the newest fill the rest.
const KEEP_FIRST = 100;
const MAX_BATCH = 50;
// A phase open this long without an end is reported as hanging.
const STALL_MS = 60 * 1000;

const PHASE_TEXT = Object.freeze({
  entry: 'sucht den Einstieg in den Ablauf',
  block: 'im Baustein',
  start_check: 'prüft den Ausgangszustand',
  locate: 'sucht das Ziel des Schritts auf dem Bildschirm',
  step: 'führt den Schritt aus',
  end_check: 'wartet auf den Endzustand',
  ask: 'wartet auf eine Entscheidung im Companion',
});

function count(value, max) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return null;
  return Math.min(Math.round(number), max);
}

/** One event as stored: unknown fields dropped, numbers bounded, the server's receive time. */
function normalizeEvent(event, at) {
  const out = {
    at,
    phase: event.phase,
    edge: event.edge,
    block: count(event.block, 1000),
    step: count(event.step, 1000),
    // milliseconds since the run started, as the companion measured them (orders a batch)
    t: count(event.t, 24 * 60 * 60 * 1000),
  };
  const ms = count(event.ms, 24 * 60 * 60 * 1000);
  if (ms !== null) out.ms = ms;
  const visionMs = count(event.visionMs, 24 * 60 * 60 * 1000);
  if (visionMs !== null) out.visionMs = visionMs;
  if (typeof event.code === 'string' && CODE.test(event.code)) out.code = event.code;
  return out;
}

/**
 * The run's log with a batch added. A full log keeps its first events (how the run began) and
 * the newest ones (where it ended), and counts what it left out.
 */
function appendEvents(run, batch, at) {
  const events = [...(run.events || []), ...batch.map((event) => normalizeEvent(event, at))];
  let dropped = run.eventsDropped || 0;
  if (events.length > MAX_EVENTS) {
    const cut = events.length - MAX_EVENTS;
    events.splice(KEEP_FIRST, cut);
    dropped += cut;
  }
  return { events, eventsDropped: dropped, lastEventAt: at };
}

/** Where a run is now: the innermost phase that started and has not ended, or null. */
function openPhase(events = []) {
  const open = [];
  for (const event of events) {
    if (event.edge === 'start') {
      open.push(event);
      continue;
    }
    if (event.edge !== 'end') continue;
    const index = open.findLastIndex(
      (item) => item.phase === event.phase && item.block === event.block && item.step === event.step
    );
    if (index >= 0) open.splice(index, 1);
  }
  return open.at(-1) || null;
}

/**
 * The case chat line for a job that hangs: flow, block and step by name and number, what the
 * companion is doing there and for how long. No values.
 */
function stallText({ flowName, blockName, block, step, phase, seconds }) {
  const where = [];
  if (blockName) where.push(`bei Baustein „${blockName}“`);
  else if (block !== null && block !== undefined) where.push(`bei Baustein ${block + 1}`);
  if (step !== null && step !== undefined) where.push(`Schritt ${step + 1}`);
  const doing = PHASE_TEXT[phase] || '';
  const since = seconds ? ` – seit ${seconds} s` : '';
  const place = where.length ? ` ${where.join(', ')}` : '';
  const lead = `⏳ Der Companion hängt im Ablauf „${flowName}“${place}`;
  const tail =
    phase === 'ask'
      ? 'Bitte im Companion nachsehen; „Stopp“ bricht den Ablauf ab.'
      : 'Er wartet weiter; „Stopp“ im Companion bricht den Ablauf ab.';
  const activity = doing ? ` (${doing})` : '';
  return `${lead}${activity}${since}. ${tail}`;
}

module.exports = {
  PHASES,
  EDGES,
  CODE,
  MAX_EVENTS,
  MAX_BATCH,
  STALL_MS,
  appendEvents,
  normalizeEvent,
  openPhase,
  stallText,
};
