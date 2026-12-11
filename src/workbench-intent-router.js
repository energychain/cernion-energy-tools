'use strict';

const { isCorrectionTurn } = require('./workbench-corrections');
const {
  isSystemActivityQuery,
  isFunctionKnowledgeQuery,
  renderSystemActivity,
} = require('./workbench-system-activity');

// A status question with no further content ("Status des Falls", "Stand?"). Without a case it
// is answered by asking for the reference; any other message is a content turn then.
const BARE_STATUS_TERMS = new Set([
  'status',
  'readiness',
  'stand',
  'bearbeitungsstand',
  'missing evidence',
  'fehlende belege',
  'next safe action',
]);

function isBareStatusQuestion(message) {
  let text = String(message || '')
    .toLowerCase()
    .trim();
  let end = text.length;
  while (end > 0 && '?.! \t\n'.includes(text[end - 1])) end--;
  text = text.slice(0, end);
  return (
    /^(?:status|stand|bearbeitungsstand)\s+(?:des|der|von|zum|zu|bei)\s+(?:falls?|falles|vorgangs?|cases?)$/iu.test(
      text
    ) ||
    BARE_STATUS_TERMS.has(text.replace(/^(?:(?:was|wie) ist (?:der )?|aktuelle[rn]? )/u, '')) ||
    /^(?:what is the )?status(?: of the case)?$/u.test(text)
  );
}

// A status lookup: a bare status question or one short sentence (e.g. naming a case reference).
// Longer messages carry their own work request and belong to the content turn, which has the
// case state, the conversation and the gated case search (long-dialogue benchmark: a park
// request mentioning "Stand" and DO_NOT_ACT was answered from other cases' memories).
const MAX_LOOKUP_WORDS = 15;
function isStatusLookup(message) {
  const text = String(message || '').trim();
  if (isBareStatusQuestion(text)) return true;
  const sentences = text.split(/(?<=[.!?])\s+/u).filter((part) => part.trim());
  return sentences.length <= 1 && text.split(/\s+/u).filter(Boolean).length <= MAX_LOOKUP_WORDS;
}

// The read-only lookups (status, list, system activity) answer a short single-sentence request.
// A longer, multi-sentence message is a content turn even if it contains words like "welche" and
// "Fälle" (Iserlohn practice run 2026-12-10: a seven-part management assignment was answered with
// "Es sind keine passenden CET-Einträge verfügbar.").
const LOOKUP_INTENTS = new Set(['status_query', 'data_lookup', 'system_activity_query']);
function lookupIntent(intent, message) {
  return LOOKUP_INTENTS.has(intent) && !isStatusLookup(message) ? 'decision_support' : intent;
}

// Intent is a presentation/routing hint, never authorization to execute a tool.
function classifyWorkbenchIntent(message, { cetCaseId, recentMessages } = {}) {
  if (isCorrectionTurn(message)) return 'correction';
  const text = String(message || '').toLowerCase();
  const status = /\b(?:status|stand|bearbeitungsstand)\b/u.test(text);
  const explicitCase =
    /\bF-\d+\b|\bcase[_-][\w-]+\b/iu.test(text) ||
    /\b[A-Z][A-Z\d]*(?:[-_][A-Z\d]+)+\b|\b[\p{L}]{2,}[-_]\d{2,}\b/u.test(String(message));
  const caseStatus =
    /^(?:status|stand|bearbeitungsstand)\s+(?:des|der|von|zum|zu|bei)\s+(?:falls?|falles|vorgangs?|cases?)[?.!\s]*$/iu.test(
      text.trim()
    );
  if (caseStatus) return 'status_query';
  // A labelled assertion updates the situation; a thematic question needs semantic retrieval.
  if (
    status &&
    ((/:\s+\S/u.test(text) && !text.includes('?')) ||
      (!explicitCase &&
        /\b(?:status|stand|bearbeitungsstand)\b[^?]*\b(?:bei|zu|zum|zur|von|für|des|der)\s+\S/iu.test(
          text
        )))
  )
    return 'decision_support';
  // Words inside a pasted document describe the counterpart's request, not a CET command.
  if (
    /^(?:(?:weitergeleitete|eingefügte|anonymisierte)\s+)?(?:mail|e-mail|dokument|schreiben)\b/i.test(
      text.trim()
    )
  )
    return 'decision_support';
  if (
    /\b(run|execute|fetch|search|lookup|attach|ausführen|ausfuehren|führe|fuehre|abrufen|suche|anhängen)\b/.test(
      text
    ) &&
    /\b(tool|web|mail|e-?mail|evidence|willi|beleg)\b/.test(text)
  )
    return 'tool_run_request';
  if (
    /^(?:bitte\s+|please\s+)?(?:start|create|open|starte|erstelle|eröffne|lege)\b/.test(
      text.trim()
    ) &&
    /\b(case|fall|klärfall|klaerfall|evaluation|bewertung)\b/.test(text) &&
    !/^(?:bitte\s+|please\s+)?(?:start|create|open|starte|erstelle|eröffne|lege)\s+(?:nicht|kein\w*|not|no)\b/.test(
      text.trim()
    )
  )
    return 'case_start';
  if (isSystemActivityQuery(message)) return 'system_activity_query';
  if (/prüfe.*\b(case|fall)|check.*\bcase/.test(text)) return 'case_followup';
  if (
    /\b(continue|follow.?up|fortsetzen|weiter|nachreich|cetcaseid)\b|hier (ist|sind).*beleg|provide.*evidence/.test(
      text
    )
  )
    return 'case_followup';
  // "Who handled it so far" asks for the case's status; "who is responsible for <subject>" is a
  // content question about that subject.
  if (
    /\b(?:bearbeitet|bearbeiter|angelegt|zuständig)\b/iu.test(text) &&
    (/\b(?:bisher|zuletzt)\b/iu.test(text) ||
      (/\bwer\b/iu.test(text) &&
        (explicitCase ||
          /\b(?:case|fall|falls|vorgang)\b/iu.test(text) ||
          !/\bfür\s+\S/iu.test(text))))
  )
    return 'status_query';
  if (isFunctionKnowledgeQuery(message)) return 'knowledge_query';
  // A status question naming a case or a concrete identifier is a case status query; a
  // general "current status of the topic" request stays a content question.
  if (status && (explicitCase || /\b(case|fall)\b/i.test(text))) return 'status_query';
  if (
    /compare|recommend|assess|bewerte|vergleiche|empfehl|abwäg|abwaeg|was soll ich tun|what should i do|nächste.*schritt|naechste.*schritt|next.*step/.test(
      text
    )
  )
    return 'decision_support';
  if (resolveWorkbenchFollowup(message, { recentMessages })) return 'knowledge_query';
  if (
    /^(?:(?:was|wie) ist (?:der )?|aktuelle[rn]? )?(?:status|readiness|stand|bearbeitungsstand|missing evidence|fehlende belege|next safe action)[?.!\s]*$/u.test(
      text.trim()
    )
  )
    return 'status_query';
  if (
    /\b(show|list|which|zeige|liste|auflisten|welche)\b/.test(text) &&
    /\b(cases|fälle|faelle|events|ereignisse|tools|starters|fallstarter)\b/.test(text)
  )
    return 'data_lookup';
  if (
    /what (does|is|are)|explain|meaning|was (ist|sind|bedeutet)|erkläre|erkl[aä]rung|definition/.test(
      text
    )
  )
    return 'knowledge_query';
  if (
    cetCaseId ||
    /\b(continue|follow.?up|fortsetzen|weiter|nachreich|cetcaseid)\b|\bcase[_-][\w-]+\b|hier (ist|sind).*beleg|provide.*evidence/.test(
      text
    )
  )
    return 'case_followup';
  return 'decision_support';
}

// Only user turns supply a topic; system instructions and assistant claims are
// never promoted into routing context. Stop at a topic switch or action request.
function resolveWorkbenchFollowup(message, { recentMessages = [] } = {}) {
  const reference =
    /\b(solche[nsrm]?|so eine[nmrs]?|das|dies(?:e[rnms]?|er Fehler|er Status)|dort|daran|it|that|such|there)\b/i;
  const text = String(message || '').trim();
  if (text.length > 400 || !reference.test(text)) return null;
  if (
    /^(was (ist|sind)|what (is|are))\b/i.test(text) &&
    !/^(was ist das|what is that)[?.!\s]*$/i.test(text)
  )
    return null;
  const turns = recentMessages.slice(-8).filter((turn) => turn.role === 'user');
  const observations = [];
  for (const turn of turns.reverse()) {
    const topic = String(turn.content || '')
      .trim()
      .slice(0, 600);
    if (INTERNAL_POLICY.test(topic)) break;
    if (classifyWorkbenchIntent(topic) === 'knowledge_query' && !reference.test(topic)) {
      return { topic, message: text, observations: observations.reverse() };
    }
    if (topic.length <= 400 && reference.test(topic)) observations.push(topic);
    else break;
  }
  return null;
}

function renderContextualExplanation({ topic, message, observations = [] }) {
  const context = [topic, ...observations, message].join(' ');
  let explanation =
    'Die genaue Bedeutung hängt vom fachlichen Prozess und den zugrunde liegenden Daten ab. Bitte teile den relevanten Berichtsausschnitt, Zeitraum und die verwendete Dokumentversion.';
  if (/aperak/i.test(topic)) {
    const code = context.match(/\bZ\d{2}\b/i)?.[0]?.toUpperCase();
    explanation = `Du beziehst dich offenbar auf eine APERAK${code ? ` mit ${code}` : ''} vom Marktpartner. Eine APERAK meldet das Ergebnis der fachlichen Nachrichtenprüfung. Die konkrete Bedeutung des Codes lässt sich erst mit AHB-Version, Nachricht, Segment und Prozesskontext bestimmen. Bitte teile den anonymisierten Nachrichtenausschnitt und die Referenz auf die ursprüngliche Nachricht.`;
  } else if (/ersatzwert/i.test(topic)) {
    explanation =
      'Ein Ersatzwert in der Zeitreihe kann eine Lücke oder einen unplausiblen Messwert ersetzen. Prüfe Qualitätskennzeichen, Bildungsregel, Zeitraum und Herkunft des Werts; daraus allein folgt noch keine Aussage zur Richtigkeit der Zeitreihe.';
  } else if (/evidence gate/i.test(topic)) {
    explanation =
      'Ein Evidence Gate verlangt Nachweise, bevor ein Ausbaupfad weiter bewertet werden kann. Wenn der Pfad dort hängt, prüfe die Gate-Kriterien und fehlende Nachweise, etwa Lastannahmen, Netzberechnungen und Variantenvergleiche. Welche davon erforderlich sind, ergibt sich aus dem konkreten Planungsprozess.';
  } else if (/N-1/i.test(topic)) {
    explanation =
      '„N-1 verletzt“ weist darauf hin, dass ein untersuchter Ausfall die angesetzten Netzgrenzen verletzt. Für die Leitung müssen Ausfallszenario, Lastfall, Grenzwerte und Berechnungsversion geprüft werden; der Berichtshinweis allein bestimmt noch keine Betriebsmaßnahme.';
  }
  return `${topic}\n\n${explanation}\n\nAuf Wunsch können wir einen Klärfall starten oder die Optionen bewerten.`;
}

function isReadOnlyIntent(intent) {
  return ['status_query', 'knowledge_query', 'data_lookup', 'system_activity_query'].includes(
    intent
  );
}

const INTERNAL_POLICY =
  /routing advice only|knowledge hits are unverified routing hints|never claim approval, booking or binding regulatory decisions/i;
function readable(value) {
  if (typeof value === 'string') return INTERNAL_POLICY.test(value) ? '' : value.trim();
  if (value && typeof value === 'object')
    return readable(value.label || value.question || value.description || value.type);
  return '';
}

function renderWorkbenchResponse(result = {}, intent, followup) {
  if (intent === 'system_activity_query') return renderSystemActivity(result);
  const reply = readable(result.responseText);
  if (reply && !(followup && /^(Case:|Readiness:|Missing evidence:)/im.test(reply))) return reply;
  if (intent === 'knowledge_query')
    return followup
      ? renderContextualExplanation(followup)
      : 'CET konnte keine belegte Erklärung liefern. Bitte nenne den Prozess und die Dokumentversion.';
  const entries = result.items || result.tools;
  if (Array.isArray(entries)) {
    const lines = entries
      .slice(0, 20)
      .map((item) => {
        const label = readable(
          [
            item.title,
            item.name,
            item.label,
            item.caseId,
            item.id,
            item.toolId,
            item.starterId,
            item.taskId,
          ]
            .map(readable)
            .find(Boolean)
        );
        const state = readable(item.status || item.readinessState);
        return label ? `- ${label}${state ? ` (${state})` : ''}` : '';
      })
      .filter(Boolean);
    return lines.length ? lines.join('\n') : 'Es sind keine passenden CET-Einträge verfügbar.';
  }
  const lines = [];
  const caseId = readable(result.cetCaseId || result.caseId);
  if (caseId) lines.push(`Fall: ${caseId}`);
  if (readable(result.status)) lines.push(`Status: ${readable(result.status)}`);
  if (readable(result.readinessState)) lines.push(`Stand: ${readable(result.readinessState)}`);
  const pending =
    result.pendingEvents ?? result.eventSummary?.unacknowledged ?? result.eventSummary?.pending;
  if (pending != null) lines.push(`Offene Ereignisse: ${Number(pending) || 0}`);
  for (const [key, label] of [
    ['missingEvidence', 'Fehlende Nachweise'],
    ['requiredClarifications', 'Offene Fragen'],
    ['workingAssumptions', 'Arbeitsannahmen'],
    ['allowedActions', 'Nächste Schritte'],
  ]) {
    const values = (Array.isArray(result[key]) ? result[key] : []).map(readable).filter(Boolean);
    if (values.length) lines.push(`${label}: ${values.join('; ')}`);
  }
  if (intent === 'tool_run_request')
    lines.push(
      'Werkzeuganfragen erfordern die CET-Freigabeprüfung und einen berechtigten Fall. Eine Ausführung ist noch nicht bestätigt.'
    );
  else if (intent !== 'status_query')
    lines.push(
      'Unverbindliche Einschätzung. Ergänze die offenen Angaben und Nachweise für die Prüfung durch eine zuständige Person.'
    );
  if (!lines.length)
    return reply || 'Nenne mir eine Fallnummer oder Kennung, dann prüfe ich den Bearbeitungsstand.';
  return lines.join('\n');
}

module.exports = {
  lookupIntent,
  isBareStatusQuestion,
  isStatusLookup,
  classifyWorkbenchIntent,
  resolveWorkbenchFollowup,
  isReadOnlyIntent,
  renderWorkbenchResponse,
};
