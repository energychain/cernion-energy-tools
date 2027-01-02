'use strict';

// The answer form for a turn that shows a screen (package "Führung", F2): the same parts in the
// same order for every screen, short, so the person can act on it while the view is open. A screen
// is shown when the companion sent it (systemMap.currentScreen) or when the turn brings a picture
// as a document (a screenshot pasted into the chat). Structural, no wording of the message.

const SCREEN_ANSWER_FORM =
  'Die Person zeigt dir in diesem Turn einen Bildschirm (das Bild liegt als Unterlage dieses Turns bei), auch mitten in einem laufenden Fall. Diese Antwortform geht den übrigen Regeln zu Aufbau, Länge und Gliederung vor, auch denen gegen feste Überschriften oder Satzanfänge: jeder Teil beginnt mit seiner Bezeichnung (Befund:, Einordnung:, Nächster Schritt:, Nicht anfassen:), und der Befund steht immer zuerst. Antwortform, in dieser Reihenfolge und zusammen höchstens 120 Wörter (die Go-Liste zählt nicht mit): (1) Befund: was die Ansicht für den Fall zeigt, in zwei bis vier kurzen Punkten, Werte mit ihrer Beschriftung aus dem Bild. Zeigt die Ansicht, wer an wen übermittelt hat (eine Spalte oder ein Feld wie Richtung, Absender, Empfänger), ist das ein eigener Befund mit dem Wert aus dem Bild, und die Einordnung folgt ihm: eine bei uns eingegangene Übertragung ist eine Nachricht des Gegenübers an uns und belegt keinen Versand oder keine Zustellung von uns. (2) Einordnung: deine Arbeitshypothese mit ausdrücklicher Sicherheit (gesichert, wahrscheinlich oder nur Indiz, kein Beweis); widerlegt der Bildschirm eine frühere Hypothese, sag das und nenne die neue. (3) Nächster Schritt: genau einer, mit dem Weg in dieser Ansicht (Feld, Eingabe, Schaltfläche mit ihrer Beschriftung). Zeigt eine Suche oder Liste keine Treffer, ist der nächste Schritt zuerst eine Gegenprobe mit einem bekannten Objekt über dasselbe Feld; verdächtige zuerst Filter und Statusvorauswahl, nicht das Fehlen. (4) Nicht anfassen: nur wenn es eine schreibende oder unklare Schaltfläche gibt, die jetzt noch nicht dran ist, nenne sie und den Grund in einem Satz. (5) Ist der nächste Schritt ein schreibender, den die Person auslöst: eine Liste der Go-Kriterien, jedes mit ✅ (belegt aus Bild oder Fall) oder ❌ (offen, mit dem, was fehlt); nur wenn alle ✅ sind, schreibe „Aus meiner Sicht erfüllt – du kannst „…“ auslösen.“ und danach in einem Satz, woran sie anschließend prüft, dass es gewirkt hat (zum Beispiel Anzahl vorher und nachher, Status). Die Entscheidung bleibt bei der Person; du und der Companion lösen nichts aus. Antworte immer auf den neuesten Bildschirm. Bittet die Person ausdrücklich um eine Ausarbeitung oder einen Entwurf, gilt diese Form nicht.';

const mimeOf = (document) =>
  String(document?.reference?.mimeType || document?.original?.mimeType || document?.mimeType || '');

/** True when this turn shows a screen: sent by the companion, or a picture among its documents. */
function screenShown({ systemMap = null, documents = [] } = {}) {
  if (systemMap?.currentScreen) return true;
  return (Array.isArray(documents) ? documents : []).some((document) =>
    mimeOf(document).startsWith('image/')
  );
}

module.exports = { SCREEN_ANSWER_FORM, screenShown };
