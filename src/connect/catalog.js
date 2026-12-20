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

function validateCatalog(catalog) {
  const errors = [];
  if (!catalog || typeof catalog !== 'object') return { valid: false, errors: ['catalog missing'] };
  if (!catalog.catalogVersion) errors.push('catalogVersion missing');
  if (!/^[A-Z]{3}$/.test(String(catalog.currency || ''))) errors.push('currency must be ISO 4217');
  const modules = new Set(catalog.modules || []);
  const planSkus = new Set((catalog.plans || []).map((plan) => plan.sku));
  const seen = new Set();
  for (const item of allItems(catalog)) {
    if (!item.sku || !Number.isInteger(item.version) || item.version < 1) {
      errors.push(`invalid sku/version ${item.sku}@${item.version}`);
      continue;
    }
    const key = itemKey(item);
    if (seen.has(key)) errors.push(`duplicate sku ${key}`);
    seen.add(key);
    if (item.netCents !== null && item.netCents !== undefined && !Number.isInteger(item.netCents)) {
      errors.push(`${key} netCents must be an integer or null`);
    }
  }
  for (const plan of catalog.plans || []) {
    if (!Number.isInteger(plan.seats) || plan.seats < 1) errors.push(`${plan.sku} seats invalid`);
    if (!Number.isInteger(plan.calls) || plan.calls < 0) errors.push(`${plan.sku} calls invalid`);
    if (plan.moduleCount > modules.size) errors.push(`${plan.sku} moduleCount exceeds modules`);
  }
  for (const addon of catalog.addons || []) {
    for (const planSku of addon.plans || []) {
      if (!planSkus.has(planSku)) errors.push(`${addon.sku} references unknown plan ${planSku}`);
    }
    if (addon.module && !modules.has(addon.module)) {
      errors.push(`${addon.sku} references unknown module ${addon.module}`);
    }
  }
  return { valid: errors.length === 0, errors };
}

// Key order must not turn an unchanged item into a conflict.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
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
    store.set(row.key, JSON.parse(JSON.stringify(row.item)));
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
  return Boolean(price && price.status === 'approved' && price.currency === catalog.currency);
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
  if (!Number.isInteger(persons) || persons < 1)
    throw new Error('persons must be a positive integer');
  const included = includedModules(catalog, plan, includedModule);

  for (const module of extraModules) {
    if (included.includes(module)) throw new Error(`${module} is already included in ${plan.sku}`);
  }
  const wanted = [...new Set([...modules, ...extraModules])].filter((m) => !included.includes(m));

  const positions = [{ sku: plan.sku, quantity: 1, recurring: plan.period === 'month' }];
  const extraSeats = Math.max(0, persons - plan.seats);
  if (extraSeats > 0) {
    const seatAddon = (catalog.addons || []).find((addon) => addon.sku === 'CC-SEAT');
    if (!seatAddon || !seatAddon.plans.includes(plan.sku)) {
      throw new Error(`${plan.sku} allows at most ${plan.seats} seats`);
    }
    positions.push({ sku: 'CC-SEAT', quantity: extraSeats, recurring: true });
  }
  for (const module of wanted) {
    const addon = (catalog.addons || []).find(
      (item) => item.module === module && item.plans.includes(plan.sku)
    );
    if (!addon) throw new Error(`module ${module} cannot be added to ${plan.sku}`);
    positions.push({ sku: addon.sku, quantity: 1, recurring: true });
  }
  if (setup) {
    const setupAddon = (catalog.addons || []).find((addon) => addon.sku === 'CC-SETUP');
    if (!setupAddon || !setupAddon.plans.includes(plan.sku)) {
      throw new Error(`CC-SETUP is not available for ${plan.sku}`);
    }
    positions.push({ sku: 'CC-SETUP', quantity: 1, recurring: false });
  }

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

  const quota = { seats: plan.seats + extraSeats, calls: plan.calls, window: plan.window };
  if (plan.days) quota.days = plan.days;
  const complete = missingPrices.length === 0;
  return {
    catalogVersion: catalog.catalogVersion,
    currency: catalog.currency,
    plan: plan.sku,
    modules: [...included, ...wanted],
    positions,
    monthlyNetCents: complete ? monthly : null,
    oneTimeNetCents: complete ? oneTime : null,
    missingPrices,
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
