'use strict';

/**
 * Netzanschluss-Lotse: handover triggers and the handover note.
 *
 * Triggers and default department names are data of the package `netz-anschluss-begleiten`
 * (packages/…/handover.yaml); the evaluation is the generic handover engine. A Stadtwerk names its
 * departments and changes the power threshold in its profile:
 * `profile.handover = { thresholdKw, departments: { netzplanung, vertrag, netzbetrieb, teamleitung } }`.
 */

const { lotsePackage, profileExtensions } = require('./package');

function evaluateHandover(facts = {}, findings = [], profile = {}) {
  return lotsePackage().handover(facts, findings, profileExtensions(profile));
}

function handoverNote({ facts = {}, checklist, findings = [], handovers = [] }) {
  return lotsePackage().note({ facts, checklist, findings, handovers });
}

module.exports = {
  get LABELS() {
    return Object.fromEntries(
      lotsePackage()
        .casetype()
        .types.map((t) => [t.id, t.label])
    );
  },
  get DEFAULT_DEPARTMENTS() {
    return lotsePackage().pkg.handover.roles;
  },
  evaluateHandover,
  handoverNote,
};
