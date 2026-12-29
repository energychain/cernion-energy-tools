'use strict';

/**
 * One run of a due routine: check that its source flow is still approved and confirmed as only
 * reading, open the run's case, and hand the flow to the owner's companion with the window's
 * values. Whatever keeps a run from starting is told to the owner once per window, in the
 * conversation the routine was set up in. The evaluation of the result follows separately.
 */

const { runValues } = require('./routines');

// What the owner hears when a run does not start, by reason.
const NOTICES = {
  companion_unavailable: (r, w) =>
    `Die Routine „${r.title}“ für ${w.from} konnte nicht starten: Der Companion ist gerade nicht verfügbar.`,
  flow_missing: (r, w) =>
    `Die Routine „${r.title}“ für ${w.from} läuft nicht: Ihr Ablauf ist nicht mehr freigegeben. Gib den Ablauf wieder frei oder pausiere die Routine.`,
  flow_not_read_only: (r, w) =>
    `Die Routine „${r.title}“ für ${w.from} läuft nicht: Ihr Ablauf ist nicht als „nur lesend“ bestätigt. Eine Routine startet nur Abläufe, die nichts verändern.`,
  value_missing: (r, w) =>
    `Die Routine „${r.title}“ für ${w.from} läuft nicht: Dem Ablauf fehlt ein Eingabewert. Prüfe die Werte der Routine.`,
  not_connected: (r, w) =>
    `Die Routine „${r.title}“ für ${w.from} wartet: Dein Companion ist gerade nicht verbunden. Sobald du ihn verbindest, läuft der Ablauf, und ich melde mich hier mit dem Ergebnis.`,
};

function ownerMeta(routine) {
  return {
    tenantId: routine.tenantId,
    authUser: {
      userId: routine.ownerId,
      tenantId: routine.tenantId,
      roles: routine.ownerRoles || [],
      clearance: routine.ownerClearance || [],
    },
  };
}

/** The approved, read-only source flow of a routine, or the reason there is none. */
async function sourceFlow(broker, routine) {
  const companion = broker.getLocalService?.('companion');
  if (!companion?.automatableFlows) return { reason: 'companion_unavailable' };
  let flows;
  try {
    flows = await companion.automatableFlows(routine.tenantId);
  } catch {
    return { reason: 'companion_unavailable' };
  }
  const flow = flows.find((entry) => entry.id === routine.source.flowId);
  if (!flow) return { reason: 'flow_missing' };
  if (flow.readOnly !== true) return { reason: 'flow_not_read_only' };
  return { flow };
}

/** Queues one message to the owner in the routine's conversation; false when none can be sent. */
async function notifyOwner(broker, routine, { text, dedupKey, kind = 'routine_notice', logger }) {
  const delivery = routine.delivery || {};
  if (!text || !delivery.conversationId || !delivery.openWebuiOrgId) {
    logger?.info?.(`Routine ${routine._id}: no conversation to tell`);
    return false;
  }
  if (!delivery.openWebuiUserId && !delivery.openWebuiUserEmail) return false;
  try {
    const result = await broker.call(
      'chat-deliveries.enqueue',
      {
        tenantId: routine.tenantId,
        actorId: routine.ownerId,
        externalOrgId: delivery.openWebuiOrgId,
        ...(delivery.openWebuiUserId ? { externalUserId: delivery.openWebuiUserId } : {}),
        ...(delivery.openWebuiUserEmail ? { externalUserEmail: delivery.openWebuiUserEmail } : {}),
        conversationId: delivery.conversationId,
        kind,
        text,
        dedupKey,
      },
      { meta: ownerMeta(routine) }
    );
    return Boolean(result?.queued);
  } catch (error) {
    logger?.warn?.(`Routine message not queued: ${error.message}`);
    return false;
  }
}

// Tell the owner why a run did not start; once per routine, window and reason.
function notify(broker, routine, window, reason, logger) {
  return notifyOwner(broker, routine, {
    text: NOTICES[reason]?.(routine, window),
    dedupKey: `routine:${routine._id}:${window.from}:${reason}`,
    logger,
  });
}

// The case a run's material goes into: one per routine and window.
async function runCase(broker, routine, window) {
  const title = `${routine.title} – ${window.from}`.slice(0, 200);
  const result = await broker.call(
    'domain-router.classify',
    {
      userRequest: title,
      conversationId: `routine:${routine._id}:${window.from}`.slice(0, 200),
      disableKnowledgeRouting: true,
      knownContext: {
        situation: {
          concern: title,
          situation: `Wiederkehrende Routine für ${window.from}.`,
          participants: [],
          identifiers: [],
          deadlines: [],
          hypotheses: [],
          missingInformation: [],
          turnKind: 'work',
          requestedAction: { description: '', draftRequested: false, externalEffect: false },
          caseWork: { ownerRole: '', deadline: '', nextConsideration: '', reminder: '' },
        },
      },
    },
    { meta: ownerMeta(routine) }
  );
  return result?.cetCaseId || null;
}

/**
 * Runs one routine for its window. Returns { outcome, caseId?, jobId?, notified? } where
 * outcome is started | waiting | skipped | failed.
 */
async function runRoutine(broker, routine, window, logger) {
  const skipped = async (reason) => ({
    outcome: 'skipped',
    reason,
    notified: await notify(broker, routine, window, reason, logger),
  });
  const { flow, reason } = await sourceFlow(broker, routine);
  if (!flow) return skipped(reason);
  const values = runValues(routine, window);
  if (flow.inputs.some((input) => !String(values[input] ?? '').trim()))
    return skipped('value_missing');
  let caseId;
  try {
    caseId = await runCase(broker, routine, window);
  } catch (error) {
    logger?.warn?.(`Routine case not opened: ${error.message}`);
  }
  if (!caseId) return { outcome: 'failed', reason: 'case_not_opened' };
  const { authUser } = ownerMeta(routine);
  const result = await broker.call(
    'companion.createJob',
    {
      caseId,
      flowId: flow.id,
      values,
      requireReadOnly: true,
      principal: {
        tenantId: routine.tenantId,
        actorId: routine.ownerId,
        roles: authUser.roles,
        clearance: authUser.clearance,
      },
      delivery: routine.delivery || {},
    },
    { meta: ownerMeta(routine) }
  );
  if (!result?.created) {
    if (result?.reason === 'duplicate') return { outcome: 'skipped', reason: 'duplicate', caseId };
    return { ...(await skipped(result?.reason || 'flow_missing')), caseId };
  }
  const run = { outcome: 'started', caseId, jobId: result.job?.id || result.job?.jobId || null };
  if (result.companionConnected !== false) return run;
  return {
    ...run,
    outcome: 'waiting',
    notified: await notify(broker, routine, window, 'not_connected', logger),
  };
}

module.exports = { NOTICES, ownerMeta, notifyOwner, sourceFlow, runRoutine };
