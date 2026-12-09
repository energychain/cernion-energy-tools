'use strict';

// Routing through the tenant's organisation model (RFP FR-ROU-001/005, FR-ORG-001/005): the case
// update chooses a process family from the model, and the model then names the responsible and
// acting function, deputies, competences and escalation for the case, as of now.

// Process families the tenant's organisation model knows; empty without a model or service.
async function processFamilies(ctx, meta) {
  try {
    const current = await ctx.call('org-model.current', {}, { meta });
    return [
      ...new Set(
        (current?.model?.assignments || []).map((row) => row.processFamily).filter(Boolean)
      ),
    ];
  } catch {
    return [];
  }
}

// Resolves the case's scope in the model and records the result in the case state.
async function applyOrgRoute(ctx, meta, caseState, logger) {
  // A person's correction of the classification routes the case (RFP FR-UI-004).
  const intent = caseState ? require('./case-state').correctedIntent(caseState) : null;
  if (!intent?.processFamily) return caseState;
  try {
    const found = await ctx.call(
      'org-model.resolve',
      {
        processFamily: intent.processFamily,
        ...(intent.organisationRole ? { marketRole: intent.organisationRole } : {}),
        ...(intent.caseType ? { caseType: intent.caseType } : {}),
      },
      { meta }
    );
    if (!found?.version) return { ...caseState, orgRoute: null };
    const routed = {
      ...caseState,
      orgRoute: {
        version: found.version,
        processFamily: intent.processFamily,
        primary: found.primary,
        acting: found.acting,
        deputies: found.deputies || [],
        competences: found.competences || [],
        escalation: found.escalation || '',
        escalationPolicy: found.escalationPolicy || null,
        gaps: found.gaps || [],
        at: found.at,
      },
    };
    // The model version that routed the case enters its version history at this turn (AI-002).
    require('./case-state').keepVersions(routed, routed.turn || 0);
    return routed;
  } catch (error) {
    logger?.warn?.(`Organisation model routing failed: ${error.message}`);
    return caseState;
  }
}

module.exports = { applyOrgRoute, processFamilies };
