'use strict';

/**
 * Netzanschluss-Lotse: checklist for a grid connection request (Netzanschlussbegehren).
 *
 * The items follow the nationwide registration form (VDE-AR-N 4100/4105, Anhang E) that grid
 * operators publish with their TAB. An item applies to a case by the project types in the case
 * facts; its state comes from those facts only (the facts are extracted by the language model, the
 * evaluation here is deterministic). A Stadtwerk adds its own items through its profile
 * (`profile.extraChecklist`), e.g. a form of its own or a meter-place requirement.
 *
 * Each item carries a short explanation for a junior user (`explain`) and the question the Lotse
 * asks (`ask`). `order` is the processing order: what has to be clear first comes first.
 */

const GENERATION = ['pv', 'speicher', 'balkon_pv'];
const CONSUMERS = ['waermepumpe', 'wallbox'];
const ALL = [...GENERATION, ...CONSUMERS, 'baustrom', 'hausanschluss_neu', 'leistungserhoehung'];

const known = (value) => value !== null && value !== undefined && value !== '';
const yes = (value) => value === true;

const ITEMS = Object.freeze([
  {
    id: 'vorhaben',
    order: 1,
    label: 'Art des Vorhabens',
    appliesTo: 'always',
    mandatory: true,
    done: (f) => Array.isArray(f.vorhaben) && f.vorhaben.length > 0,
    explain:
      'Was soll angeschlossen werden (z. B. PV-Anlage, Speicher, Wallbox)? Davon hängt ab, welche Unterlagen und Regeln gelten.',
    ask: 'Was genau soll angeschlossen oder geändert werden?',
  },
  {
    id: 'anlagenadresse',
    order: 2,
    label: 'Anschlussort (Anlagenadresse)',
    appliesTo: 'always',
    mandatory: true,
    done: (f) => yes(f.anlagenadresseBekannt),
    explain:
      'Der Netzbetreiber prüft den Anschluss immer für einen konkreten Ort; ohne Adresse kann er nicht prüfen, ob das Netz dort reicht.',
    ask: 'Liegt die Anlagenadresse vor?',
  },
  {
    id: 'anschlussnehmer',
    order: 3,
    label: 'Anschlussnehmer (Eigentümer bzw. dessen Zustimmung)',
    appliesTo: 'always',
    mandatory: true,
    done: (f) => yes(f.anschlussnehmerBekannt),
    explain:
      'Anschlussnehmer ist der Eigentümer des Grundstücks. Stellt jemand anderes den Antrag (z. B. Mieter), braucht es die Zustimmung des Eigentümers.',
    ask: 'Ist klar, wer Anschlussnehmer ist – und ob der Eigentümer zustimmt, falls jemand anderes anmeldet?',
  },
  {
    id: 'pv_leistung',
    order: 4,
    label: 'PV-Modulleistung (kWp)',
    appliesTo: ['pv', 'balkon_pv'],
    mandatory: true,
    done: (f) => known(f.pvLeistungKwp),
    explain:
      'Die Modulleistung in kWp ist die Größe der Anlage. Bis 30 kW gelten vereinfachte Regeln (§ 8 Abs. 1 Satz 2 EEG), darüber prüft der Netzbetreiber genauer.',
    ask: 'Wie groß ist die PV-Anlage in kWp?',
  },
  {
    id: 'wechselrichter',
    order: 5,
    label: 'Wechselrichterleistung (kVA)',
    appliesTo: ['pv', 'speicher'],
    mandatory: true,
    done: (f) => known(f.wechselrichterKva),
    explain:
      'Der Wechselrichter bestimmt, wie viel Leistung tatsächlich ins Netz fließen kann. Für die Netzprüfung zählt oft diese Zahl, nicht die kWp.',
    ask: 'Welche Leistung haben die Wechselrichter (kVA)?',
  },
  {
    id: 'speicher',
    order: 6,
    label: 'Speicher: Kapazität, Leistung, Betriebsweise',
    appliesTo: ['speicher'],
    mandatory: true,
    done: (f) => known(f.speicherKwh) && known(f.speicherKw),
    explain:
      'Beim Speicher zählen Kapazität (kWh), Lade-/Entladeleistung (kW) und ob er nur PV-Strom speichert oder auch aus dem Netz lädt.',
    ask: 'Welche Kapazität und Leistung hat der Speicher, und lädt er auch aus dem Netz?',
  },
  {
    id: 'einspeisung',
    order: 7,
    label: 'Einspeiseart (Überschuss / Volleinspeisung)',
    appliesTo: ['pv'],
    mandatory: true,
    done: (f) => known(f.einspeisung) && f.einspeisung !== 'unbekannt',
    explain:
      'Überschusseinspeisung: erst selbst verbrauchen, den Rest einspeisen. Volleinspeisung: alles ins Netz. Das ändert Zählerkonzept und Vergütung.',
    ask: 'Soll Überschuss eingespeist werden oder alles (Volleinspeisung)?',
  },
  {
    id: 'verbraucher_leistung',
    order: 8,
    label: 'Leistung der Wallbox / Wärmepumpe (kW)',
    appliesTo: CONSUMERS,
    mandatory: true,
    done: (f) =>
      (!(f.vorhaben || []).includes('wallbox') || known(f.wallboxKw)) &&
      (!(f.vorhaben || []).includes('waermepumpe') || known(f.waermepumpeKw)),
    explain:
      'Ab 4,2 kW gilt ein Gerät als steuerbare Verbrauchseinrichtung nach § 14a EnWG – dann muss es steuerbar sein und angemeldet werden.',
    ask: 'Welche Anschlussleistung hat die Wallbox bzw. Wärmepumpe (kW)?',
  },
  {
    id: 'steuerbarkeit_14a',
    order: 9,
    label: 'Steuerbarkeit nach § 14a EnWG geklärt',
    appliesTo: ['speicher', ...CONSUMERS],
    mandatory: false,
    done: (f) => yes(f.steuerbarkeitGeklaert),
    explain:
      'Neue Wallboxen, Wärmepumpen und netzladende Speicher über 4,2 kW müssen vom Netzbetreiber steuerbar sein. Dafür gibt es reduzierte Netzentgelte.',
    ask: 'Ist geklärt, wie das Gerät nach § 14a steuerbar angebunden wird?',
  },
  {
    id: 'hausanschluss',
    order: 10,
    label: 'Hausanschluss vorhanden / ausreichend',
    appliesTo: 'always',
    mandatory: true,
    done: (f) => known(f.hausanschlussVorhanden),
    explain:
      'Gibt es schon einen Hausanschluss? Reicht er nicht oder fehlt er, braucht es einen neuen Anschluss oder eine Leistungserhöhung – das dauert länger.',
    ask: 'Gibt es bereits einen Hausanschluss, und reicht er für das Vorhaben?',
  },
  {
    id: 'installateur',
    order: 11,
    label: 'Eingetragenes Installationsunternehmen benannt',
    appliesTo: ALL.filter((t) => t !== 'balkon_pv'),
    mandatory: true,
    done: (f) =>
      (yes(f.installateurBenannt) || yes(f.installateurEingetragen)) &&
      f.installateurEingetragen !== false,
    explain:
      'Arbeiten an der Kundenanlage darf nur ein im Installateurverzeichnis eines Netzbetreibers eingetragenes Unternehmen ausführen (§ 13 Abs. 2 NAV).',
    ask: 'Welches Installationsunternehmen führt die Arbeiten aus, und ist es im Installateurverzeichnis eingetragen?',
  },
  {
    id: 'datenblaetter',
    order: 12,
    label: 'Datenblätter / Einheitenzertifikat',
    appliesTo: [...GENERATION.filter((t) => t !== 'balkon_pv'), ...CONSUMERS],
    mandatory: true,
    done: (f) => yes(f.datenblaetterVorhanden),
    explain:
      'Der Netzbetreiber braucht die technischen Daten der Geräte (bei Erzeugung: Einheitenzertifikat bzw. Datenblätter nach Anhang E).',
    ask: 'Liegen die Datenblätter (und bei Erzeugungsanlagen das Einheitenzertifikat) vor?',
  },
  {
    id: 'lageplan',
    order: 13,
    label: 'Lageplan',
    appliesTo: ['hausanschluss_neu', 'baustrom', 'leistungserhoehung'],
    mandatory: true,
    done: (f) => yes(f.lageplanVorhanden),
    explain: 'Für einen neuen oder geänderten Anschluss muss der Netzbetreiber sehen, wo er liegt.',
    ask: 'Liegt ein Lageplan vor?',
  },
  {
    id: 'zaehlerkonzept',
    order: 14,
    label: 'Messkonzept / Zählerplatz geklärt',
    appliesTo: [...GENERATION, ...CONSUMERS],
    mandatory: true,
    done: (f) => yes(f.zaehlerkonzeptGeklaert),
    explain:
      'Wie wird gemessen (z. B. Zweirichtungszähler, separater Zähler für § 14a)? Der Zählerplatz muss den TAB des Netzbetreibers entsprechen.',
    ask: 'Ist das Messkonzept geklärt und entspricht der Zählerplatz den TAB?',
  },
  {
    id: 'inbetriebnahme',
    order: 15,
    label: 'Geplanter Inbetriebnahmetermin',
    appliesTo: 'always',
    mandatory: false,
    done: (f) => known(f.geplanteInbetriebnahme),
    explain:
      'Am Termin hängen Fristen (z. B. Registrierung im Marktstammdatenregister) und welche Regeln des Stadtwerks dann gelten.',
    ask: 'Wann soll die Anlage in Betrieb gehen?',
  },
]);

function appliesToCase(item, types) {
  if (item.appliesTo === 'always') return true;
  return item.appliesTo.some((type) => types.includes(type));
}

// Stadtwerk-specific items from the tenant profile: { id, label, explain, ask, appliesTo, factKey }.
// Their state is a boolean the understanding records under `facts.extra[id]`.
function tenantItems(profile = {}) {
  const list = Array.isArray(profile.extraChecklist) ? profile.extraChecklist : [];
  return list
    .filter((item) => item && typeof item.id === 'string' && typeof item.label === 'string')
    .map((item, index) => ({
      id: `sw_${item.id}`,
      order: 100 + index,
      label: item.label,
      appliesTo: Array.isArray(item.appliesTo) && item.appliesTo.length ? item.appliesTo : 'always',
      mandatory: item.mandatory !== false,
      done: (f) => yes(f.extra?.[`sw_${item.id}`]),
      explain: item.explain || '',
      ask: item.ask || `${item.label}?`,
      source: item.source || null,
      tenant: true,
    }));
}

/**
 * Evaluate the checklist for the case facts.
 * @returns {{ items: Array, open: Array, done: Array, mandatoryOpen: number, complete: boolean }}
 */
function evaluateChecklist(facts = {}, profile = {}) {
  const types = Array.isArray(facts.vorhaben) ? facts.vorhaben : [];
  const items = [...ITEMS, ...tenantItems(profile)]
    .filter((item) => item.id === 'vorhaben' || (types.length > 0 && appliesToCase(item, types)))
    .map((item) => ({
      id: item.id,
      order: item.order,
      label: item.label,
      mandatory: item.mandatory,
      explain: item.explain,
      ask: item.ask,
      source: item.source || null,
      tenant: item.tenant === true,
      done: Boolean(item.done(facts)),
    }))
    .sort((a, b) => a.order - b.order);
  const open = items.filter((item) => !item.done);
  return {
    items,
    open,
    done: items.filter((item) => item.done),
    mandatoryOpen: open.filter((item) => item.mandatory).length,
    complete: types.length > 0 && open.every((item) => !item.mandatory),
  };
}

module.exports = { ITEMS, evaluateChecklist, tenantItems };
