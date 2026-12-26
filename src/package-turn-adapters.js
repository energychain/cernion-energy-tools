'use strict';

/**
 * Turn adapter of a package model: how a chat turn for the model id is answered and whether a
 * tenant is ready for it. Every task package with a conversation (conversation.yaml) runs through
 * the generic package turn; there is no per-package code.
 */

const GENERIC = Object.freeze({
  sourceAction: 'packages.chat',
  complete: (ctx, product, messages, metadata) =>
    require('./package-turn/completion').packageCompletion(ctx, product, messages, metadata),
  ready: async (broker, tenantId, packageId) =>
    (await broker.call('packages.setupEnabled', { tenantId, packageId }))?.enabled === true,
});

/** @param {object} entry  { id, chat } from packages.models */
function turnAdapter(entry) {
  return entry?.chat ? GENERIC : null;
}

module.exports = { turnAdapter };
