'use strict';

/**
 * Package runtime: runs a loaded package through the generic engines.
 *
 * Tenant extensions (from the tenant setup) are passed per call: extra checklist items, dated rules,
 * role labels and parameter overrides. Only parameters the manifest marks `tenantOverride` may be
 * overridden, and only with a value of the default's type.
 */

const { deriveValues } = require('../case-engines/conditions');
const checklistEngine = require('../case-engines/checklist');
const rulesEngine = require('../case-engines/rules');
const handoverEngine = require('../case-engines/handover');

function resolveParams(manifest, overrides = {}) {
  const params = {};
  for (const [name, spec] of Object.entries(manifest.params || {})) {
    params[name] = spec.default;
    const value = overrides[name];
    if (spec.tenantOverride && value !== undefined && typeof value === typeof spec.default) {
      if (typeof value !== 'number' || (Number.isFinite(value) && value > 0)) params[name] = value;
    }
  }
  return params;
}

function allowedExtensions(manifest, extensions = {}) {
  const allowed = manifest.tenantExtensions || {};
  return {
    extraChecklist: allowed.checklistItems ? extensions.extraChecklist : undefined,
    rules: allowed.datedRules ? extensions.rules : undefined,
    roles: allowed.roles ? extensions.roles : undefined,
    params: extensions.params,
  };
}

function createPackageRuntime(pkg) {
  const casetypeOf = (id) => {
    const casetype = id ? pkg.casetypes[id] : Object.values(pkg.casetypes)[0];
    if (!casetype) throw new Error(`Unknown case type ${id} in package ${pkg.manifest.id}`);
    return casetype;
  };
  const rulesFor = (casetypeId) =>
    pkg.rules.filter((rule) => !rule.casetypes || rule.casetypes.includes(casetypeId));

  function scopeFor(casetype, facts, extensions) {
    const $params = resolveParams(pkg.manifest, extensions.params);
    const derived = deriveValues(casetype.derived, { ...facts, $params });
    return { ...derived, $params };
  }

  /**
   * Evaluate a case completely.
   * @param {object} input { casetype?, facts, today?, extensions? }
   */
  function evaluateCase({ casetype: casetypeId, facts = {}, today, extensions: raw = {} } = {}) {
    const casetype = casetypeOf(casetypeId);
    const extensions = allowedExtensions(pkg.manifest, raw);
    const scope = scopeFor(casetype, facts, extensions);
    const checklist = checklistEngine.evaluateChecklist(casetype, facts, { scope, extensions });
    const findings = rulesEngine.evaluateRules(rulesFor(casetype.id), casetype, facts, {
      today,
      scope,
      extensions,
      context: { mandatoryOpen: checklist.mandatoryOpen },
    });
    const handovers = handoverEngine.evaluateHandover(pkg.handover, facts, findings, {
      scope,
      extensions,
    });
    const note = handoverEngine.handoverNote({ casetype, facts, checklist, findings, handovers });
    return { casetype: casetype.id, checklist, findings, handovers, note, scope };
  }

  return {
    pkg,
    manifest: pkg.manifest,
    casetype: casetypeOf,
    evaluateCase,
    checklist(facts, raw = {}, casetypeId) {
      const casetype = casetypeOf(casetypeId);
      const extensions = allowedExtensions(pkg.manifest, raw);
      const scope = scopeFor(casetype, facts, extensions);
      return checklistEngine.evaluateChecklist(casetype, facts, { scope, extensions });
    },
    rules(facts, { today, extensions: raw = {}, mandatoryOpen = 0, casetype: casetypeId } = {}) {
      const casetype = casetypeOf(casetypeId);
      const extensions = allowedExtensions(pkg.manifest, raw);
      const scope = scopeFor(casetype, facts, extensions);
      return rulesEngine.evaluateRules(rulesFor(casetype.id), casetype, facts, {
        today,
        scope,
        extensions,
        context: { mandatoryOpen },
      });
    },
    handover(facts, findings = [], raw = {}, casetypeId) {
      const casetype = casetypeOf(casetypeId);
      const extensions = allowedExtensions(pkg.manifest, raw);
      const scope = scopeFor(casetype, facts, extensions);
      return handoverEngine.evaluateHandover(pkg.handover, facts, findings, { scope, extensions });
    },
    note({ facts, checklist, findings, handovers, casetype: casetypeId }) {
      return handoverEngine.handoverNote({
        casetype: casetypeOf(casetypeId),
        facts,
        checklist,
        findings,
        handovers,
      });
    },
  };
}

module.exports = { createPackageRuntime, resolveParams, allowedExtensions };
