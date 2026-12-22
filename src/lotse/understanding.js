'use strict';

/**
 * Netzanschluss-Lotse: understanding of one turn.
 *
 * One structured language-model call per turn reads the new user message against the case facts
 * so far, the last turns and the Stadtwerk knowledge found for the question. It returns
 *   - the facts the message states (null = not mentioned in this message),
 *   - contradictions it sees (in the user's data or between Stadtwerk documents),
 *   - a graded assessment of the user's expertise for this message.
 * Nothing here decides deadlines, handovers or levels; that is deterministic code (rules.js,
 * handover.js, expertise.js). Facts are merged here; a changed value is kept as a contradiction
 * so the Lotse can ask which one is right.
 */

const ANLAGEN = [
  'pv',
  'balkon_pv',
  'speicher',
  'waermepumpe',
  'wallbox',
  'baustrom',
  'hausanschluss_neu',
  'leistungserhoehung',
  'sonstiges',
];

const num = { type: 'number', nullable: true };
const bool = { type: 'boolean', nullable: true };
const date = { type: 'string', nullable: true, description: 'Datum als YYYY-MM-DD, sonst null' };

const FACT_PROPERTIES = Object.freeze({
  vorhaben: { type: 'array', items: { type: 'string', enum: ANLAGEN } },
  pvLeistungKwp: num,
  wechselrichterKva: num,
  speicherKwh: num,
  speicherKw: num,
  speicherNetzbezug: bool,
  wallboxKw: num,
  waermepumpeKw: num,
  einspeisung: {
    type: 'string',
    nullable: true,
    enum: ['ueberschuss', 'voll', 'null_einspeisung', 'unbekannt'],
  },
  spannungsebene: {
    type: 'string',
    nullable: true,
    enum: ['niederspannung', 'mittelspannung', 'unbekannt'],
  },
  hausanschlussVorhanden: bool,
  anschlussnehmerBekannt: bool,
  anlagenadresseBekannt: bool,
  installateurBenannt: bool,
  installateurEingetragen: bool,
  datenblaetterVorhanden: bool,
  lageplanVorhanden: bool,
  zaehlerkonzeptGeklaert: bool,
  steuerbarkeitGeklaert: bool,
  geplanteInbetriebnahme: date,
  antragEingangsdatum: date,
  unterlagenVollstaendigDatum: date,
  anmeldungErfolgt: bool,
  bereitsInBetrieb: bool,
  mastrRegistriert: bool,
  flexiblerVertragThema: bool,
  kostenFrage: bool,
  beschwerdeOderStreit: bool,
  nutzerWuenschtUebergabe: bool,
});

const FACT_KEYS = Object.freeze(Object.keys(FACT_PROPERTIES));

const SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    facts: { type: 'object', properties: FACT_PROPERTIES },
    extraErledigt: {
      type: 'array',
      items: { type: 'string' },
      description: 'IDs der Stadtwerk-Prüfpunkte, die laut Nachricht erledigt sind.',
    },
    widersprueche: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          beschreibung: { type: 'string' },
          quelle: { type: 'string', enum: ['nutzer', 'stadtwerk'] },
        },
        required: ['beschreibung', 'quelle'],
      },
    },
    kernfrage: {
      type: 'string',
      description: 'Was der Nutzer in dieser Nachricht wissen oder erreichen will, ein Satz.',
    },
    expertise: {
      type: 'object',
      properties: {
        substance: { type: 'number' },
        precision: { type: 'number' },
        completeness: { type: 'number' },
        judgement: { type: 'number' },
        preference: {
          type: 'string',
          enum: ['unveraendert', 'mehr_erklaerung', 'kurz', 'standard'],
        },
      },
      required: ['substance', 'precision', 'completeness', 'judgement', 'preference'],
    },
  },
  required: ['facts', 'widersprueche', 'kernfrage', 'expertise'],
});

const INSTRUCTION = [
  'Du bist die Verstehenskomponente des Netzanschluss-Lotsen. Ein Mitarbeiter im Netz-Kundenservice eines Stadtwerks bespricht ein Netzanschlussbegehren eines Kunden.',
  'facts: Trage nur ein, was die aktuelle Nachricht ausdrücklich oder eindeutig aussagt. Alles andere ist null. Bereits bekannte Fakten nicht wiederholen, außer sie ändern sich.',
  'Unbekannt, unsicher oder "weiß ich nicht" ist immer null, niemals false. false nur, wenn die Nachricht das Gegenteil ausdrücklich sagt (z. B. "nicht eingetragen"). Hypothesen ("falls", "kommt der WR auf …?") ändern keine Fakten.',
  'Booleans wie anlagenadresseBekannt oder anschlussnehmerBekannt sagen nur, ob die Angabe vorliegt – übernimm niemals Namen, Adressen oder Kontaktdaten.',
  'Daten relativ zum heutigen Datum (today) in YYYY-MM-DD umrechnen. vorhaben enthält alle genannten Anlagentypen, auch bereits bekannte.',
  'flexiblerVertragThema, kostenFrage, beschwerdeOderStreit, nutzerWuenschtUebergabe nur true, wenn es in dieser Nachricht wirklich darum geht.',
  'widersprueche: quelle=nutzer, wenn Angaben des Nutzers nicht zusammenpassen (z. B. Wechselrichter größer als plausibel, Inbetriebnahme vor Anmeldung). quelle=stadtwerk nur, wenn sich die mitgelieferten Stadtwerk-Auszüge untereinander oder mit den Stadtwerk-Vorgaben (stadtwerkChecklist, stadtwerkRules) widersprechen, z. B. zwei verschiedene Anmeldewege. Nenne beide Fundstellen. Keine Vermutungen.',
  'expertise: Bewerte nur die aktuelle Nachricht des Nutzers, jeweils 0 bis 1. substance: wie viel fachlicher Inhalt (Gruß oder "ok" = 0). precision: Fachbegriffe richtig verwendet. completeness: relevante Angaben ohne Nachfrage geliefert. judgement: ordnet den Fall selbst ein (nennt Frist, Reihenfolge, nächsten Schritt). Grundlagenfragen ("Was ist kWp?") senken precision und judgement.',
  'preference: mehr_erklaerung oder kurz nur, wenn der Nutzer das ausdrücklich wünscht; standard, wenn er den Wunsch zurücknimmt; sonst unveraendert.',
].join('\n');

function buildPrompt({
  message,
  recentMessages = [],
  facts = {},
  tenantItems = [],
  tenantRules = [],
  knowledge = [],
  today,
}) {
  return JSON.stringify({
    instruction: INSTRUCTION,
    today,
    knownFacts: facts,
    stadtwerkChecklist: tenantItems.map((item) => ({
      id: item.id,
      label: item.label,
      ...(item.explain ? { text: item.explain } : {}),
      ...(item.source ? { source: item.source } : {}),
    })),
    stadtwerkRules: tenantRules.map(({ title, text, validFrom, validUntil, source }) => ({
      title,
      text,
      validFrom,
      validUntil,
      source,
    })),
    stadtwerkExcerpts: knowledge.map((k) => ({ title: k.title, text: k.text })),
    recentMessages: recentMessages.slice(-6),
    currentUserMessage: message,
  });
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function cleanValue(key, value) {
  if (value === null || value === undefined) return null;
  const spec = FACT_PROPERTIES[key];
  if (spec.type === 'number')
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  if (spec.type === 'boolean') return typeof value === 'boolean' ? value : null;
  if (key === 'vorhaben')
    return Array.isArray(value) ? [...new Set(value.filter((v) => ANLAGEN.includes(v)))] : null;
  if (spec.enum) return spec.enum.includes(value) ? value : null;
  if (spec.description?.startsWith('Datum')) return DATE_RE.test(value) ? value : null;
  return null;
}

const NUMBER_LABELS = Object.freeze({
  pvLeistungKwp: ['PV-Leistung', 'kWp'],
  wechselrichterKva: ['Wechselrichterleistung', 'kVA'],
  speicherKwh: ['Speicherkapazität', 'kWh'],
  speicherKw: ['Speicherleistung', 'kW'],
  wallboxKw: ['Wallbox-Leistung', 'kW'],
  waermepumpeKw: ['Wärmepumpen-Leistung', 'kW'],
  geplanteInbetriebnahme: ['geplante Inbetriebnahme', ''],
  antragEingangsdatum: ['Eingang des Antrags', ''],
});

/**
 * Merge the facts of a turn into the case facts.
 * @returns {{ facts, changes: Array<{key, from, to}> }}
 */
function mergeFacts(previous = {}, update = {}, extraDone = [], tenantItemIds = []) {
  const facts = { ...previous, extra: { ...(previous.extra || {}) } };
  const changes = [];
  for (const key of FACT_KEYS) {
    const value = cleanValue(key, update?.[key]);
    if (value === null) continue;
    if (key === 'vorhaben') {
      facts.vorhaben = [...new Set([...(previous.vorhaben || []), ...value])];
      continue;
    }
    const before = previous[key];
    if (before !== undefined && before !== null && before !== value && NUMBER_LABELS[key])
      changes.push({ key, from: before, to: value });
    facts[key] = value;
  }
  for (const id of Array.isArray(extraDone) ? extraDone : [])
    if (tenantItemIds.includes(id)) facts.extra[id] = true;
  return { facts, changes };
}

function changeContradictions(changes) {
  return changes.map(({ key, from, to }) => {
    const [label, unit] = NUMBER_LABELS[key];
    const suffix = unit ? ` ${unit}` : '';
    return {
      beschreibung: `Angabe geändert: ${label} zuerst ${from}${suffix}, jetzt ${to}${suffix} – welche gilt?`,
      quelle: 'nutzer',
    };
  });
}

function cleanContradictions(list) {
  return (Array.isArray(list) ? list : [])
    .filter((w) => w && typeof w.beschreibung === 'string' && w.beschreibung.trim())
    .map((w) => ({
      beschreibung: w.beschreibung.trim().slice(0, 400),
      quelle: w.quelle === 'stadtwerk' ? 'stadtwerk' : 'nutzer',
    }))
    .slice(0, 5);
}

/**
 * Run the understanding for one turn.
 * @param {object} input  { message, recentMessages, facts, tenantItems, knowledge, today }
 * @param {object} deps   { llm, llmOptions }
 */
async function understandTurn(input, { llm, llmOptions = {} }) {
  const raw = await llm.generateStructured(SCHEMA, buildPrompt(input), {
    phase: 'lotse_understanding',
    ...llmOptions,
  });
  const tenantItemIds = (input.tenantItems || []).map((item) => item.id);
  const { facts, changes } = mergeFacts(input.facts, raw?.facts, raw?.extraErledigt, tenantItemIds);
  const contradictions = [
    ...changeContradictions(changes),
    ...cleanContradictions(raw?.widersprueche),
  ];
  const expertise = raw?.expertise || {};
  return {
    facts,
    contradictions,
    question: typeof raw?.kernfrage === 'string' ? raw.kernfrage.slice(0, 400) : '',
    grade: {
      substance: expertise.substance,
      precision: expertise.precision,
      completeness: expertise.completeness,
      judgement: expertise.judgement,
      preference: expertise.preference === 'unveraendert' ? null : expertise.preference,
    },
  };
}

module.exports = {
  ANLAGEN,
  FACT_KEYS,
  SCHEMA,
  buildPrompt,
  mergeFacts,
  understandTurn,
  changeContradictions,
};
