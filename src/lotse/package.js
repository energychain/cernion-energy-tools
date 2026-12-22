'use strict';

/**
 * The Lotse runs the package `netz-anschluss-begleiten` through the generic case engines.
 * The package is loaded once and checked against the platform contract; a broken package fails
 * loudly instead of answering with wrong deadlines.
 *
 * The Lotse profile of a tenant (see ./profile.js) maps onto the package's tenant extensions.
 */

const path = require('node:path');
const { loadPackage } = require('../case-packages/contract');
const { createPackageRuntime } = require('../case-packages/runtime');

const PACKAGE_DIR = path.join(__dirname, '..', '..', 'packages', 'netz-anschluss-begleiten');

let runtime = null;
function lotsePackage() {
  if (!runtime) runtime = createPackageRuntime(loadPackage(PACKAGE_DIR));
  return runtime;
}

/** Lotse profile → tenant extensions of the package. */
function profileExtensions(profile = {}) {
  const p = profile || {};
  const params = {};
  const threshold = Number(p.handover?.thresholdKw);
  if (Number.isFinite(threshold) && threshold > 0) params.handoverThresholdKw = threshold;
  return {
    extraChecklist: p.extraChecklist,
    rules: p.rules,
    roles: p.handover?.departments,
    params,
  };
}

module.exports = { lotsePackage, profileExtensions, PACKAGE_DIR };
