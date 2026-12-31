'use strict';

// What CET knows of the systems the person works in: the screens (states), recorded steps
// (blocks) and flows (Abläufe) the tenant taught its CET Companion (services/companion.service.js).
// The answer uses their names to say where a missing fact is found in that system, instead of a
// generic "look it up in the system", and which flow fetches it into the case. Names only: no
// connection addresses, recorded inputs or screen contents.

const MAX_SCREENS = 30;
const MAX_STEPS = 40;
const MAX_FLOWS = 20;
const CACHE_MS = 60 * 1000;

const cache = new Map();

const SYSTEM_MAP_RULE =
  'systemMap beschreibt die Anwendungen, in denen die Person arbeitet, so wie das Unternehmen sie seinem Companion beigebracht hat: screens sind Masken und Ansichten (der Name nennt Anwendung und Maske), steps sind aufgezeichnete Wege von einer Maske zur nächsten mit ihrer Beschreibung, flows sind Abläufe, die Unterlagen aus der Anwendung in den Fall holen. Drei Pflichten: (1) Erwähnt die Person eine Unterlage, Akte oder einen Export, der nicht in evidence liegt, schreibe einen eigenen Absatz: du siehst ihn in diesem Fall noch nicht, sie gibt ihn im Companion in der Ablage mit „An einen Fall übergeben …“ hierher, dann schaust du ihn dir an. (2) Fehlt für die Antwort eine Angabe, die in dieser Anwendung steht, sag konkret, wo die Person sie dort findet: Anwendung und Maske mit ihrem Namen, wie sie dorthin kommt (die steps mit ihrem Namen, ohne das Wort step) und was sie in der Maske eingibt oder sucht (die Kennung aus dem Fall, mit ihrer Bezeichnung aus dem Fall); nie allgemein auf „das System“ verweisen und keine Systeme unterscheiden, die systemMap nicht kennt. (3) Liefert ein flow genau die fehlende Unterlage, biete ihn mit seinem Namen und dem Eingabewert aus dem Fall als nächsten Schritt an (die Person startet ihn im Companion); startet CET ihn selbst, sagt das ein Systemhinweis. Nenne nur Namen aus systemMap; erfinde keine Masken, Menüs oder Felder.';

// A turn the companion sends from the person's screen (POST /companion/cases/:caseId/screen-turns)
// carries the view shown right now. Domain-free: names come from the catalog and the screen.
const SCREEN_RULE =
  'systemMap.currentScreen ist die Ansicht, die die Person dir gerade zeigt (das Bild liegt als Unterlage dieses Turns bei): title, menuPath, wozu sie dient (summary), ihre Suchkriterien, Spalten, gelernte Suchen (searchBy) und ihre Schaltflächen mit Farbe und Wirkung (effect: reads liest oder sucht, writes ändert Daten, unknown unklar). Beziehe die Antwort auf genau diese Ansicht und das Bild: was dort zu sehen ist, was es für den Fall bedeutet und genau einen nächsten Schritt in dieser Ansicht (Feld oder Schaltfläche mit ihrer Beschriftung). Du berätst nur: eine Schaltfläche mit effect writes oder unknown löst die Person selbst aus, nachdem du gesagt hast, was vorher erfüllt sein muss; schreibe nie, dass du oder der Companion sie auslöst. Nenne nur Beschriftungen aus currentScreen oder dem Bild.';

// The answer form for a screen turn (package "Führung", F2): the same parts in the same order for
// every screen, short, so the person can act on it while the view is open. Domain-free.
const SCREEN_ANSWER_FORM =
  'Antwortform für diesen Bildschirm, in dieser Reihenfolge und zusammen höchstens 120 Wörter (die Go-Liste zählt nicht mit): (1) Befund: was die Ansicht für den Fall zeigt, in zwei bis vier kurzen Punkten, Werte mit ihrer Beschriftung aus dem Bild. (2) Einordnung: deine Arbeitshypothese mit ausdrücklicher Sicherheit (gesichert, wahrscheinlich oder nur Indiz, kein Beweis); widerlegt der Bildschirm eine frühere Hypothese, sag das und nenne die neue. (3) Nächster Schritt: genau einer, mit dem Weg in dieser Ansicht (Feld, Eingabe, Schaltfläche mit ihrer Beschriftung). Zeigt eine Suche oder Liste keine Treffer, ist der nächste Schritt zuerst eine Gegenprobe mit einem bekannten Objekt über dasselbe Feld; verdächtige zuerst Filter und Statusvorauswahl, nicht das Fehlen. (4) Nicht anfassen: nur wenn es eine schreibende oder unklare Schaltfläche gibt, die jetzt noch nicht dran ist, nenne sie und den Grund in einem Satz. (5) Ist der nächste Schritt ein schreibender, den die Person auslöst: eine Liste der Go-Kriterien, jedes mit ✅ (belegt aus Bild oder Fall) oder ❌ (offen, mit dem, was fehlt); nur wenn alle ✅ sind, schreibe „Aus meiner Sicht erfüllt – du kannst „…“ auslösen.“ und danach in einem Satz, woran sie anschließend prüft, dass es gewirkt hat (zum Beispiel Anzahl vorher und nachher, Status). Die Entscheidung bleibt bei der Person. Antworte immer auf diesen, den neuesten Bildschirm.';

function companionEnabled(env = process.env) {
  return String(env.COMPANION_ENABLED || '').toLowerCase() === 'true';
}

const clip = (value, max) => String(value || '').slice(0, max);

/**
 * The companion knowledge of a tenant as names, grouped by application connection; null without
 * a companion or without anything learned.
 */
function mapFrom(states, blocks, flows) {
  const nameOf = new Map(
    states.map((doc) => [String(doc._id).slice(String(doc._id).indexOf(':') + 1), doc.name])
  );
  const keys = [...new Set([...states, ...blocks, ...flows].map((doc) => doc.connectionKey))];
  const systems = keys
    .map((key) => ({
      screens: [
        ...new Set(states.filter((doc) => doc.connectionKey === key).map((doc) => doc.name)),
      ]
        .filter(Boolean)
        .sort((a, b) => a.localeCompare(b, 'de'))
        .slice(0, MAX_SCREENS)
        .map((name) => clip(name, 120)),
      steps: blocks
        .filter((doc) => doc.connectionKey === key && doc.active !== false && doc.name)
        .sort((a, b) => a.name.localeCompare(b.name, 'de'))
        .slice(0, MAX_STEPS)
        .map((doc) => ({
          name: clip(doc.name, 120),
          description: clip(doc.description, 300),
          from: clip(nameOf.get(doc.startStateId), 120),
          to: clip(nameOf.get(doc.endStateId), 120),
        })),
      flows: flows
        .filter((view) => view.connectionKey === key && view.name)
        .slice(0, MAX_FLOWS)
        .map((view) => ({
          name: clip(view.name, 120),
          description: clip(view.description, 300),
          inputs: (view.inputs || []).slice(0, 10),
          runsByItself: Boolean(view.automatable && !(view.missing || []).length),
        })),
    }))
    .filter((system) => system.screens.length || system.steps.length || system.flows.length);
  return systems.length ? { systems } : null;
}

async function learnedMap(ctx, tenantId, { logger, now = Date.now(), env = process.env } = {}) {
  if (!tenantId || !companionEnabled(env)) return null;
  const companion = ctx?.broker?.getLocalService?.('companion');
  if (!companion?.findDocs || !companion?.flowView) return null;
  const cached = cache.get(tenantId);
  if (cached && now - cached.at < CACHE_MS) return cached.value;
  try {
    const [states, blocks, flowDocs] = await Promise.all([
      companion.findDocs(tenantId, 'state'),
      companion.findDocs(tenantId, 'block'),
      companion.findDocs(tenantId, 'flow'),
    ]);
    const flows = await Promise.all(
      flowDocs.slice(0, MAX_FLOWS).map((doc) => companion.flowView(doc, tenantId, { steps: false }))
    );
    const value = mapFrom(states, blocks, flows);
    cache.set(tenantId, { at: now, value });
    return value;
  } catch (error) {
    logger?.warn?.(`Companion system map unavailable: ${error.message}`);
    return null;
  }
}

/**
 * The learned map for the answer; a screen turn adds the view the person shows right now
 * (ctx.meta.companionScreen, set by the companion service). The screen never enters the cache.
 */
async function systemMap(ctx, tenantId, options = {}) {
  const learned = await learnedMap(ctx, tenantId, options);
  const currentScreen = ctx?.meta?.companionScreen;
  if (!currentScreen || typeof currentScreen !== 'object') return learned;
  return { ...(learned || { systems: [] }), currentScreen };
}

/** The rule for the map: with a current screen also the screen rule. */
function systemMapRule(map) {
  return map?.currentScreen
    ? `${SYSTEM_MAP_RULE} ${SCREEN_RULE} ${SCREEN_ANSWER_FORM}`
    : SYSTEM_MAP_RULE;
}

module.exports = {
  SCREEN_ANSWER_FORM,
  SCREEN_RULE,
  SYSTEM_MAP_RULE,
  companionEnabled,
  mapFrom,
  systemMap,
  systemMapRule,
  _cache: cache,
};
