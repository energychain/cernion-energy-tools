'use strict';

// Human triage for an open responsibility (RFP FR-ROU-003/004, AI-004). When the case names no
// responsible function, CET does not pick one: it hands the routing to the triage role as a
// governance item, once per case, and says so in the answer.

function triageRole(env = process.env) {
  return String(env.CET_TRIAGE_ROLE || 'ROLE_TENANT_ADMIN').trim();
}

async function requestTriage(ctx, meta, { caseId, caseState, logger } = {}) {
  if (String(process.env.CET_ROUTING_TRIAGE || '').trim() === 'off') return { caseState, note: '' };
  if (!caseId || !caseState || caseState.triageRequest) return { caseState, note: '' };
  const { envelopeOf } = require('./case-state');
  const envelope = envelopeOf(caseState);
  if (!envelope.route?.ownerGap) return { caseState, note: '' };
  const role = triageRole();
  try {
    const created = await ctx.call(
      'hitl.create',
      {
        kind: 'routing-triage',
        governance: true,
        responsibleRole: role,
        severity: 'warning',
        originService: 'workbench',
        originAction: 'routing-triage',
        payload: {
          caseId,
          scope: 'Zuständigkeit',
          object: envelope.object,
          task: envelope.task,
          processFamily: envelope.processFamily,
          alternatives: envelope.route.alternatives,
          uncertainties: envelope.route.uncertainties,
          reason: 'Keine zuständige Stelle benannt',
        },
      },
      { meta }
    );
    return {
      caseState: {
        ...caseState,
        triageRequest: { itemId: created?.item?.id || null, role, atTurn: caseState.turn },
      },
      note: `Die Zuständigkeit ist offen; ich habe die Triage an ${role} übergeben.`,
    };
  } catch (error) {
    // Without the HITL service the case keeps its open responsibility; the answer says so.
    logger?.warn?.(`Routing triage request failed: ${error.message}`);
    return { caseState, note: '' };
  }
}

module.exports = { requestTriage, triageRole };
