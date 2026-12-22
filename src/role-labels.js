'use strict';

// Readable German names for access-role ids (ROLE_*), for every text a person reads: answers,
// notes and case sections name a role by its label, never by its internal id (UAT IR-005
// recheck: "ROLE_TENANT_ADMIN" appeared verbatim in an answer). The ids stay unchanged in stored
// items, permissions and API fields. A role id without a label is shown in a readable form of the
// id itself; any other value (a function name from the organisation model, a free text) passes
// through unchanged. A pure format mapping, no reading of user wording.

const ROLE_LABELS = Object.freeze({
  ROLE_USER: 'Anwender',
  ROLE_TENANT_ADMIN: 'Mandanten-Administration',
  ROLE_ADMIN: 'Plattform-Administration',
  ROLE_UTILITY_HQ: 'Unternehmenszentrale',
  ROLE_PROCESS_OWNER: 'Prozessverantwortung',
  ROLE_MARKET_COMMUNICATION: 'Marktkommunikation',
  ROLE_MARKET_MASTER_DATA: 'Marktstammdaten',
  ROLE_EDM: 'Energiedatenmanagement',
  ROLE_METERING_MSB: 'Messstellenbetrieb',
  ROLE_EXTERNAL_ADVISOR_LIMITED: 'externe Beratung (eingeschränkt)',
  ROLE_SUPPORT_READONLY: 'Support (nur lesend)',
  ROLE_NETZPLANUNG: 'Netzplanung',
  ROLE_NETZBETRIEB: 'Netzbetrieb',
  ROLE_NETZFUEHRUNG: 'Netzführung',
  ROLE_NETZSTRATEGIE: 'Netzstrategie',
  ROLE_ANSCHLUSSWESEN: 'Anschlusswesen',
  ROLE_GRID_CONNECTION: 'Netzanschluss',
  ROLE_GRID_OPERATIONS: 'Netzbetrieb',
  ROLE_GRID_PLANNING: 'Netzplanung',
  ROLE_GRID_OPERATOR: 'Netzbetreiber',
  ROLE_ASSET_MANAGEMENT: 'Asset-Management',
  ROLE_ASSET_PLANNING: 'Asset-Planung',
  ROLE_MANAGEMENT: 'Geschäftsführung',
  ROLE_MANAGEMENT_READ: 'Geschäftsführung (lesend)',
  ROLE_CONTROLLING: 'Controlling',
  ROLE_FINANCE: 'Finanzen',
  ROLE_BILLING: 'Abrechnung',
  ROLE_COMPLIANCE: 'Compliance',
  ROLE_REGULATORY: 'Regulierungsmanagement',
  ROLE_CUSTOMER_SERVICE: 'Kundenservice',
  ROLE_LIEFERANT: 'Lieferant',
  ROLE_VNB: 'Verteilnetzbetreiber',
  ROLE_DV: 'Direktvermarktung',
});

const ROLE_PREFIX = 'ROLE_';

// ROLE_SYN_TEAM -> "Syn Team": the id without prefix, words capitalised.
function readableId(id) {
  return id
    .slice(ROLE_PREFIX.length)
    .split('_')
    .filter(Boolean)
    .map((word) => word.charAt(0) + word.slice(1).toLocaleLowerCase('de'))
    .join(' ');
}

function roleLabel(role) {
  const value = String(role ?? '').trim();
  if (Object.hasOwn(ROLE_LABELS, value)) return ROLE_LABELS[value];
  if (!value.startsWith(ROLE_PREFIX)) return value;
  return readableId(value) || value;
}

// Several roles as one readable list; labels shared by two ids are named once.
function roleLabels(roles) {
  const values = Array.isArray(roles) ? roles : [roles];
  return [...new Set(values.map(roleLabel).filter(Boolean))];
}

module.exports = { ROLE_LABELS, roleLabel, roleLabels };
