'use strict';

// A letter draft carries no gap (format, not meaning): a bracket without a name, a bracket with
// an ellipsis after its name, an ellipsis character or three dots where a text part is missing.
// A named placeholder ("[… Datum]") stays: it marks one value the person fills in before sending.
// It is checked where the letter is final, after the disclosure review or its literal fallback:
// a sentence with a gap is dropped; a paragraph that loses most of itself, or keeps only short
// lines such as salutation and closing, is dropped whole; a letter with nothing left is unusable
// (gate parity run: "[… Datum …]" after a review timeout).
const disclosure = require('./workbench-disclosure-review');
const { schemaError, logInfo } = require('./workbench-llm-repair');

const gaps = (text) => disclosure.gaps(text, { keepNamed: true });
// A paragraph keeps a letter body only with one line of at least this length.
const BODY_LINE = 40;
const hasBody = (text) =>
  String(text || '')
    .split('\n')
    .some((line) => line.trim().length >= BODY_LINE);

const isSpace = (char) => char === ' ' || char === '\t' || char === '\u00a0';
const isUpper = (char) => Boolean(char) && char !== char.toLowerCase();

// A short word before the dot is an abbreviation ("z.", "Nr.", "ggf."), not a sentence end.
function abbreviation(text, dot) {
  let start = dot;
  while (start > 0 && !isSpace(text[start - 1]) && text[start - 1] !== '.') start--;
  const word = text.slice(start, dot);
  // A number before the dot ends a sentence ("laut Nr. 5."); only words are abbreviations.
  if (!/\p{L}/u.test(word)) return false;
  return word.length <= 2 || (word.length <= 4 && word === word.toLowerCase());
}

// Where the next sentence starts when the mark at `index` ends one, else -1: ".", "!" or "?"
// followed by a space and an upper-case letter. Three dots are no end, nor is an abbreviation.
function sentenceEnd(line, index) {
  const char = line[index];
  if (char !== '.' && char !== '!' && char !== '?') return -1;
  if (char === '.' && (line[index + 1] === '.' || line[index - 1] === '.')) return -1;
  let next = index + 1;
  while (next < line.length && isSpace(line[next])) next++;
  if (next === line.length || next === index + 1 || !isUpper(line[next])) return -1;
  if (char === '.' && abbreviation(line, index)) return -1;
  return next;
}

// The sentences of one line; the last one runs to the end of the line.
function lineSentences(line) {
  const out = [];
  let start = 0;
  for (let index = 0; index < line.length; index++) {
    const next = sentenceEnd(line, index);
    if (next === -1) continue;
    out.push(line.slice(start, next));
    start = next;
  }
  if (start < line.length) out.push(line.slice(start));
  return out;
}

// The paragraph without its sentences that hold a gap, and how many sentences it had and lost.
function withoutGaps(text) {
  let total = 0;
  let dropped = 0;
  const lines = String(text || '')
    .split('\n')
    .map((line) => {
      const sentences = lineSentences(line);
      total += sentences.filter((sentence) => sentence.trim()).length;
      const kept = sentences.filter((sentence) => {
        if (!gaps(sentence)) return true;
        dropped++;
        return false;
      });
      return kept.join('').trimEnd();
    });
  return {
    text: lines
      .join('\n')
      .replace(/\n{3,}/gu, '\n\n')
      .trim(),
    total,
    dropped,
    body: hasBody(lines.join('\n')),
  };
}

/**
 * Drops the sentences with a gap from the draft of a parsed answer, in place. A paragraph that
 * keeps less than half of its sentences, or no body line, is dropped whole. Returns counts and
 * whether the letter is left without a body (unusable): no paragraph, or only short lines such as
 * salutation and closing after a drop.
 */
function dropLetterGaps(parsed) {
  const draft = Array.isArray(parsed?.draft) ? parsed.draft : [];
  const counts = { paragraphs: draft.length, sentences: 0, dropped: 0, droppedParagraphs: 0 };
  if (!draft.length) return { ...counts, unusable: false };
  parsed.draft = draft.filter((claim) => {
    if (!gaps(claim?.text)) return true;
    const result = withoutGaps(claim.text);
    counts.sentences += result.total;
    counts.dropped += result.dropped;
    if (!result.body || result.total - result.dropped < result.total / 2) {
      counts.droppedParagraphs++;
      return false;
    }
    claim.text = result.text;
    return true;
  });
  const unusable = counts.dropped > 0 && !parsed.draft.some((claim) => hasBody(claim?.text));
  return { ...counts, unusable };
}

const REPAIR_INSTRUCTION =
  'Der Entwurf enthielt Lücken (eckige Klammern ohne Bezeichnung oder Auslassungspunkte). Schreibe jeden Satz vollständig; ein unbekannter Einzelwert steht nur als benannter Platzhalter [… Bezeichnung].';

/** The answer with its letter checked: counts logged, an unusable letter gets another attempt. */
function finishLetter(parsed, logger) {
  const letter = dropLetterGaps(parsed);
  if (letter.dropped) logInfo(logger, 'Workbench letter gaps', { phase: 'answer', ...letter });
  if (letter.unusable) {
    const error = schemaError([], 'draft_filtered');
    error.repairInstruction = REPAIR_INSTRUCTION;
    throw error;
  }
  return parsed;
}

module.exports = { dropLetterGaps, finishLetter, withoutGaps, lineSentences };
