'use strict';

/**
 * Netzanschluss-Lotse: checklist of a grid connection request.
 *
 * The items are data of the package `netz-anschluss-begleiten` (packages/…/casetypes); the
 * evaluation is the generic checklist engine. A Stadtwerk adds its own items through its profile
 * (`profile.extraChecklist`).
 */

const { lotsePackage, profileExtensions } = require('./package');

function evaluateChecklist(facts = {}, profile = {}) {
  return lotsePackage().checklist(facts, profileExtensions(profile));
}

/** Tenant items as the engine builds them (used for the understanding prompt). */
function tenantItems(profile = {}) {
  return require('../case-engines/checklist').tenantItems(profileExtensions(profile));
}

module.exports = {
  get ITEMS() {
    return lotsePackage().casetype().items;
  },
  evaluateChecklist,
  tenantItems,
};
