'use strict';

// Mitdenken 2.1: the ordered parts a partial delivery left out (pendingParts, Mitdenken 1.2) are
// worked out in the background right after the turn, without the turn's time budget, with the
// same answer path and case review as a turn. The result goes into the person's chat (E1,
// src/chat-delivery.js) or, without that channel, precedes the next answer once. The next turn
// does not work them out again: the completion clears what it delivered from pendingParts.
// Structure only: the parts come from the understood order, delivery is checked by headings.

const { pendingOutput, stillMissing } = require('./workbench-partial-delivery');

const COMPLETION_TIMEOUT_MS = Number(process.env.PENDING_COMPLETION_TIMEOUT_MS) || 120000;

// On wherever the background reflection runs, unless PENDING_COMPLETION says otherwise.
function completionEnabled(env = process.env) {
  if (env.PENDING_COMPLETION != null)
    return ['1', 'true', 'yes', 'on'].includes(String(env.PENDING_COMPLETION).trim().toLowerCase());
  return require('./case-state').reflectionEnabled(env);
}

// The turn left parts pending that a completion may still deliver.
function completable(caseState) {
  const pending = caseState?.pendingParts;
  return Boolean(pending?.parts?.length && caseState.turn && pending.turn === caseState.turn);
}

const sameParts = (left, right) => JSON.stringify(left) === JSON.stringify(right);

// The completion is kept only while the case is still at its turn and the parts are still
// pending: a newer turn (it may have continued with them itself) makes it obsolete.
function withCompletion(current, { turn, text, missing }) {
  if (!current || current.turn !== turn || current.pendingParts?.turn !== turn) return null;
  return {
    ...current,
    pendingParts: missing.length ? { ...current.pendingParts, parts: missing } : null,
    pendingCompletion: text,
    pendingCompletionTurn: turn,
  };
}

// Shown once, with the answer right after the turn it completes; later it is no longer about the
// last answer.
function takeCompletion(state) {
  const pending = state?.pendingCompletion || '';
  if (!pending) return { completion: '', state };
  const fresh = state.turn <= (state.pendingCompletionTurn || 0) + 1;
  return {
    completion: fresh ? pending : '',
    state: { ...state, pendingCompletion: '', pendingCompletionTurn: 0 },
  };
}

// complete(requestedOutput, { timeoutMs }) answers and reviews the order like a turn would.
async function runCompletion(service, p, envelope, { caseState, complete, logger } = {}) {
  const pending = caseState.pendingParts;
  const turn = caseState.turn;
  const started = Date.now();
  const reply = await complete(pendingOutput(pending), { timeoutMs: COMPLETION_TIMEOUT_MS });
  const text = String(reply?.responseText || '').trim();
  const missing = text ? stillMissing(pending.parts, text) : pending.parts;
  if (!text || reply.answerStatus === 'fallback' || sameParts(missing, pending.parts)) {
    logger?.info?.('Workbench pending parts not completed', {
      ms: Date.now() - started,
      turn,
      parts: pending.parts.length,
      answerStatus: reply?.answerStatus || '',
    });
    return null;
  }
  const merged = await require('./workbench-conversation').saveCaseState(
    service.conversationsDb,
    p,
    envelope,
    (current) => withCompletion(current, { turn, text, missing })
  );
  logger?.info?.('Workbench pending parts completed', {
    ms: Date.now() - started,
    turn,
    parts: pending.parts.length,
    missing: missing.length,
    stored: Boolean(merged),
  });
  if (merged)
    await require('./chat-delivery').deliverHeld(
      service,
      p,
      envelope,
      merged,
      { kind: 'pending_parts', text, turn },
      logger
    );
  return merged;
}

module.exports = {
  COMPLETION_TIMEOUT_MS,
  completable,
  completionEnabled,
  runCompletion,
  takeCompletion,
  withCompletion,
};
