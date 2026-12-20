'use strict';

/**
 * Cernion Connect product catalog (CC-02).
 *
 * Pure functions over the versioned catalog in config/connect/catalog.v1.json
 * and a separate list of price versions. Product scope and price are kept
 * apart: a catalog item says what is sold, a price version says for how much
 * and from when. A missing price is never zero euros, a draft price never
 * makes anything sellable, and nothing here creates articles in a payment
 * service or touches running contracts.
 */

const itemKey = (item) => `${item.sku}@${item.version}`;

function allItems(catalog) {
  return [...(catalog.plans || []), ...(catalog.addons || [])];
}

function findItem(catalog, sku) {
  return allItems(catalog).find((item) => item.sku === sku) || null;
}

function itemErrors(items) {
  const errors = [];
  const seen = new Set();
  for (const item of items) {
    if (!item.sku || !Number.isInteger(item.version) || item.version < 1) {
      errors.push(`invalid sku/version ${item.sku}@${item.version}`);
      continue;
    }
    const key = itemKey(item);
    if (seen.has(key)) errors.push(`duplicate sku ${key}`);
    seen.add(key);
    if (item.netCents != null && !Number.isInteger(item.netCents)) {
      errors.push(`${key} netCents must be an integer or null`);
    }
  }
  return errors;
}

function planErrors(plans, moduleCount) {
  const errors = [];
  for (const plan of plans) {
    if (!Number.isInteger(plan.seats) || plan.seats < 1) errors.push(`${plan.sku} seats invalid`);
    if (!Number.isInteger(plan.calls) || plan.calls < 0) errors.push(`${plan.sku} calls invalid`);
    if (plan.moduleCount > moduleCount) errors.push(`${plan.sku} moduleCount exceeds modules`);
  }
  return errors;
}

function addonErrors(addons, planSkus, modules) {
  const errors = [];
  for (const addon of addons) {
    const unknownPlans = (addon.plans || []).filter((planSku) => !planSkus.has(planSku));
    for (const planSku of unknownPlans) {
      errors.push(`${addon.sku} references unknown plan ${planSku}`);
    }
    if (addon.module && !modules.has(addon.module)) {
      errors.push(`${addon.sku} references unknown module ${addon.module}`);
    }
  }
  return errors;
}

function validateCatalog(catalog) {
  if (!catalog || typeof catalog !== 'object') return { valid: false, errors: ['catalog missing'] };
  const errors = [];
  if (!catalog.catalogVersion) errors.push('catalogVersion missing');
  if (!/^[A-Z]{3}$/.test(String(catalog.currency || ''))) errors.push('currency must be ISO 4217');
  const modules = new Set(catalog.modules || []);
  const plans = catalog.plans || [];
  errors.push(
    ...itemErrors(allItems(catalog)),
    ...planErrors(plans, modules.size),
    ...addonErrors(catalog.addons || [], new Set(plans.map((plan) => plan.sku)), modules)
  );
  return { valid: errors.length === 0, errors };
}

// Key order must not turn an unchanged item into a conflict.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort((a, b) => a.localeCompare(b))
        .map((key) => [key, canonical(value[key])])
    );
  }
  return value;
}

function previewImport(catalog, store) {
  const { valid, errors } = validateCatalog(catalog);
  if (!valid) throw new Error(`invalid catalog: ${errors.join('; ')}`);
  return allItems(catalog).map((item) => {
    const key = itemKey(item);
    const existing = store.get(key);
    let status = 'new';
    if (existing) {
      status =
        JSON.stringify(canonical(existing)) === JSON.stringify(canonical(item))
          ? 'unchanged'
          : 'conflict';
    }
    return { key, status, item };
  });
}

/**
 * Applies a preview to a store (Map-like). Only on explicit confirmation and
 * only into the test environment; any conflict blocks the whole import, so a
 * changed item needs a new version instead of overwriting the old one.
 */
function applyImport(preview, store, { confirm, environment } = {}) {
  if (confirm !== true) throw new Error('import needs explicit confirm: true');
  if (environment !== 'test') throw new Error('import is only allowed into the test environment');
  const conflicts = preview.filter((row) => row.status === 'conflict');
  if (conflicts.length > 0) {
    throw new Error(`import blocked by conflict: ${conflicts.map((row) => row.key).join(', ')}`);
  }
  const created = [];
  for (const row of preview) {
    if (row.status !== 'new') continue;
    store.set(row.key, structuredClone(row.item));
    created.push(row.key);
  }
  return { created, unchanged: preview.length - created.length };
}

function resolvePrice(prices, sku, at) {
  const day = String(at).slice(0, 10);
  const matches = (prices || []).filter(
    (price) =>
      price.sku === sku &&
      Number.isInteger(price.netCents) &&
      price.validFrom <= day &&
      (!price.validTo || day <= price.validTo)
  );
  if (matches.length === 0) return null;
  // Approved beats draft; among equals the latest start wins.
  matches.sort(
    (a, b) =>
      Number(b.status === 'approved') - Number(a.status === 'approved') ||
      String(b.validFrom).localeCompare(String(a.validFrom))
  );
  return matches[0];
}

function isSellable(catalog, prices, sku, at) {
  if (catalog.saleEnabled !== true) return false;
  if ((catalog.locked || []).includes(sku)) return false;
  if (!findItem(catalog, sku)) return false;
  const price = resolvePrice(prices, sku, at);
  return price?.status === 'approved' && price.currency === catalog.currency;
}

function includedModules(catalog, plan, includedModule) {
  if (plan.moduleCount >= (catalog.modules || []).length) return [...catalog.modules];
  if (plan.moduleCount !== 1 || !includedModule) {
    throw new Error(`${plan.sku} needs one included module`);
  }
  if (!catalog.modules.includes(includedModule)) {
    throw new Error(`unknown module ${includedModule}`);
  }
  return [includedModule];
}

function findAddon(catalog, predicate) {
  return (catalog.addons || []).find(predicate) || null;
}

function addonPositions(catalog, plan, { extraSeats, wanted, setup }) {
  const positions = [];
  if (extraSeats > 0) {
    const seatAddon = findAddon(catalog, (addon) => addon.sku === 'CC-SEAT');
    if (!seatAddon?.plans.includes(plan.sku)) {
      throw new Error(`${plan.sku} allows at most ${plan.seats} seats`);
    }
    positions.push({ sku: 'CC-SEAT', quantity: extraSeats, recurring: true });
  }
  for (const module of wanted) {
    const addon = findAddon(
      catalog,
      (item) => item.module === module && item.plans.includes(plan.sku)
    );
    if (!addon) throw new Error(`module ${module} cannot be added to ${plan.sku}`);
    positions.push({ sku: addon.sku, quantity: 1, recurring: true });
  }
  if (setup) {
    const setupAddon = findAddon(catalog, (addon) => addon.sku === 'CC-SETUP');
    if (!setupAddon?.plans.includes(plan.sku)) {
      throw new Error(`CC-SETUP is not available for ${plan.sku}`);
    }
    positions.push({ sku: 'CC-SETUP', quantity: 1, recurring: false });
  }
  return positions;
}

// Prices each position in place. A missing price leaves the totals null.
function priceTotals(positions, prices, at) {
  const missingPrices = [];
  let monthly = 0;
  let oneTime = 0;
  for (const position of positions) {
    const price = resolvePrice(prices, position.sku, at);
    if (!price) {
      missingPrices.push(position.sku);
      position.unitNetCents = null;
      position.totalNetCents = null;
      continue;
    }
    position.priceVersion = price.priceVersion;
    position.unitNetCents = price.netCents;
    position.totalNetCents = price.netCents * position.quantity;
    if (position.recurring) monthly += position.totalNetCents;
    else oneTime += position.totalNetCents;
  }
  const complete = missingPrices.length === 0;
  return {
    missingPrices,
    monthlyNetCents: complete ? monthly : null,
    oneTimeNetCents: complete ? oneTime : null,
  };
}

/**
 * Internal offer draft. Never switches the plan on its own: the caller picks
 * the plan, the calculator only prices what was picked.
 */
function buildQuote(
  catalog,
  prices,
  { plan: planSku, persons, modules = [], extraModules = [], includedModule, setup = false, at }
) {
  const plan = (catalog.plans || []).find((item) => item.sku === planSku);
  if (!plan) throw new Error(`unknown plan ${planSku}`);
  if (!Number.isInteger(persons) || persons < 1) {
    throw new Error('persons must be a positive integer');
  }
  const included = includedModules(catalog, plan, includedModule);
  const doubled = extraModules.find((module) => included.includes(module));
  if (doubled) throw new Error(`${doubled} is already included in ${plan.sku}`);
  const wanted = [...new Set([...modules, ...extraModules])].filter((m) => !included.includes(m));
  const extraSeats = Math.max(0, persons - plan.seats);

  const positions = [
    { sku: plan.sku, quantity: 1, recurring: plan.period === 'month' },
    ...addonPositions(catalog, plan, { extraSeats, wanted, setup }),
  ];
  const totals = priceTotals(positions, prices, at);

  const quota = { seats: plan.seats + extraSeats, calls: plan.calls, window: plan.window };
  if (plan.days) quota.days = plan.days;
  return {
    catalogVersion: catalog.catalogVersion,
    currency: catalog.currency,
    plan: plan.sku,
    modules: [...included, ...wanted],
    positions,
    monthlyNetCents: totals.monthlyNetCents,
    oneTimeNetCents: totals.oneTimeNetCents,
    missingPrices: totals.missingPrices,
    quota,
    sellable: positions.every((position) => isSellable(catalog, prices, position.sku, at)),
  };
}

module.exports = {
  validateCatalog,
  previewImport,
  applyImport,
  resolvePrice,
  isSellable,
  buildQuote,
};
