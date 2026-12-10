'use strict';

// Hands a finished chat turn to the debug transcript store (services/turn-transcript.service.js).
// Fire and forget: a failure is logged and never delays or fails the turn.
function recordTurn(service, ctx, { p, envelope, response }) {
  ctx
    .call('turn-transcript.record', { p, envelope, response })
    .catch((error) => service.logger.warn(`Turn transcript not recorded: ${error.message}`));
}

module.exports = { recordTurn };
