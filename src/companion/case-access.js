'use strict';

// A person's own case, as the companion services see it: loaded through the case store
// (domain-router, with its tenant and clearance checks) and only if the person is its actor.

const { Errors } = require('moleculer');

const { MoleculerClientError } = Errors;

/** The case state of `caseId` if it belongs to the person `p` ({ tenantId, actorId, ... }). */
async function loadOwnCase(broker, p, caseId) {
  const router = broker.getLocalService('domain-router');
  if (!router) throw new MoleculerClientError('Case store unavailable.', 503, 'CASES_UNAVAILABLE');
  const state = await router.loadCase(p, caseId).catch((err) => {
    if (err.status === 404) return null;
    throw err;
  });
  if (!state || state.actorId !== p.actorId)
    throw new MoleculerClientError('Case not found.', 404, 'CASE_NOT_FOUND');
  return state;
}

module.exports = { loadOwnCase };
