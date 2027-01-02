'use strict';

const { copiesEvidence } = require('./workbench-answer-evidence');
const { exactToken } = require('./workbench-codes');
const { normalizePhrase } = require('./function-resolver');
const { bindingDraftPatterns } = require('./workbench-code-catalog.json');
const REASONS = {
  unsolicited_advice:
    'Keine unverlangten allgemeinen Empfehlungen oder Angebote zur Vertiefung anhängen.',
  chat_address: 'Im Chat durchgängig du verwenden; Sie nur in Entwürfen an Externe.',
  raw_tool_output: 'Interne Codes durch natürliche Sprache ersetzen.',
  meta_text: 'Direkt antworten, keine Sätze über den Nutzer oder den Anfragenden.',
  imperative_question: 'Keine getarnten Rückfragen als Imperativ.',
  unresolved_code: 'Keine Aussagen von ungeklärten Codes abhängig machen.',
  salutation: 'Eine neutrale Anrede verwenden.',
  binding_draft: 'Keine verbindliche Prozessantwort oder Bestätigung vorwegnehmen.',
  source_in_text: 'Keine Quellenzeilen oder URLs im Absatz.',
  copies_evidence: 'Evidenz in eigenen Worten wiedergeben.',
  duplicate: 'Absätze nicht wiederholen.',
  empty_text: 'Absätze mit fachlichem Inhalt liefern.',
  completed_action:
    'Keine erledigten Handlungen als Tatsache ohne genau tragende Evidenz darstellen.',
  question_in_claim: 'Keine Rückfragen in Antwortabsätzen stellen.',
  evidence_rules: 'Evidenzregeln einhalten: nur mitgelieferte Evidenz-IDs verwenden.',
  incomplete_variant: 'Jede Variante vollständig und mit einheitlicher Voraussetzung liefern.',
  greeting_only: 'Einen vollständigen fachlichen Entwurf liefern, nicht nur Anrede und Gruß.',
  incomplete_letter:
    'Jeden verlangten Entwurf einschließlich Anrede, fachlichem Text und Gruß vollständig liefern.',
  reversed_direction:
    'Eine Nachricht des Gegenübers oder ihre Empfangsquittung nie als unsere Antwort, Bestätigung oder unseren Versand darstellen oder als Nachweis dafür anbieten.',
  temporal_inference:
    'Ein unveränderter Zustand seit einem Datum belegt keinen früheren Start. Nur ausdrücklich belegte Zeitverhältnisse als Tatsache nennen; sonst bedingt formulieren.',
};

// "Sie"-address towards the person ("Sie", "Ihr") in a chat claim. A quotation and a phrase taken
// word for word from the person's message (a quoted mail subject with "Ihrer") are not an
// address: the claim naming the subject was dropped and the answer lost its opening (UAT AI-008).
const SIE_FORMS = /\b(?:Sie|Ihnen|Ihr(?:e|en|em|er|es)?)\b/gu;
const QUOTED = /[„"“‚'«»][^„"“”‚‘'’«»\n]{1,200}[“"”‘'’«»]/gu;
function trimTrailing(value, characters) {
  let end = value.length;
  while (end > 0 && characters.includes(value[end - 1])) end -= 1;
  return value.slice(0, end);
}
function sieAddress(text, message = '') {
  const unquoted = String(text || '').replace(QUOTED, ' ');
  const source = String(message || '');
  for (const match of unquoted.matchAll(SIE_FORMS)) {
    const before = unquoted.slice(0, match.index).trim().split(/\s+/u).at(-1) || '';
    const after =
      unquoted
        .slice(match.index + match[0].length)
        .trim()
        .split(/\s+/u)[0] || '';
    const phrase = trimTrailing([before, match[0], after].join(' '), '.,;:!?)').trim();
    if (!source.includes(phrase)) return true;
  }
  return false;
}

function unsupportedEarlierDate(value, facts = []) {
  const source = facts.join('\n');
  const date = '(?:\\d{1,2}\\.\\d{1,2}\\.\\d{4}|\\d{4}-\\d{2}-\\d{2})';
  const canonical = (raw) => {
    const parts = raw.includes('.') ? raw.split('.').reverse() : raw.split('-');
    return parts.map(Number).join('-');
  };
  const since = new Set(
    [...source.matchAll(new RegExp('\\bseit\\s+(?:dem\\s+)?(' + date + ')', 'giu'))].map((match) =>
      canonical(match[1])
    )
  );
  const stated = new Set(
    [...source.matchAll(new RegExp('\\bvor\\s+(?:dem\\s+)?(' + date + ')', 'giu'))].map((match) =>
      canonical(match[1])
    )
  );
  return String(value)
    .split(/\n\s*\n/u)
    .some(
      (paragraph) =>
        !/\b(?:wenn|falls|sofern|unter der Voraussetzung)\b/iu.test(paragraph) &&
        [...paragraph.matchAll(new RegExp('\\bvor\\s+(?:dem\\s+)?(' + date + ')', 'giu'))].some(
          (match) => since.has(canonical(match[1])) && !stated.has(canonical(match[1]))
        )
    );
}
function conditionOf(claim, normalizeCondition) {
  const first = claim.text.split('\n')[0];
  return normalizeCondition(
    claim.condition || (/^Variante\s+(?:\d+|[A-Z])\s*[:–—-]/iu.test(first) ? first : '')
  );
}
function substantive(claims) {
  const body = claims
    .map((claim) => claim.text)
    .join('\n')
    .replace(/^(?:Betreff:|Variante\s+(?:\d+|[A-Z])\s*[:–—-]).*$/gimu, '')
    .replace(/(?:Guten Tag|Sehr geehrte[^,\n]*|Hallo)[^,\n]*[,!]?/giu, '')
    .replace(/(?:Mit freundlichen Grüßen|Freundliche Grüße|Viele Grüße|Beste Grüße)[^\n]*/giu, '');
  return (body.match(/[\p{L}]{3,}/gu) || []).length >= 3;
}
// A sentence built only from internal descriptions (plus greeting or filler) adds no content of its
// own; a sentence that names the same subject and states something about it stays an answer.
function wrapsOnly(sentence, context) {
  let rest = sentence;
  for (const text of context
    .filter((item) => item.trim().split(/\s+/u).length >= 4)
    .sort((a, b) => b.length - a.length))
    rest = rest.split(text).join(' ');
  return rest !== sentence && (rest.match(/[\p{L}\p{N}]+/gu) || []).length < 3;
}
function isInternalDescription(value, internalContext = []) {
  const context = internalContext
    .flatMap((text) => String(text || '').split(/(?<=[.!?])\s+|\n+/u))
    .filter(Boolean)
    .map((text) => ` ${normalizePhrase(text)} `);
  // A heading or label that repeats a word of the request ("Risiken") is structure, not a leaked
  // description; only statements of several words count.
  const sentences = String(value)
    .split(/(?<=[.!?])\s+|\n+/u)
    .map(normalizePhrase)
    .filter((sentence) => sentence.split(/\s+/u).filter(Boolean).length >= 4);
  return (
    require('./workbench-conversation-shape').forbiddenMeta(String(value)) ||
    (sentences.length > 0 &&
      sentences.some(
        (sentence) =>
          context.some((text) => text.includes(` ${sentence} `)) ||
          wrapsOnly(` ${sentence} `, context)
      ))
  );
}

// A question mark ends a question when it closes a word; inside or after an identifier it marks
// characters a scan could not read (REQ-DEV-17?, LOC-DEV-BE?A) and asks nothing (REG-01: step
// lists naming such identifiers were removed as questions and the answer ended mid-list).
const isLetter = (ch) => Boolean(ch) && ch.toLowerCase() !== ch.toUpperCase();
function asksQuestion(text) {
  const value = String(text);
  for (let i = value.indexOf('?'); i >= 0; i = value.indexOf('?', i + 1)) {
    const next = value[i + 1];
    if (isLetter(next) || (next && '0123456789'.includes(next))) continue;
    let start = i;
    while (start > 0 && !' \n\t'.includes(value[start - 1])) start--;
    const word = value.slice(start, i);
    if (
      word &&
      isLetter(word[word.length - 1]) &&
      !'0123456789-_'.split('').some((c) => word.includes(c))
    )
      return true;
  }
  return false;
}

const MIN_REPORT_QUOTE = 20;
const MAX_SAMPLES = 12;
const SAMPLE_LENGTH = 120;

function filterAnswer(
  parsed,
  {
    evidence,
    answerEvidence,
    unresolved,
    message,
    normalizeCondition,
    counts,
    userFacts = [],
    internalContext = [],
    requireCompleteDraft = false,
    artifact = false,
    // The person ordered this output (a table, sections): reproducing case facts is its purpose.
    requestedOutput = false,
    // A lenient internal deliverable: a rejected paragraph removes only itself.
    partialContent = false,
    register = 'du',
    // Evidence the person asked to see as it stands (the record of a case named by its number):
    // quoting it word for word is the answer, not a copy (COR-004 chat-notes29: the verbatim
    // notes and references of F-361 were removed and only the limits paragraph was left).
    quotable = [],
    // Collects the rejected paragraphs (rule and a short excerpt) for the tenant's own turn
    // record only, never for the chat response (R4: reasons without guessing).
    samples = null,
  }
) {
  const ids = new Set(answerEvidence.map((entry) => entry.evidenceId));
  const copySources = quotable.length
    ? evidence.filter((hit) => !quotable.includes(hit))
    : evidence;
  const seenClaims = new Set();
  const reject = (field, rule, claim) => {
    const key = `${field}:${rule}`;
    counts.set(key, (counts.get(key) || 0) + 1);
    if (samples && claim && samples.length < MAX_SAMPLES)
      samples.push({ rule: key, excerpt: String(claim.text || '').slice(0, SAMPLE_LENGTH) });
  };
  for (const field of ['interpretation', 'expectation', 'nextSteps', 'assumptions', 'draft']) {
    const original = parsed[field] || [];
    const variants = original.some((claim) => conditionOf(claim, normalizeCondition));
    const rejectedConditions = new Set();
    const filtered = original.filter((claim) => {
      const unresolvedDependency = unresolved.some(
        (code) =>
          exactToken(claim.text, code.value) || (claim.codeDependencies || []).includes(code.value)
      );
      const reportedInput =
        unresolvedDependency &&
        claim.origin === 'input' &&
        typeof claim.inputQuote === 'string' &&
        claim.inputQuote.trim() &&
        message.includes(claim.inputQuote);
      if (reportedInput) {
        const numbering = artifact ? /^\s*\d+\.\s+/u.exec(claim.text)?.[0] || '' : '';
        claim.text = `${numbering}Berichtet: „${claim.inputQuote}“`;
        claim.supported = 'model';
        claim.evidenceIds = [];
        claim.completedAction = false;
        claim.specific = false;
      }
      claim.text = require('./case-continuation').readableCaseText(claim.text);
      if (field !== 'draft') {
        const clean = require('./workbench-chat-presentation').withoutUnsolicitedAdvice(
          claim.text,
          message
        );
        if (clean !== claim.text) reject(field, 'unsolicited_advice');
        claim.text = clean;
      }
      const rules = [];
      if (
        field !== 'draft' &&
        !reportedInput &&
        isInternalDescription(claim.text, internalContext) &&
        !message.includes(claim.text) &&
        !evidence.some((hit) => String(hit.value || '').includes(claim.text))
      )
        rules.push('meta_text');
      if (
        field !== 'draft' &&
        require('./workbench-chat-presentation').unsolicitedAdvice(claim.text, message)
      )
        rules.push('unsolicited_advice');
      if (require('./workbench-conversation-shape').forbiddenMeta(claim.text))
        rules.push('meta_text');
      if (
        field !== 'draft' &&
        require('./workbench-conversation-shape').imperativeQuestion(claim.text)
      )
        rules.push('imperative_question');
      if (field !== 'draft' && register !== 'Sie' && sieAddress(claim.text, message))
        rules.push('chat_address');
      if (!artifact && require('./workbench-tool-answer').internalToolText(claim.text, evidence))
        rules.push('raw_tool_output');
      if (
        !reportedInput &&
        unresolved.some(
          (code) =>
            exactToken(claim.text, code.value) ||
            (claim.codeDependencies || []).includes(code.value)
        )
      )
        rules.push('unresolved_code');
      // A letter paragraph shows no citation; its evidence mark only records provenance. It keeps
      // the evidence it names that exists and is model text without any: the mark alone dropped
      // whole reply drafts (gate G3 T4 after #453: paragraphs marked as evidence without ids).
      if (field === 'draft' && !artifact) {
        claim.evidenceIds = (claim.evidenceIds || []).filter((id) => ids.has(id));
        claim.supported = claim.evidenceIds.length ? 'evidence' : 'model';
      }
      const salutation =
        /Sehr geehrte[rn]?\s+(?!Damen\s+und\s+Herren)[^,\n]+/iu.exec(claim.text)?.[0] ||
        /Guten Tag\s+(?:Frau|Herr)\s+[^,\n]+/iu.exec(claim.text)?.[0];
      // A gendered salutation the person did not write is a guess (AC-04). The letter keeps its
      // paragraph with a neutral salutation instead of losing it, and with it every variant that
      // shares it (G2 T4 after #431: three rejected salutations emptied the whole draft).
      if (
        field === 'draft' &&
        salutation &&
        !message.toLocaleLowerCase().includes(salutation.toLocaleLowerCase())
      )
        claim.text = claim.text.replace(salutation, 'Guten Tag');
      if (
        field === 'draft' &&
        bindingDraftPatterns.some((pattern) => new RegExp(pattern, 'i').test(claim.text))
      )
        rules.push('binding_draft');
      if (/Quellen:|https?:\/\//iu.test(claim.text)) rules.push('source_in_text');
      const identity = `${field === 'draft' ? 'draft:' + conditionOf(claim, normalizeCondition) : ''}:${normalizePhrase(claim.text)}`;
      if (!requestedOutput && copiesEvidence(claim.text, copySources))
        rules.push('copies_evidence');
      if (seenClaims.has(identity)) rules.push('duplicate');
      if (!claim.text.trim()) rules.push('empty_text');
      if (field !== 'draft' && unsupportedEarlierDate(claim.text, [message, ...userFacts]))
        rules.push('temporal_inference');
      // An ordered output that is no letter (an analysis, a list) reports what its material
      // records as done; a paragraph citing existing evidence may say so in its own words. The
      // word-for-word condition removed all 15 sections of a document analysis (T5 validation
      // 19.12. after #265). Chat claims and letters keep the strict condition.
      const reportedOutput = requestedOutput && (artifact || field !== 'draft');
      const citesEvidence =
        claim.supported === 'evidence' &&
        claim.evidenceIds.length > 0 &&
        claim.evidenceIds.every((id) => ids.has(id));
      // A letter paragraph read by meaning (workbench-restatement): whether it states something as
      // done, who did it, and where it has it from. Without a verdict the strict rule applies.
      const verdict =
        field === 'draft' ? claim[require('./workbench-restatement').VERDICT] || null : null;
      // A restated action that a cited case document or screen of this conversation records
      // claims no execution of CET's own, whoever acted (gate G2 T4: the recorded receipt of the
      // counterpart's message; G1 T8: the recorded rejection). Our own unrecorded actions stay
      // forbidden. Same provenance test as the case-file rule of the letter-substance change.
      const recorded =
        verdict?.basis === 'record' &&
        citesEvidence &&
        claim.evidenceIds.some((id) => {
          const hit = evidence.find((entry) => entry.evidenceId === id);
          return hit?.retrievalSource === 'documents' && hit.metadata?.ownConversation === true;
        });
      // The recipient's own action, as their message or a record states it, restated back to
      // them ("your message of …") is a reference, no claim of ours.
      const recipientsOwn =
        verdict?.statesDone === true && verdict.actor === 'recipient' && verdict.basis !== 'none';
      // Our own side's action that neither a record carries nor the person reports in their own
      // words (a pasted mail thread: "was confirmed in time") is no fact (gate G2 T4: the letter
      // repeated the claim as a fact, because the quote stood in the person's messages).
      const ownClaimOnly =
        verdict?.actor === 'own' && verdict.basis !== 'person' && verdict.basis !== 'record';
      // An action the person reported in this conversation, quoted word for word from their own
      // messages, is their report and no claim of CET's own execution. A quote of a few letters
      // ("ich habe") proves no report, nor does the quote of an earlier claim they pasted.
      const personReport =
        !ownClaimOnly &&
        typeof claim.inputQuote === 'string' &&
        claim.inputQuote.trim().length >= MIN_REPORT_QUOTE &&
        [message, ...userFacts].some((fact) => String(fact || '').includes(claim.inputQuote));
      if (verdict?.recipientOwnAsOurs) rules.push('reversed_direction');
      // Our own side's done action counts even where the paragraph did not mark it as one.
      const statesDone =
        claim.completedAction || (verdict?.statesDone === true && verdict.actor === 'own');
      if (
        statesDone &&
        !verdict?.recipientOwnAsOurs &&
        !personReport &&
        !recorded &&
        !recipientsOwn &&
        !(field === 'draft' && claim.condition?.trim()) &&
        !(reportedOutput && citesEvidence) &&
        !(
          !ownClaimOnly &&
          claim.supported === 'evidence' &&
          claim.evidenceIds.some((id) =>
            evidence.find((hit) => hit.evidenceId === id)?.value?.includes(claim.text)
          )
        )
      )
        rules.push('completed_action');
      if (field !== 'draft' && asksQuestion(claim.text) && claim.questionTarget !== 'other')
        rules.push('question_in_claim');
      if (
        claim.supported === 'model'
          ? claim.evidenceIds.length !== 0
          : !claim.evidenceIds.length || !claim.evidenceIds.every((id) => ids.has(id))
      )
        rules.push('evidence_rules');
      for (const rule of rules) reject(field, rule, claim);
      if (rules.length) {
        if (field === 'draft') rejectedConditions.add(conditionOf(claim, normalizeCondition));
        return false;
      }
      seenClaims.add(identity);
      return true;
    });
    parsed[field] =
      field !== 'draft'
        ? filtered
        : filtered.filter((claim) => {
            const condition = conditionOf(claim, normalizeCondition);
            // A rejected shared block compromises every variant that uses it. An internal
            // deliverable without variants has no shared block: a rejected paragraph removes
            // only itself (LON-A interim status). Letters and drafts stay whole or are dropped.
            if (partialContent && !variants) return true;
            if (rejectedConditions.has('') || rejectedConditions.has(condition)) {
              reject(field, 'incomplete_variant', claim);
              return false;
            }
            return true;
          });
    if (field === 'draft' && !artifact) {
      if (
        original.some((claim) => conditionOf(claim, normalizeCondition)) &&
        !parsed.draft.some((claim) => conditionOf(claim, normalizeCondition))
      ) {
        for (const _claim of parsed.draft) reject(field, 'incomplete_variant');
        parsed.draft = [];
      }
      const conditions = [
        ...new Set(
          parsed.draft.map((claim) => conditionOf(claim, normalizeCondition)).filter(Boolean)
        ),
      ];
      const empty = new Set(
        (conditions.length ? conditions : ['']).filter(
          (condition) =>
            !substantive(
              parsed.draft.filter(
                (claim) =>
                  !conditionOf(claim, normalizeCondition) ||
                  conditionOf(claim, normalizeCondition) === condition
              )
            )
        )
      );
      const incomplete = new Set(
        requireCompleteDraft
          ? (conditions.length ? conditions : ['']).filter((condition) => {
              const letter = parsed.draft
                .filter(
                  (claim) =>
                    !conditionOf(claim, normalizeCondition) ||
                    conditionOf(claim, normalizeCondition) === condition
                )
                .map((claim) => claim.text)
                .join('\n');
              return (
                !/(?:Guten Tag|Sehr geehrte|Hallo)/iu.test(letter) ||
                !/(?:Mit freundlichen Grüßen|Freundliche Grüße|Viele Grüße|Beste Grüße)/iu.test(
                  letter
                )
              );
            })
          : []
      );
      parsed.draft = parsed.draft.filter((claim) => {
        const condition = conditionOf(claim, normalizeCondition);
        if (
          incomplete.has(condition) ||
          (!condition && conditions.length && incomplete.size === conditions.length)
        ) {
          reject(field, 'incomplete_letter');
          return false;
        }
        if (
          empty.has(condition) ||
          (!condition && conditions.length && empty.size === conditions.length)
        ) {
          reject(field, 'greeting_only');
          return false;
        }
        return true;
      });
      if (
        conditions.length &&
        !parsed.draft.some((claim) => conditionOf(claim, normalizeCondition))
      )
        parsed.draft = [];
      if (requireCompleteDraft && incomplete.size) parsed.draft = [];
    }
  }
  return parsed;
}
function repairForFilters(counts) {
  const rules = [...new Set([...counts.keys()].map((key) => key.split(':')[1]))];
  return [
    'Erzeuge die Antwort erneut und beachte diese Korrekturen:',
    ...rules.map((rule) => REASONS[rule]),
    'Jede bedingte Entwurfsvariante muss vollständig sein. Weitere ausdrücklich verlangte Ergebnisse wie Zusammenfassung und Prüfung in interpretation sowie nächste Schritte erhalten; expectation bleibt leer. Nur bei einer alleinstehenden Entwurfsbitte bleiben die übrigen Antwortfelder leer.',
  ].join('\n');
}
module.exports = {
  filterAnswer,
  repairForFilters,
  unsupportedEarlierDate,
  isInternalDescription,
  asksQuestion,
};
