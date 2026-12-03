'use strict';

// Review gates (RFP FR-GAT-001/002/003). The catalog is part of the tenant's versioned
// organisation model: each gate kind can be switched on or off and carries the evidence it needs,
// the decisions allowed at it, a deadline and an escalation path. The responsible role is the
// gate's own role or the function holding the gate right for the case's scope. Which gates a case
// must pass follows from case signals; model confidence never replaces a missing approval.

const { Errors } = require('moleculer');

const GATE_KINDS = [
  'low_confidence',
  'contradictory_evidence',
  'sensitive_data',
  'productive_change',
  'external_communication',
  'financial',
  'legal',
  'regulatory',
  'contractual',
];
const RELEVANCE = ['financial', 'legal', 'regulatory', 'contractual'];
// The decision set of the human review (hitl: approve, reject, request-info, defer, redirect).
const DECISIONS = ['approve', 'reject', 'request_info', 'defer', 'redirect'];
const LOW_CONFIDENCE = 0.6;

const DEFAULTS = {
  low_confidence: {
    requiredEvidence: ['Quelle, die die Einordnung trägt', 'bestätigte Zuständigkeit'],
    deadlineHours: 24,
    threshold: LOW_CONFIDENCE,
  },
  contradictory_evidence: {
    requiredEvidence: ['Entscheidung, welche Quelle gilt, mit Begründung'],
    deadlineHours: 24,
  },
  sensitive_data: {
    requiredEvidence: ['Zweck und Berechtigung der Verwendung'],
    deadlineHours: 24,
  },
  productive_change: {
    requiredEvidence: [
      'geprüfte Änderung mit Rückfallweg',
      'Freigabe der fachlich verantwortlichen Rolle',
    ],
    deadlineHours: 48,
  },
  external_communication: {
    requiredEvidence: ['geprüfter Entwurf', 'Belege zu jeder Tatsachenaussage'],
    deadlineHours: 24,
  },
  financial: { requiredEvidence: ['Betrag und Grundlage'], deadlineHours: 48 },
  legal: { requiredEvidence: ['rechtliche Grundlage'], deadlineHours: 72 },
  regulatory: { requiredEvidence: ['regulatorische Grundlage und Frist'], deadlineHours: 72 },
  contractual: { requiredEvidence: ['Vertragsstelle'], deadlineHours: 72 },
};

function invalid(message) {
  throw new Errors.MoleculerClientError(message, 422, 'ORG_MODEL_INVALID');
}

const text = (value, max = 200) =>
  String(value ?? '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, max);
const list = (value) => (Array.isArray(value) ? value : []);
const texts = (value) =>
  [
    ...new Set(
      list(value)
        .map((row) => text(row))
        .filter(Boolean)
    ),
  ].slice(0, 20);

// The configured catalog: every kind is present, on by default; a tenant entry overrides it.
function normalizeGates(input) {
  const rows = list(input);
  const configured = new Map();
  rows.forEach((row, index) => {
    if (!row || typeof row !== 'object' || !GATE_KINDS.includes(row.kind))
      invalid(`gates[${index}].kind muss eines von ${GATE_KINDS.join(', ')} sein.`);
    if (configured.has(row.kind)) invalid(`gates[${index}].kind ${row.kind} ist doppelt.`);
    const decisions = texts(row.allowedDecisions);
    const unknown = decisions.filter((decision) => !DECISIONS.includes(decision));
    if (unknown.length)
      invalid(`gates[${index}].allowedDecisions unbekannt: ${unknown.join(', ')}.`);
    const hours = row.deadlineHours == null ? null : Number(row.deadlineHours);
    if (hours != null && !(hours > 0 && hours <= 24 * 90))
      invalid(`gates[${index}].deadlineHours muss zwischen 0 und 2160 liegen.`);
    const threshold = row.threshold == null ? null : Number(row.threshold);
    if (threshold != null && !(threshold >= 0 && threshold <= 1))
      invalid(`gates[${index}].threshold muss zwischen 0 und 1 liegen.`);
    configured.set(row.kind, {
      enabled: row.enabled !== false,
      responsibleRole: text(row.responsibleRole),
      requiredEvidence: texts(row.requiredEvidence),
      allowedDecisions: decisions,
      deadlineHours: hours,
      escalation: text(row.escalation),
      threshold,
    });
  });
  return GATE_KINDS.map((kind) => {
    const base = DEFAULTS[kind];
    const own = configured.get(kind) || {};
    return {
      kind,
      enabled: own.enabled !== false,
      responsibleRole: own.responsibleRole || '',
      requiredEvidence: own.requiredEvidence?.length ? own.requiredEvidence : base.requiredEvidence,
      allowedDecisions: own.allowedDecisions?.length ? own.allowedDecisions : DECISIONS,
      deadlineHours: own.deadlineHours ?? base.deadlineHours,
      escalation: own.escalation || '',
      ...(kind === 'low_confidence' ? { threshold: own.threshold ?? base.threshold } : {}),
    };
  });
}

// Why a gate applies to the case, from its signals; null when it does not.
const TRIGGERS = {
  low_confidence: (signals, gate) => {
    if (signals.ownerGap) return 'Zuständigkeit nicht benannt';
    return Number.isFinite(signals.confidence) && signals.confidence < gate.threshold
      ? `Einordnungskonfidenz ${signals.confidence} unter ${gate.threshold}`
      : null;
  },
  contradictory_evidence: (signals) =>
    signals.contradictions > 0 ? `${signals.contradictions} widersprüchliche Quellen` : null,
  sensitive_data: (signals) => (signals.sensitive ? 'Fall enthält sensible Daten' : null),
  productive_change: (signals) =>
    signals.productiveChange ? 'Änderung in einem Fachsystem vorgesehen' : null,
  external_communication: (signals) =>
    signals.externalCommunication ? 'Schreiben an Dritte vorgesehen' : null,
};
function trigger(gate, signals) {
  const own = TRIGGERS[gate.kind];
  if (own) return own(signals, gate);
  return signals.relevance.includes(gate.kind) ? `${gate.kind} relevant` : null;
}

// Case signals from the case view and the turn (all optional): confidence and owner gap of the
// envelope, contradicting sources, sensitivity, planned productive change, outbound communication
// and the relevance the case update named.
function caseSignals(view = {}, turn = {}) {
  const envelope = view.envelope || {};
  return {
    confidence: Number.isFinite(envelope.confidence) ? envelope.confidence : null,
    ownerGap: Boolean(envelope.route?.ownerGap),
    contradictions: list(view.sourceComparison).filter((row) => row.relation === 'contradicts')
      .length,
    sensitive: Boolean(turn.sensitive),
    productiveChange: Boolean(turn.productiveChange),
    externalCommunication: Boolean(turn.externalCommunication),
    relevance: [...list(envelope.relevance), ...list(turn.relevance)].filter((row) =>
      RELEVANCE.includes(row)
    ),
  };
}

// Signals given directly (API): the same fields, normalised.
function signalsOf(input = {}) {
  const value = input && typeof input === 'object' ? input : {};
  const confidence = Number(value.confidence);
  return {
    confidence: value.confidence != null && Number.isFinite(confidence) ? confidence : null,
    ownerGap: value.ownerGap === true,
    contradictions: Math.max(0, Math.trunc(Number(value.contradictions) || 0)),
    sensitive: value.sensitive === true,
    productiveChange: value.productiveChange === true,
    externalCommunication: value.externalCommunication === true,
    relevance: list(value.relevance).filter((row) => RELEVANCE.includes(row)),
  };
}

// The gates the case must pass, each with responsible role, required evidence, allowed decisions,
// deadline and escalation (FR-GAT-002). The role holding the gate right for the scope fills an
// unset responsible role; without one the gate names the gap.
function requiredGates(catalog, signals, { resolved = null, now = Date.now() } = {}) {
  const gateHolder = [
    resolved?.primary,
    ...list(resolved?.deputies),
    ...list(resolved?.competences),
  ]
    .filter(Boolean)
    .find((row) => list(row.rights).includes('gate'));
  return catalog
    .filter((gate) => gate.enabled)
    .map((gate) => ({ gate, reason: trigger(gate, signals) }))
    .filter((row) => row.reason)
    .map(({ gate, reason }) => {
      const responsibleRole = gate.responsibleRole || gateHolder?.function || '';
      return {
        kind: gate.kind,
        reason,
        responsibleRole,
        roleGap: !responsibleRole,
        requiredEvidence: gate.requiredEvidence,
        allowedDecisions: gate.allowedDecisions,
        dueBy: new Date(now + gate.deadlineHours * 3600 * 1000).toISOString(),
        escalation: gate.escalation || resolved?.escalation || '',
        // FR-GAT-003: confidence never stands in for the approval.
        approval: 'required',
      };
    });
}

module.exports = {
  DECISIONS,
  GATE_KINDS,
  RELEVANCE,
  caseSignals,
  normalizeGates,
  requiredGates,
  signalsOf,
};
