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
 * Laps of a budgeted step. A lap started with a name (`laps(start, name)`) that is still running
 * when the budget ends is written once with its time up to then, so the turn shows which step
 * held the budget; after that, a step still running writes no laps of this turn any more.
 */
function budgetLaps(laps) {
  let expired = false;
  const running = new Map();
  const bounded = (start, pendingName) => {
    const lap = laps(start);
    const token = {};
    if (pendingName) running.set(token, () => lap(pendingName));
    return (name) => {
      running.delete(token);
      if (!expired) lap(name);
    };
  };
  bounded.expire = () => {
    if (expired) return;
    for (const flush of running.values()) flush();
    running.clear();
    expired = true;
  };
  return bounded;
}

// The configured budget, cut to the time the caller has left (at least one second, so a late
// start still gets a bounded attempt instead of none).
function cappedBudgetMs(configured, remaining) {
  return Number.isFinite(remaining) ? Math.max(1000, Math.min(configured, remaining)) : configured;
}

/**
 * Stored tenant material as evidence for the content turn. Material of another conversation is
 * labelled with its origin, so the cross-case gate judges it like every other foreign item.
 * `laps` (optional) starts sub-laps in the turn's phaseTimes; `trace` (optional) receives the
 * source fault when the step exceeds its budget (RFP IR-005, NFR-003).
 */
async function storedEvidence(
  service,
  ctx,
  { envelope, pending, meta, situation, laps, trace, budgetMs }
) {
  if (!wantsStoredMaterial(situation)) return [];
  const safe = Object.assign(Object.create(ctx), {
    meta,
    call: (name, params, options) =>
      ctx.call(name, params, { ...options, meta: { ...meta, ...options?.meta } }),
  });
  const started = performance.now();
  const boundedLaps = laps && budgetLaps(laps);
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
      cappedBudgetMs(storedEvidenceBudgetMs(service), budgetMs)
    );
  } catch (error) {
    boundedLaps?.expire();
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
  cappedBudgetMs,
  wantsStoredMaterial,
  budgetLaps,
};
