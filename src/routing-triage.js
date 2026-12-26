'use strict';

const { withReadableRoles } = require('./role-labels');

// Human triage for an open responsibility (RFP FR-ROU-003/004, AI-004). When the case names no
// responsible function, CET does not pick one: it hands the routing to the triage role as a
// governance item, once per case, and says so in the answer.

function triageRole(env = process.env) {
  return String(env.CET_TRIAGE_ROLE || 'ROLE_TENANT_ADMIN').trim();
}

// How an overdue governance item escalates (RFP FR-GAT-002): the tenant's policy from its
// organisation model, else CET_GATE_ESCALATION_ROLE; none without either.
function escalationParams(caseState, env = process.env) {
  const policy = caseState?.orgRoute?.escalationPolicy;
  const role = policy?.role || String(env.CET_GATE_ESCALATION_ROLE || '').trim();
  if (!role) return {};
  return {
    escalationRole: role,
    ...(Number.isInteger(policy?.maxLevels) ? { maxEscalations: policy.maxLevels } : {}),
  };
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
        ...escalationParams(caseState),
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
      note: withReadableRoles(
        `Die Zuständigkeit ist offen; ich habe die Triage an ${role} übergeben.`
      ),
    };
  } catch (error) {
    // Without the HITL service the case keeps its open responsibility; the answer says so.
    logger?.warn?.(`Routing triage request failed: ${error.message}`);
    return { caseState, note: '' };
  }
}

// A decision the organisation model assigns (RFP FR-ROU-005, FR-GAT-003): when the case waits
// for a decision and the model names the functions holding the decision right, CET hands the
// decision to them as a governance item, once per case, and says so (UAT ROU-005 on bfb4c97e: the
// escalation was named but not triggered).
function decisionRole(env = process.env) {
  return String(env.CET_DECISION_ROLE || 'ROLE_PROCESS_OWNER').trim();
}

async function requestDecision(ctx, meta, { caseId, caseState, logger } = {}) {
  if (String(process.env.CET_DECISION_ESCALATION || '').trim() === 'off')
    return { caseState, note: '' };
  if (!caseId || !caseState || caseState.decisionRequest) return { caseState, note: '' };
  const { envelopeOf, readinessOf } = require('./case-state');
  const route = envelopeOf(caseState).route || {};
  const deciding = Array.isArray(route.decisionBy) ? route.decisionBy : [];
  if (!deciding.length || readinessOf(caseState).level !== 'decision')
    return { caseState, note: '' };
  const open = (caseState.decisions || [])
    .filter((row) => !['taken', 'rejected', 'withdrawn'].includes(row.status))
    .map((row) => row.statement)
    .filter(Boolean);
  // The roles the model gives the deciding functions decide; only without them the configured role.
  const modelRoles = Array.isArray(route.decisionRoles) ? route.decisionRoles : [];
  const role = modelRoles[0] || decisionRole();
  try {
    const created = await ctx.call(
      'hitl.create',
      {
        kind: 'decision-escalation',
        governance: true,
        responsibleRole: role,
        ...escalationParams(caseState),
        ...(modelRoles.length > 1 ? { requiredResolverRoles: modelRoles } : {}),
        severity: 'warning',
        originService: 'workbench',
        originAction: 'decision-escalation',
        payload: {
          caseId,
          scope: open[0] || 'Entscheidung im Fall',
          decisions: open.slice(0, 5),
          decidingFunctions: deciding,
          actingFunction: route.primary,
          escalation: route.escalation || '',
          basis: route.basis || '',
          reason: 'Entscheidung liegt laut Organisationsmodell bei der genannten Funktion',
        },
      },
      { meta }
    );
    return {
      caseState: {
        ...caseState,
        decisionRequest: {
          itemId: created?.item?.id || null,
          role,
          roles: modelRoles.length ? modelRoles : [role],
          functions: deciding,
          atTurn: caseState.turn,
        },
      },
      // The deciding functions carry their own names; only the configured fallback role is an id.
      note: withReadableRoles(
        `Die Entscheidung liegt laut ${route.basis || 'Organisationsmodell'} bei ${deciding.join(', ')}; ` +
          (modelRoles.length
            ? 'ich habe sie dort als Prüfpunkt hinterlegt.'
            : `ich habe sie als Prüfpunkt an ${role} übergeben.`)
      ),
    };
  } catch (error) {
    logger?.warn?.(`Decision escalation request failed: ${error.message}`);
    return { caseState, note: '' };
  }
}

module.exports = { requestTriage, triageRole, requestDecision, decisionRole, escalationParams };
