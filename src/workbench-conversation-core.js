'use strict';

// Conversation core (AP2): the understanding of the turn decides what happens, not wording in
// code. In core mode the regex intent routing and the direct evidence path stop deciding before
// the understanding; stored material becomes a tool of the content turn, whose answer uses it as
// evidence (gated for other conversations) instead of being replaced by it. Off by default;
// WORKBENCH_CONVERSATION_CORE enables it for all tenants ("all") or a comma-separated list.

function conversationCoreEnabled(tenantId, env = process.env) {
  const value = String(env.WORKBENCH_CONVERSATION_CORE || '').trim();
  if (!value) return false;
  if (['all', '1', 'true', 'on'].includes(value.toLowerCase())) return true;
  return value
    .split(',')
    .map((entry) => entry.trim())
    .includes(String(tenantId || ''));
}

// Whether the understanding asks for stored material beyond this conversation.
function wantsStoredMaterial(situation = {}) {
  return Boolean(
    situation.selfKnowledge?.requested ||
    situation.caseSearch?.requested ||
    situation.contextScope === 'tenant'
  );
}

// Bound of the stored-material step (milliseconds). A slow store must not hold the turn; the
// answer then names the source as not usable instead of treating the material as absent.
const DEFAULT_BUDGET_MS = 20000;
function storedEvidenceBudgetMs(service, env = process.env) {
  const value = Number(
    service.settings?.conversationCore?.budgetMs ?? env.WORKBENCH_CONVERSATION_CORE_BUDGET_MS
  );
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_BUDGET_MS;
}

/**
 * Stored tenant material as evidence for the content turn. Material of another conversation is
 * labelled with its origin, so the cross-case gate judges it like every other foreign item.
 * `laps` (optional) starts sub-laps in the turn's phaseTimes; `trace` (optional) receives the
 * source fault when the step exceeds its budget (RFP IR-005, NFR-003).
 */
async function storedEvidence(service, ctx, { envelope, pending, meta, situation, laps, trace }) {
  if (!wantsStoredMaterial(situation)) return [];
  const safe = Object.assign(Object.create(ctx), {
    meta,
    call: (name, params, options) =>
      ctx.call(name, params, { ...options, meta: { ...meta, ...options?.meta } }),
  });
  const started = performance.now();
  // A step still running after the budget no longer writes laps of this turn.
  let expired = false;
  const boundedLaps =
    laps &&
    ((start) => {
      const lap = laps(start);
      return (name) => {
        if (!expired) lap(name);
      };
    });
  let result = null;
  try {
    result = await require('./workbench-capability-loop').withinToolBudget(
      () =>
        require('./project-manifest-evidence').projectManifestAnswer(safe, envelope.userRequest, {
          routing: service.settings?.tenantEvidenceRouting,
          currentConversationId: envelope.conversationId,
          previousEvidence: {
            selection: pending?.tenantEvidenceSelection,
            question: pending?.tenantEvidenceQuestion || pending?.lastUserRequest,
          },
          laps: boundedLaps,
        }),
      storedEvidenceBudgetMs(service)
    );
  } catch (error) {
    expired = true;
    if (error?.code === 504) {
      trace?.push({
        source: 'stored-material',
        called: true,
        status: 'timeout',
        hitCount: 0,
        ms: Math.round(performance.now() - started),
      });
      service.logger?.warn?.('Conversation core stored evidence exceeded its time budget');
      return [];
    }
    service.logger?.warn?.(`Conversation core stored evidence failed: ${error.message}`);
    return [];
  }
  return (result?.evidence || []).map((entry) => ({
    ...entry,
    metadata: {
      ...entry.metadata,
      ...(entry.metadata?.otherConversation ? { scopeOrigin: 'aus anderem Gespräch' } : {}),
    },
  }));
}

module.exports = {
  conversationCoreEnabled,
  storedEvidence,
  storedEvidenceBudgetMs,
  wantsStoredMaterial,
};
