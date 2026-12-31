'use strict';

const { internalToolText } = require('./workbench-tool-answer');

// Fail closed at the notice boundary. No model call is needed to deliver a notice.
function humanNoticeText(text) {
  if (!text || internalToolText(text)) return false;
  if (
    /\b(?:internal|review|proposal|requires|blocking|breaches|warnings|handover|process|pending|failed)\b/iu.test(
      text
    )
  )
    return false;
  if (/\b(?:Sie|Ihnen|Ihr(?:e|en|em|er|es)?)\b/u.test(text)) return false;
  // Reject known unsafe content: camelCase identifiers and English sentence structure.
  if (/(?<![\p{L}\p{N}])[a-z]+[A-Z][A-Za-z\d]*(?![\p{L}\p{N}])/u.test(text)) return false;
  if (
    /(?<![\p{L}\p{N}])(?:the|is|are|were|been|and|of|to|with|has|have|this|that|from|please|should|must|needs?)(?![\p{L}\p{N}])/iu.test(
      text
    )
  )
    return false;
  // Lowercase English status vocabulary; capitalized German nouns (Status, Limit) stay valid.
  if (
    /(?<![\p{L}\p{N}])(?:exceeded|overdue|missing|available|unavailable|required|error|warning|status|limit|check|update|data)(?![\p{L}\p{N}])/u.test(
      text
    )
  )
    return false;
  return /\p{L}{2}/u.test(text);
}

// Display names are shown verbatim; dotted login-style names remain legitimate.
function safeDisplayName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N}' .-]{0,119}$/u.test(name)) return '';
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(name)) return '';
  if (/^(?:fn|ds|case|agent|proc|operation|capability)[-.]/iu.test(name)) return '';
  return name;
}

function needsFunctionChoices(message, reply = {}) {
  return (
    /\b(?:welche|zeige?|nenn\p{L}*|passende?|verfügbare?)\b.{0,70}\b(?:Funktionen?|Abläufe|Ablauf)\b/iu.test(
      message
    ) || Boolean(reply.requiresFunctionChoice)
  );
}

function queryDetailsOnly(message) {
  return /^(?:bitte\s+)?(?:zeig\w*(?:\s+mir)?\s+(?:den|die)\s+)?(?:rechenweg|details|abfrageblock|berechnungsschritte)[.!?\s]*$/iu.test(
    String(message).trim()
  );
}

function requestsQueryDetails(message) {
  return /\b(?:Rechenweg|Abfrageblock|Berechnungsschritte|Details)\b/iu.test(message);
}

function unsolicitedAdvice(text, message = '') {
  if (
    /\b(?:empfiehl|empfehl\p{L}*|nächste\p{L}* Schritt\p{L}*|weiter\p{L}* Analys\p{L}*)\b/iu.test(
      message
    )
  )
    return false;
  return /\b(?:bei Bedarf|gegebenenfalls|ggf\.?|optional)\b.{0,100}\b(?:prüf\p{L}*|analys\p{L}*|klär\p{L}*|könn\p{L}*|weiter\p{L}*)\b|\b(?:prüf\p{L}*|analys\p{L}*|klär\p{L}*)\b.{0,60}\b(?:bei Bedarf|gegebenenfalls|ggf\.?|optional)\b|\b(?:für|zu) weitere\p{L}* Analys\p{L}*/iu.test(
    text
  );
}

function withoutUnsolicitedAdvice(text, message = '') {
  const original = String(text || '');
  const sentences = original.split(/(?<=[.!?])\s+(?=[A-ZÄÖÜ])/u);
  const kept = sentences.filter((sentence) => !unsolicitedAdvice(sentence, message));
  return kept.length === sentences.length ? original : kept.join(' ');
}

function completeDraft(text, displayName = '') {
  const name = safeDisplayName(displayName);
  return String(text || '')
    .replace(/\[([^\]\n]+)\]/gu, (_all, value) => {
      const label = value.replace(/^…\s*/, '').trim();
      if (
        /^(?:Name|Ihr Name(?:\s*[/|]\s*(?:Team|Abteilung))?|dein Name|Absender(?:name)?|Unterschrift|Signatur)$/iu.test(
          label
        )
      )
        return name || '[… Anzeigename]';
      const translated = label.replace(
        /\b(?:reference(?:[ _]?number)?|date|signature|missing|document|information)\b/giu,
        (word) =>
          ({
            reference: 'Referenz',
            referencenumber: 'Referenznummer',
            date: 'Datum',
            signature: 'Signatur',
            missing: 'Fehlende',
            document: 'Unterlage',
            information: 'Angabe',
          })[word.replace(/[ _]/g, '').toLowerCase()] || 'Angabe'
      );
      const words = (translated || 'Fehlende Angabe')
        .replaceAll('_', ' ')
        .toLocaleLowerCase('de-DE');
      return `[… ${words.charAt(0).toLocaleUpperCase('de-DE')}${words.slice(1)}]`;
    })
    .replace(
      /((?:Mit freundlichen Grüßen|Freundliche Grüße|Viele Grüße|Beste Grüße)[,!]?[ \t]*\n)[^\n]+(?:\n(?!\n)[^\n]+)*(?=\n\n|$)/gu,
      (all, greeting) => (name ? `${greeting}${name}` : all)
    )
    .replace(
      /((?:Mit freundlichen Grüßen|Freundliche Grüße|Viele Grüße|Beste Grüße)[,!]?\s*)(?=\n\n|$)/gu,
      (all) => (name ? `${all.trimEnd()}\n${name}` : all)
    );
}

function mappedDisplayName(mapping, meta = {}) {
  if (mapping)
    return mapping.displayName || mapping.name || mapping.actorId || mapping.openWebuiUserId || '';
  const auth = meta.authUser || meta.apiToken || {};
  return auth.displayName || auth.name || '';
}

// The case reference under an answer. Around an output the person ordered it is no part of that
// output: shown, labelled as CET's reference, only in the turn that opened the case, and left out
// in later turns (Iserlohn reviewer run F-31: "Fall F-31" under "Gib anschließend nur aus").
// The person may forbid case identifiers in the output; then no reference is shown at all.
function caseReferenceLine({
  displayRef,
  ordered = false,
  opened = false,
  hint = false,
  register,
  omitted = false,
}) {
  if (!displayRef || omitted) return '';
  let discard = '';
  if (hint)
    discard =
      register === 'Sie'
        ? ' · Mit „Kein Fall“ können Sie ihn verwerfen.'
        : ' · Mit „Kein Fall“ kannst du ihn verwerfen.';
  if (!ordered) return `Fall ${displayRef}${discard}`;
  return opened ? `---\nCET-Referenz (nicht Teil der Ausgabe): Fall ${displayRef}${discard}` : '';
}

// One line per note about a case: a heading is dropped and a list becomes one sentence.
function compactNote(note) {
  const lines = String(note || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return '';
  const [first, ...rest] = lines;
  const head = first.startsWith('#') ? first.replace(/^#+\s*/u, '') : '';
  const items = (head ? rest : lines).map((line) => line.replace(/^[-*]\s+/u, ''));
  return head ? `${head}: ${items.join('; ')}` : items.join(' ');
}

// The notes about a case that opened in this turn, compact after the answer, so the answer
// itself stays the situation and the next step (V1: short, next step first).
function caseNotesBlock(notes = []) {
  const lines = [...new Set(notes.map(compactNote).filter(Boolean))];
  if (!lines.length) return '';
  return ['Zum Fall:', ...lines.map((line) => '- ' + line)].join('\n');
}

// A paragraph that repeats the one before it word for word is a rendering defect (a rewrite that
// put the same neutral sentence in place of several passages, Bester-Kollege blind test T4); the
// repetition is dropped, every other paragraph stays as it is.
function withoutRepeatedParagraphs(text) {
  const kept = [];
  for (const paragraph of String(text || '').split(/\n{2,}/u)) {
    const previous = kept.at(-1);
    if (previous !== undefined && paragraph.trim() && paragraph.trim() === previous.trim())
      continue;
    kept.push(paragraph);
  }
  return kept.join('\n\n');
}

module.exports = {
  caseNotesBlock,
  compactNote,
  withoutRepeatedParagraphs,
  caseReferenceLine,
  humanNoticeText,
  needsFunctionChoices,
  requestsQueryDetails,
  queryDetailsOnly,
  unsolicitedAdvice,
  withoutUnsolicitedAdvice,
  completeDraft,
  safeDisplayName,
  mappedDisplayName,
};
