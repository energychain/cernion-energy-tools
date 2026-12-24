'use strict';

/**
 * Model id → package, and the product models a tenant is offered (/v1/models).
 *
 * The packages service holds the catalog (built-in plus imported packages) and the tenant package
 * assignments. When it is not running, the built-in catalog answers and every tenant counts as
 * unassigned. A model is offered when
 *   - a task package declares it as its modelId and has a conversation (conversation.yaml),
 *   - the tenant's assignment (if the tenant has one) contains the package, and
 *   - the tenant has enabled the package in its setup.
 * A failing lookup only hides a product; model discovery itself never fails on it.
 */

const { builtinCatalog } = require('./case-packages/catalog');
const { turnAdapter } = require('./package-turn-adapters');

const MODEL_ENTRY = Object.freeze({ object: 'model', created: 1700000000, owned_by: 'cernion' });

async function callPackages(broker, action, params, fallback) {
  try {
    return await broker.call(`packages.${action}`, params);
  } catch (error) {
    if (error?.name !== 'ServiceNotFoundError')
      broker?.logger?.warn?.(`[packages] ${action}: ${error.message}`);
    return fallback();
  }
}

function builtinModels() {
  return builtinCatalog()
    .list()
    .filter((entry) => entry.kind === 'task' && entry.modelId)
    .map((entry) => ({
      id: entry.id,
      version: entry.version,
      modelId: entry.modelId,
      chat: entry.chat,
    }));
}

/** All task packages with a model id: [{ id, version, modelId, chat }]. */
async function packageModels(broker) {
  return callPackages(broker, 'models', {}, builtinModels);
}

/**
 * Resolve a requested model id.
 * @returns {Promise<null|{ packageId, version, modelId, adapter }>} null when no package (or no
 *   turn adapter) answers the model id
 */
async function resolveProductModel(broker, modelId) {
  if (!modelId) return null;
  const match = (await packageModels(broker)).find((entry) => entry.modelId === modelId);
  const adapter = turnAdapter(match);
  if (!adapter) return null;
  return { packageId: match.id, version: match.version, modelId: match.modelId, adapter };
}

/** Package ids assigned to the tenant, or null when the tenant has no assignment. */
async function tenantAssignment(broker, tenantId) {
  if (!tenantId) return null;
  const result = await callPackages(broker, 'assignment', { tenantId }, () => null);
  return Array.isArray(result?.packages) ? result.packages : null;
}

/** Whether the tenant's assignment admits the package (no assignment admits every package). */
async function packageAssigned(broker, tenantId, packageId) {
  const assigned = await tenantAssignment(broker, tenantId);
  return assigned === null || assigned.includes(packageId);
}

/** OpenAI model entries of the products the tenant is offered. */
async function tenantProductModels(broker, tenantId) {
  if (!tenantId) return [];
  try {
    const assigned = await tenantAssignment(broker, tenantId);
    const offered = [];
    for (const entry of await packageModels(broker)) {
      const adapter = turnAdapter(entry);
      if (!adapter || (assigned !== null && !assigned.includes(entry.id))) continue;
      try {
        if (await adapter.ready(broker, tenantId, entry.id))
          offered.push({ id: entry.modelId, ...MODEL_ENTRY });
      } catch {
        // a product whose readiness cannot be read is not offered
      }
    }
    return offered;
  } catch {
    return [];
  }
}

module.exports = { packageAssigned, packageModels, resolveProductModel, tenantProductModels };
