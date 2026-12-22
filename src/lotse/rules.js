'use strict';

/**
 * Netzanschluss-Lotse: deadline and sequence rules.
 *
 * The rules are data of the package `netz-anschluss-begleiten` (packages/…/rules) with their legal
 * basis and review state; the evaluation is the generic rule engine. A Stadtwerk adds dated rules
 * of its own through its profile (`profile.rules`).
 */

const { lotsePackage, profileExtensions } = require('./package');
const { parseDate } = require('../case-engines/conditions');

/**
 * @param {object} facts   Case facts.
 * @param {object} [options] { today: 'YYYY-MM-DD'|Date, profile, mandatoryOpen }
 */
function evaluateRules(facts = {}, options = {}) {
  return lotsePackage().rules(facts, {
    today: options.today,
    mandatoryOpen: options.mandatoryOpen || 0,
    extensions: profileExtensions(options.profile),
  });
}

module.exports = {
  get RULES() {
    return lotsePackage().pkg.rules;
  },
  evaluateRules,
  parseDate,
};
