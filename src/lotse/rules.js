'use strict';

/**
 * Netzanschluss-Lotse: deadline and sequence rules.
 *
 * Deadlines and sequences are fixed rules with their legal basis, never estimated by the language
 * model. A rule reads only the structured case facts and the evaluation date. Every rule carries
 * `review: 'entwurf'` until a subject-matter expert has signed it off; the answer then says so
 * ("Regel noch nicht fachlich abgenommen"), so nothing unreviewed is presented as confirmed.
 *
 * A Stadtwerk adds dated rules of its own through its profile (`profile.rules`), e.g. a new TAB
 * supplement from a cut-off date or a transition period. Such a rule is reported when it is in
 * force on the evaluation date or on the planned commissioning date, and it is flagged when the
 * cut-off date falls between the two ("Stichtag liegt vor der geplanten Inbetriebnahme").
 */

const SMALL_PLANT_KW = 30; // § 8 Abs. 1 Satz 2 EEG 2023
const CONTROLLABLE_KW = 4.2; // § 14a EnWG, BNetzA BK6-22-300

const EEG_TYPES = ['pv', 'balkon_pv', 'speicher'];
const DAY_MS = 86400000;

function parseDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(value)) return null;
  const date = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

const iso = (date) => date.toISOString().slice(0, 10);
const addDays = (date, days) => new Date(date.getTime() + days * DAY_MS);
function addMonths(date, months) {
  const result = new Date(date.getTime());
  result.setUTCMonth(result.getUTCMonth() + months);
  return result;
}

const types = (facts) => (Array.isArray(facts.vorhaben) ? facts.vorhaben : []);
const hasAny = (facts, list) => types(facts).some((type) => list.includes(type));

/** Installed generation power that § 8 Abs. 1 Satz 2 EEG counts (kWp, else inverter kVA). */
function generationKw(facts) {
  const values = [facts.pvLeistungKwp, facts.wechselrichterKva].filter(
    (v) => typeof v === 'number' && Number.isFinite(v)
  );
  return values.length ? Math.max(...values) : null;
}

function smallPlant(facts) {
  const kw = generationKw(facts);
  return kw !== null && kw <= SMALL_PLANT_KW && facts.hausanschlussVorhanden === true;
}

function finding(rule, fields) {
  return {
    ruleId: rule.id,
    kind: rule.kind,
    title: rule.title,
    basis: rule.basis,
    review: rule.review,
    severity: 'info',
    ...fields,
  };
}

function dueState(due, today) {
  const days = Math.round((due.getTime() - today.getTime()) / DAY_MS);
  if (days < 0) return { severity: 'kritisch', daysLeft: days };
  if (days <= 14) return { severity: 'warnung', daysLeft: days };
  return { severity: 'info', daysLeft: days };
}

const RULES = Object.freeze([
  {
    id: 'eeg_8_5_zeitplan',
    kind: 'frist',
    title: 'Zeitplan für die Bearbeitung',
    basis: '§ 8 Abs. 5 Satz 1 EEG 2023',
    review: 'entwurf',
    evaluate(facts, today) {
      if (!hasAny(facts, EEG_TYPES)) return null;
      const received = parseDate(facts.antragEingangsdatum);
      if (!received) return null;
      const small = smallPlant(facts);
      const base = {
        message:
          'Nach Eingang des Netzanschlussbegehrens muss der Netzbetreiber unverzüglich einen genauen Zeitplan für die Bearbeitung übermitteln, mit den Arbeitsschritten und den noch benötigten Informationen.',
        startDate: iso(received),
      };
      if (!small) return finding(this, base);
      const due = addMonths(received, 1);
      return finding(this, {
        ...base,
        ...dueState(due, today),
        dueDate: iso(due),
        message: `${base.message} Bei Anlagen bis 30 kW auf einem Grundstück mit bestehendem Anschluss gilt: Kommt der Zeitplan nicht innerhalb eines Monats, darf die Anlage nach den maßgeblichen Regeln angeschlossen werden (§ 8 Abs. 5 EEG 2023).`,
      });
    },
  },
  {
    id: 'eeg_8_6_netzvertraeglichkeit',
    kind: 'frist',
    title: 'Ergebnis der Netzverträglichkeitsprüfung',
    basis: '§ 8 Abs. 6 Satz 1 und Abs. 7 EEG 2023',
    review: 'entwurf',
    evaluate(facts, today) {
      if (!hasAny(facts, EEG_TYPES)) return null;
      const complete = parseDate(facts.unterlagenVollstaendigDatum);
      if (!complete) {
        if (!parseDate(facts.antragEingangsdatum)) return null;
        return finding(this, {
          severity: 'info',
          message:
            'Die Frist für das Prüfergebnis beginnt erst, wenn die erforderlichen Informationen vollständig vorliegen. Solange Unterlagen fehlen, läuft sie nicht.',
        });
      }
      const small = smallPlant(facts) && complete >= parseDate('2025-01-01');
      const due = small ? addMonths(complete, 1) : addDays(complete, 56);
      return finding(this, {
        ...dueState(due, today),
        startDate: iso(complete),
        dueDate: iso(due),
        message: small
          ? 'Anlage bis 30 kW: Das Ergebnis der Netzverträglichkeitsprüfung ist spätestens einen Monat nach Eingang der erforderlichen Informationen fällig (§ 8 Abs. 7 EEG 2023).'
          : 'Der Netzbetreiber muss spätestens acht Wochen nach Eingang der erforderlichen Informationen das Ergebnis der Netzverträglichkeitsprüfung mitteilen – mit Zeitplan für den Anschluss und Kostenvoranschlag.',
      });
    },
  },
  {
    id: 'mastrv_5_registrierung',
    kind: 'frist',
    title: 'Registrierung im Marktstammdatenregister',
    basis: '§ 5 Abs. 5 MaStRV',
    review: 'entwurf',
    evaluate(facts, today) {
      if (!hasAny(facts, EEG_TYPES)) return null;
      if (facts.mastrRegistriert === true) return null;
      const start = parseDate(facts.geplanteInbetriebnahme);
      if (!start) return null;
      const due = addMonths(start, 1);
      return finding(this, {
        ...dueState(due, today),
        startDate: iso(start),
        dueDate: iso(due),
        message:
          'Anlage und Speicher müssen innerhalb eines Monats nach Inbetriebnahme im Marktstammdatenregister registriert sein; eine Registrierung vorab ist möglich. Bei Versäumnis droht der Verlust der Vergütung.',
      });
    },
  },
  {
    id: 'enwg_14a_steuerbar',
    kind: 'hinweis',
    title: 'Steuerbare Verbrauchseinrichtung (§ 14a)',
    basis: '§ 14a EnWG; BNetzA BK6-22-300',
    review: 'entwurf',
    evaluate(facts) {
      const devices = [];
      if (types(facts).includes('wallbox') && Number(facts.wallboxKw) > CONTROLLABLE_KW)
        devices.push(`Wallbox (${facts.wallboxKw} kW)`);
      if (types(facts).includes('waermepumpe') && Number(facts.waermepumpeKw) > CONTROLLABLE_KW)
        devices.push(`Wärmepumpe (${facts.waermepumpeKw} kW)`);
      if (
        types(facts).includes('speicher') &&
        facts.speicherNetzbezug === true &&
        Number(facts.speicherKw) > CONTROLLABLE_KW
      )
        devices.push(`netzladender Speicher (${facts.speicherKw} kW)`);
      if (!devices.length) return null;
      return finding(this, {
        severity: facts.steuerbarkeitGeklaert === true ? 'info' : 'warnung',
        message: `${devices.join(', ')}: über 4,2 kW gilt das Gerät als steuerbare Verbrauchseinrichtung. Es muss beim Netzbetreiber angemeldet und steuerbar angebunden werden.`,
      });
    },
  },
  {
    id: 'reihenfolge_anmeldung_vor_betrieb',
    kind: 'reihenfolge',
    title: 'Anmeldung vor Inbetriebnahme',
    basis: 'TAB des Netzbetreibers (BDEW-Muster TAB 2023); § 8 Abs. 5/6 EEG 2023',
    review: 'entwurf',
    evaluate(facts) {
      if (facts.bereitsInBetrieb !== true || facts.anmeldungErfolgt === true) return null;
      return finding(this, {
        severity: 'kritisch',
        message:
          'Die Anlage ist laut Angabe schon in Betrieb, aber noch nicht angemeldet. Die Reihenfolge ist umgekehrt: erst anmelden und Rückmeldung des Netzbetreibers abwarten, dann in Betrieb nehmen.',
      });
    },
  },
  {
    id: 'reihenfolge_installateur',
    kind: 'reihenfolge',
    title: 'Arbeiten nur durch eingetragenes Installationsunternehmen',
    basis: '§ 13 Abs. 2 NAV',
    review: 'entwurf',
    evaluate(facts) {
      if (facts.installateurEingetragen !== false) return null;
      return finding(this, {
        severity: 'warnung',
        message:
          'Das genannte Unternehmen ist nicht im Installateurverzeichnis eingetragen. Arbeiten an der Kundenanlage darf nur ein eingetragenes Unternehmen ausführen – das muss vor Beginn der Arbeiten geklärt sein.',
      });
    },
  },
  {
    id: 'reihenfolge_unterlagen_vor_pruefung',
    kind: 'reihenfolge',
    title: 'Vollständige Unterlagen vor der Prüfung',
    basis: '§ 8 Abs. 6 Satz 1 EEG 2023',
    review: 'entwurf',
    evaluate(facts, _today, context = {}) {
      if (!context.mandatoryOpen || !parseDate(facts.antragEingangsdatum)) return null;
      if (parseDate(facts.unterlagenVollstaendigDatum)) return null;
      return finding(this, {
        severity: 'info',
        message: `Es fehlen noch ${context.mandatoryOpen} Pflichtangaben. Erst wenn sie vorliegen, kann der Netzbetreiber prüfen – und erst dann beginnt die Prüffrist.`,
      });
    },
  },
]);

/** Dated rules of the Stadtwerk: { id, title, text, validFrom?, validUntil?, appliesTo?, source? }. */
function tenantRuleFindings(facts, today, profile = {}) {
  const list = Array.isArray(profile.rules) ? profile.rules : [];
  const planned = parseDate(facts.geplanteInbetriebnahme);
  const findings = [];
  for (const rule of list) {
    if (!rule || typeof rule.id !== 'string' || typeof rule.text !== 'string') continue;
    if (Array.isArray(rule.appliesTo) && rule.appliesTo.length && !hasAny(facts, rule.appliesTo))
      continue;
    const from = parseDate(rule.validFrom);
    const until = parseDate(rule.validUntil);
    const inForce = (date) => date && (!from || date >= from) && (!until || date <= until);
    const now = inForce(today);
    const atStart = inForce(planned);
    if (!now && !atStart) continue;
    const crossesCutoff = Boolean(
      planned && from && today < from && planned >= from && !(until && planned > until)
    );
    const endsBefore = Boolean(planned && until && today <= until && planned > until);
    let severity = 'info';
    if (crossesCutoff || endsBefore) severity = 'warnung';
    findings.push({
      ruleId: `sw_${rule.id}`,
      kind: 'stadtwerk',
      title: rule.title || rule.id,
      basis: rule.source || 'Unterlagen des Stadtwerks',
      review: rule.review === 'freigegeben' ? 'freigegeben' : 'entwurf',
      severity,
      validFrom: rule.validFrom || null,
      validUntil: rule.validUntil || null,
      message: [
        rule.text,
        crossesCutoff
          ? `Achtung: Die Regel gilt ab ${rule.validFrom}, also vor der geplanten Inbetriebnahme am ${iso(planned)}.`
          : '',
        endsBefore
          ? `Achtung: Die Regel gilt nur bis ${rule.validUntil}, die Inbetriebnahme ist für ${iso(planned)} geplant.`
          : '',
      ]
        .filter(Boolean)
        .join(' '),
    });
  }
  return findings;
}

const SEVERITY_RANK = { kritisch: 0, warnung: 1, info: 2 };

/**
 * Evaluate all rules for the case.
 * @param {object} facts   Case facts.
 * @param {object} [options] { today: 'YYYY-MM-DD'|Date, profile, mandatoryOpen }
 */
function evaluateRules(facts = {}, options = {}) {
  const today =
    options.today instanceof Date
      ? new Date(`${iso(options.today)}T00:00:00Z`)
      : parseDate(options.today) || new Date(`${iso(new Date())}T00:00:00Z`);
  const context = { mandatoryOpen: options.mandatoryOpen || 0 };
  const findings = [
    ...RULES.map((rule) => rule.evaluate(facts, today, context)).filter(Boolean),
    ...tenantRuleFindings(facts, today, options.profile),
  ];
  return findings.sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      String(a.dueDate || '9999').localeCompare(String(b.dueDate || '9999'))
  );
}

module.exports = {
  RULES,
  SMALL_PLANT_KW,
  CONTROLLABLE_KW,
  evaluateRules,
  generationKw,
  parseDate,
};
