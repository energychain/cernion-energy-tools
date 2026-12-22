'use strict';

/**
 * Turn adapters: how a chat turn for a package's model id is answered.
 *
 * Packages are configuration; the turn that runs them is platform code. Until a generic package
 * turn exists, a package is reachable as a model only when an adapter is registered here for its
 * id. `ready` tells whether the tenant has set the package up far enough to answer.
 */

const ADAPTERS = Object.freeze({
  'netz-anschluss-begleiten': Object.freeze({
    sourceAction: 'lotse.chat',
    complete: (ctx, messages, metadata) =>
      require('./lotse/completion').lotseCompletion(ctx, messages, metadata),
    ready: async (broker, tenantId) =>
      (await broker.call('lotse.enabled', { tenantId }))?.enabled === true,
  }),
});

function turnAdapter(packageId) {
  return Object.hasOwn(ADAPTERS, packageId) ? ADAPTERS[packageId] : null;
}

module.exports = { turnAdapter, ADAPTER_IDS: Object.freeze(Object.keys(ADAPTERS)) };
