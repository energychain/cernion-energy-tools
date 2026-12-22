'use strict';

/**
 * Mitdenken, value ladder "understand → classify": after CET has explained an input, it offers to
 * continue it as a case of a package the tenant uses.
 *
 * - Candidates are the triggers (typical inputs) of the tenant's assigned and enabled chat packages
 *   (`packages.triggers`). Without candidates nothing changes in the turn.
 * - The central understanding grades every candidate (`triggerMatches`: score 0..1 from the
 *   trigger's description, never from single words). The best candidate at or above the threshold
 *   (`PACKAGE_TRIGGER_THRESHOLD`, default 0.7) is suggested once per conversation and trigger.
 * - The suggestion is accepted only by the explicit command "Als Fall bearbeiten" (like "Leg an"): the
 *   package turn then starts the case with the input the suggestion was made for.
 */

const COMMAND = 'Als Fall bearbeiten';
const DEFAULT_THRESHOLD = 0.7;
const MAX_CANDIDATES = 12;
const MAX_INPUT = 12000;
const MAX_DOCUMENT = 4000;

const MATCH_SCHEMA = Object.freeze({
  type: 'array',
  maxItems: MAX_CANDIDATES,
  description:
    'Abgestufte Einschätzung je Eintrag aus packageTriggers, ob der aktuelle Eingang ein Eingang dieser Art ist.',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'score', 'basis'],
    properties: {
      id: { type: 'string', maxLength: 200 },
      score: { type: 'number', minimum: 0, maximum: 1 },
      basis: { type: 'string', maxLength: 300 },
    },
  },
});

const INSTRUCTION =
  'triggerMatches bewertet jeden Eintrag aus packageTriggers genau einmal (id unverändert): score schätzt von 0 bis 1, wie wahrscheinlich die aktuelle Nachricht mit beigefügtem Material ein Eingang der in description beschriebenen Art ist. Nach Gegenstand und Anliegen urteilen, nicht nach einzelnen Wörtern; eine allgemeine Wissensfrage zum Thema ist kein Eingang (niedriger score), ein vorgelegter Vorgang, ein Formular, eine Anfrage oder ein Schreiben dieser Art ist einer. basis ist ein kurzes wörtliches Belegstück aus der aktuellen Nachricht, sonst "".';

const candidateKey = (candidate) => `${candidate.packageId}/${candidate.id}`;

function threshold() {
  const value = Number(process.env.PACKAGE_TRIGGER_THRESHOLD);
  return Number.isFinite(value) && value > 0 && value <= 1 ? value : DEFAULT_THRESHOLD;
}

/** Triggers of the tenant's usable chat packages; [] when there are none or on any error. */
async function candidates(ctx, tenantId, logger) {
  if (!tenantId) return [];
  try {
    // No retries and a short timeout: a missing or slow packages service only hides the suggestion.
    const list = await ctx.call('packages.triggers', { tenantId }, { retries: 0, timeout: 3000 });
    return Array.isArray(list) ? list.slice(0, MAX_CANDIDATES) : [];
  } catch (error) {
    if (error?.name !== 'ServiceNotFoundError')
      logger?.warn?.(`[package-suggestion] triggers: ${error.message}`);
    return [];
  }
}

/** What the understanding sees of the candidates. */
function promptCandidates(list) {
  return list.map((candidate) => ({
    id: candidateKey(candidate),
    label: candidate.label,
    inputKind: candidate.inputKind,
    description: candidate.description,
    examples: (candidate.examples || []).slice(0, 5),
  }));
}

/** Clamp the graded matches to known candidates; drops unknown ids and duplicates. */
function normalizeMatches(matches, list) {
  const known = new Set(list.map(candidateKey));
  const seen = new Set();
  const result = [];
  for (const match of Array.isArray(matches) ? matches : []) {
    const id = String(match?.id || '');
    if (!known.has(id) || seen.has(id)) continue;
    seen.add(id);
    const score = Math.min(1, Math.max(0, Number(match.score) || 0));
    result.push({ id, score, basis: String(match.basis || '').slice(0, 300) });
  }
  return result;
}

/** The candidate to suggest, or null: best score at or above the threshold, not suggested before. */
function selectSuggestion(matches, list, alreadySuggested = []) {
  const byKey = new Map(list.map((candidate) => [candidateKey(candidate), candidate]));
  const suggestedBefore = new Set(alreadySuggested);
  let best = null;
  for (const match of matches || []) {
    const candidate = byKey.get(match.id);
    if (!candidate || suggestedBefore.has(match.id) || match.score < threshold()) continue;
    if (!best || match.score > best.score) best = { candidate, score: match.score, key: match.id };
  }
  return best;
}

/** The input the case starts with: the message and the text of attached documents, bounded. */
function suggestionInput(envelope) {
  const parts = [String(envelope.userRequest || '')];
  for (const doc of envelope.documents || [])
    if (doc?.text)
      parts.push(
        `Dokument: ${doc.name || 'ohne Namen'}\n${String(doc.text).slice(0, MAX_DOCUMENT)}`
      );
  return parts.filter(Boolean).join('\n\n').slice(0, MAX_INPUT);
}

function suggestionText({ candidate }, register) {
  const answer = register === 'Sie' ? 'Antworten Sie' : 'Antworte';
  return `Das ist ein Eingang der Art „${candidate.label}“. Soll ich ihn als Fall „${candidate.casetypeLabel}“ weiterbearbeiten – mit Prüfliste, Fristen und Übergabe? ${answer} mit „${COMMAND}“, dann lege ich den Fall an; sonst arbeiten wir wie bisher weiter.`;
}

/** The stored suggestion (pending until the next turn). */
function pendingSuggestion(suggestion, envelope) {
  return {
    key: suggestion.key,
    packageId: suggestion.candidate.packageId,
    modelId: suggestion.candidate.modelId,
    triggerId: suggestion.candidate.id,
    label: suggestion.candidate.label,
    casetypeLabel: suggestion.candidate.casetypeLabel,
    score: suggestion.score,
    input: suggestionInput(envelope),
  };
}

// Trailing full stops, exclamation marks and spaces are ignored (no regular expression: linear).
function withoutTrailingMarks(text) {
  let end = text.length;
  while (end > 0 && ['.', '!', ' ', '\t', '\n', '\r'].includes(text[end - 1])) end -= 1;
  return text.slice(0, end);
}

function isCommand(message) {
  const text = withoutTrailingMarks(String(message || '').trim());
  return text.toLocaleLowerCase('de') === COMMAND.toLocaleLowerCase('de');
}

/**
 * The explicit command accepts a pending suggestion: the package turn starts the case with the stored
 * input. Returns null when the message is not the command.
 */
async function confirmSuggestion(service, ctx, { p, envelope, pending }) {
  if (!isCommand(envelope.userRequest)) return null;
  const conversation = require('./workbench-conversation');
  const current = await conversation.readTurn(service.conversationsDb, p, envelope);
  const suggestion = current ? current.packageSuggestion : pending?.packageSuggestion;
  if (!suggestion?.packageId || !suggestion.input)
    return {
      state: 'assistance',
      nonBinding: true,
      responseText: 'Es liegt kein Angebot zur Fallbearbeitung vor.',
    };
  const result = await ctx.call('packages.chatFor', {
    packageId: suggestion.packageId,
    tenantId: p.tenantId,
    actorId: p.actorId,
    conversationId: envelope.conversationId || undefined,
    message: suggestion.input,
  });
  await conversation.saveTurn(service.conversationsDb, p, envelope, { packageSuggestion: null });
  const choose =
    current?.situation?.conversationPreferences?.register === 'Sie' ? 'Wählen Sie' : 'Wähle';
  return {
    state: 'package_case_started',
    nonBinding: true,
    packageId: suggestion.packageId,
    responseText: `${result.content}\n\nDer Fall „${suggestion.casetypeLabel}“ ist angelegt. Weiter geht es im Modell „${suggestion.modelId}“: ${choose} es in diesem Gespräch aus, dann führe ich Prüfliste, Fristen und Übergabe fort.`,
    metadata: result.metadata,
  };
}

module.exports = {
  COMMAND,
  INSTRUCTION,
  MATCH_SCHEMA,
  candidateKey,
  candidates,
  confirmSuggestion,
  isCommand,
  normalizeMatches,
  suggestionInput,
  suggestionText,
  pendingSuggestion,
  promptCandidates,
  selectSuggestion,
  threshold,
};
