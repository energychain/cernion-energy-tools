'use strict';

/**
 * Generic checklist engine.
 *
 * A case type (from a package) lists the items a case needs. An item applies to a case by the case's
 * types (`casetype.typesFact`, e.g. the kinds of project a request is about) and is done when its
 * condition holds on the case facts. The facts come from the understanding step (language model);
 * the evaluation here is deterministic.
 *
 * A tenant adds its own items (`extensions.extraChecklist`). Their state is a boolean the
 * understanding records under `facts.extra[<id>]`, with the tenant prefix.
 *
 * Item: { id, order, label, appliesTo: 'always' | [type…], anchor?, mandatory, done, explain, ask, source? }
 * `anchor: true` marks the item that asks for the case type itself; it is shown while no type is known.
 */

const { evaluateCondition } = require('./conditions');

const TENANT_PREFIX = 'sw_';

function caseTypes(casetype, facts) {
  const value = facts[casetype.typesFact];
  return Array.isArray(value) ? value : [];
}

function appliesToCase(item, types) {
  if (item.appliesTo === undefined || item.appliesTo === 'always') return true;
  return item.appliesTo.some((type) => types.includes(type));
}

/** Tenant items: { id, label, explain?, ask?, appliesTo?, mandatory?, source? }. */
function tenantItems(extensions = {}) {
  const list = Array.isArray(extensions.extraChecklist) ? extensions.extraChecklist : [];
  return list
    .filter((item) => item && typeof item.id === 'string' && typeof item.label === 'string')
    .map((item, index) => {
      const id = `${TENANT_PREFIX}${item.id}`;
      return {
        id,
        order: 100 + index,
        label: item.label,
        appliesTo:
          Array.isArray(item.appliesTo) && item.appliesTo.length ? item.appliesTo : 'always',
        mandatory: item.mandatory !== false,
        done: { isTrue: `extra.${id}` },
        explain: item.explain || '',
        ask: item.ask || `${item.label}?`,
        source: item.source || null,
        tenant: true,
      };
    });
}

/**
 * @param {object} casetype  { typesFact, items }
 * @param {object} facts     Case facts.
 * @param {object} [options] { extensions, scope } – scope adds derived values and params.
 * @returns {{ items, open, done, mandatoryOpen, complete }}
 */
function evaluateChecklist(casetype, facts = {}, options = {}) {
  const types = caseTypes(casetype, facts);
  const scope = { ...(options.scope || {}), ...facts };
  const items = [...(casetype.items || []), ...tenantItems(options.extensions)]
    .filter((item) => item.anchor === true || (types.length > 0 && appliesToCase(item, types)))
    .map((item) => ({
      id: item.id,
      order: item.order,
      label: item.label,
      mandatory: item.mandatory !== false,
      explain: item.explain || '',
      ask: item.ask || `${item.label}?`,
      source: item.source || null,
      tenant: item.tenant === true,
      done: Boolean(evaluateCondition(item.done, scope)),
    }))
    .sort((a, b) => a.order - b.order);
  const open = items.filter((item) => !item.done);
  return {
    items,
    open,
    done: items.filter((item) => item.done),
    mandatoryOpen: open.filter((item) => item.mandatory).length,
    complete: types.length > 0 && open.every((item) => !item.mandatory),
  };
}

module.exports = { evaluateChecklist, tenantItems, TENANT_PREFIX };
