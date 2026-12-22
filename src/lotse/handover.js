'use strict';

/**
 * Netzanschluss-Lotse: fixed handover triggers and the handover note.
 *
 * The Lotse supports a customer-service clerk; some cases belong to the specialist department.
 * The triggers are fixed and read only the structured case facts and the rule findings – no
 * keyword matching on the raw text. The understanding (language model) fills the facts; whether a
 * fact leads to a handover is decided here.
 *
 * A Stadtwerk can name its departments and change the power threshold in its profile:
 * `profile.handover = { thresholdKw, departments: { netzplanung, vertrieb, netzbetrieb, teamleitung } }`.
 */

const { generationKw, SMALL_PLANT_KW } = require('./rules');

const DEFAULT_DEPARTMENTS = Object.freeze({
  netzplanung: 'Netzplanung',
  vertrag: 'Fachbereich Netzanschluss / Verträge',
  netzbetrieb: 'Netzbetrieb / Messwesen',
  teamleitung: 'Teamleitung Netz-Kundenservice',
});

function departments(profile = {}) {
  return { ...DEFAULT_DEPARTMENTS, ...(profile.handover?.departments || {}) };
}

function threshold(profile = {}) {
  const value = Number(profile.handover?.thresholdKw);
  return Number.isFinite(value) && value > 0 ? value : SMALL_PLANT_KW;
}

const TRIGGERS = Object.freeze([
  {
    id: 'leistung_ueber_schwelle',
    department: 'netzplanung',
    check(facts, _findings, profile) {
      const kw = generationKw(facts);
      const limit = threshold(profile);
      if (kw === null || kw <= limit) return null;
      return `Erzeugungsleistung ${kw} kW über ${limit} kW: individuelle Netzverträglichkeitsprüfung.`;
    },
  },
  {
    id: 'mittelspannung',
    department: 'netzplanung',
    check: (facts) =>
      facts.spannungsebene === 'mittelspannung'
        ? 'Anschluss in der Mittelspannung: Netzplanung prüft Anschlusspunkt und Netzrückwirkungen.'
        : null,
  },
  {
    id: 'flexibler_netzanschluss',
    department: 'vertrag',
    check: (facts) =>
      facts.flexiblerVertragThema === true
        ? 'Flexibler Netzanschlussvertrag angefragt: das Angebot macht nur der Fachbereich.'
        : null,
  },
  {
    id: 'kosten_bkz',
    department: 'vertrag',
    check: (facts) =>
      facts.kostenFrage === true
        ? 'Frage nach Kosten oder Baukostenzuschuss: verbindliche Auskunft nur durch den Fachbereich.'
        : null,
  },
  {
    id: 'betrieb_ohne_anmeldung',
    department: 'netzbetrieb',
    check: (_facts, findings) =>
      findings.some((f) => f.ruleId === 'reihenfolge_anmeldung_vor_betrieb')
        ? 'Anlage ist ohne Anmeldung in Betrieb: Netzbetrieb/Messwesen muss den Fall aufnehmen.'
        : null,
  },
  {
    id: 'widerspruch_unterlagen',
    department: 'vertrag',
    check: (facts) =>
      (facts.widersprueche || []).some((w) => w && w.quelle === 'stadtwerk')
        ? 'Die Unterlagen des Stadtwerks widersprechen sich: der Fachbereich muss klären, was gilt.'
        : null,
  },
  {
    id: 'beschwerde',
    department: 'teamleitung',
    check: (facts) =>
      facts.beschwerdeOderStreit === true
        ? 'Beschwerde oder Streitfall: an die Teamleitung.'
        : null,
  },
  {
    id: 'wunsch_nutzer',
    department: 'netzplanung',
    check: (facts) =>
      facts.nutzerWuenschtUebergabe === true ? 'Übergabe ausdrücklich gewünscht.' : null,
  },
]);

/** @returns {Array<{ id, department, departmentLabel, reason }>} */
function evaluateHandover(facts = {}, findings = [], profile = {}) {
  const names = departments(profile);
  const result = [];
  for (const trigger of TRIGGERS) {
    const reason = trigger.check(facts, findings, profile);
    if (!reason) continue;
    result.push({
      id: trigger.id,
      department: trigger.department,
      departmentLabel: names[trigger.department] || trigger.department,
      reason,
    });
  }
  return result;
}

const LABELS = Object.freeze({
  pv: 'PV-Anlage',
  balkon_pv: 'Steckersolargerät',
  speicher: 'Speicher',
  waermepumpe: 'Wärmepumpe',
  wallbox: 'Wallbox',
  baustrom: 'Baustrom',
  hausanschluss_neu: 'neuer Hausanschluss',
  leistungserhoehung: 'Leistungserhöhung',
  sonstiges: 'Sonstiges',
});

function factLines(facts) {
  const lines = [];
  const add = (label, value, unit = '') => {
    if (value !== null && value !== undefined && value !== '')
      lines.push(`- ${label}: ${value}${unit}`);
  };
  add('Vorhaben', (facts.vorhaben || []).map((t) => LABELS[t] || t).join(', '));
  add('PV-Modulleistung', facts.pvLeistungKwp, ' kWp');
  add('Wechselrichter', facts.wechselrichterKva, ' kVA');
  add('Speicher', facts.speicherKwh, ' kWh');
  add('Speicherleistung', facts.speicherKw, ' kW');
  add('Wallbox', facts.wallboxKw, ' kW');
  add('Wärmepumpe', facts.waermepumpeKw, ' kW');
  add(
    'Einspeisung',
    facts.einspeisung && facts.einspeisung !== 'unbekannt' ? facts.einspeisung : null
  );
  add(
    'Spannungsebene',
    facts.spannungsebene && facts.spannungsebene !== 'unbekannt' ? facts.spannungsebene : null
  );
  add('Eingang Netzanschlussbegehren', facts.antragEingangsdatum);
  add('Unterlagen vollständig seit', facts.unterlagenVollstaendigDatum);
  add('Geplante Inbetriebnahme', facts.geplanteInbetriebnahme);
  return lines;
}

/**
 * The handover note the clerk forwards to the department. It carries the case facts, the open
 * checklist items, the deadlines and the reasons – no conversation text and no personal data
 * beyond what the clerk entered as facts.
 */
function handoverNote({ facts = {}, checklist, findings = [], handovers = [] }) {
  if (!handovers.length) return null;
  const targets = [...new Set(handovers.map((h) => h.departmentLabel))];
  const lines = [`**Übergabenotiz an: ${targets.join(', ')}**`, '', '*Anlass*'];
  for (const h of handovers) lines.push(`- ${h.reason}`);
  const facts_ = factLines(facts);
  if (facts_.length) lines.push('', '*Eckdaten*', ...facts_);
  const open = (checklist?.open || []).filter((item) => item.mandatory);
  if (open.length) lines.push('', '*Noch offen*', ...open.map((item) => `- ${item.label}`));
  const deadlines = findings.filter((f) => f.dueDate);
  if (deadlines.length)
    lines.push(
      '',
      '*Fristen*',
      ...deadlines.map((f) => `- ${f.title}: bis ${f.dueDate} (${f.basis})`)
    );
  const contradictions = (facts.widersprueche || []).filter((w) => w?.beschreibung);
  if (contradictions.length)
    lines.push('', '*Unstimmigkeiten*', ...contradictions.map((w) => `- ${w.beschreibung}`));
  return lines.join('\n');
}

module.exports = { TRIGGERS, DEFAULT_DEPARTMENTS, evaluateHandover, handoverNote, LABELS };
