'use strict';

// Mitdenken 1.2: a partial delivery names the ordered parts it lacks and keeps them in the case
// state, so they are not silently lost. Format comparison of the outline only: a part counts as
// delivered when the final text carries its title (or every missing section) as a heading.
const { sameHeading, headingLines: headingsOf } = require('./workbench-artifact');

// What the review left missing: the review may add a section for a missing outline title.
function stillMissing(missing, responseText) {
  const headings = headingsOf(responseText);
  const shown = (title) =>
    Boolean(title) && headings.some((heading) => sameHeading(heading, title));
  return (Array.isArray(missing) ? missing : []).flatMap((part) => {
    if (part.whole) return shown(part.title) ? [] : [part];
    const sections = (part.sections || []).filter((section) => !shown(section));
    return sections.length ? [{ ...part, sections }] : [];
  });
}

function label(part) {
  const title = `„${part.title || 'Teil'}“`;
  if (part.whole || !part.sections?.length) return title;
  const sections = part.sections.map((section) => `„${section}“`).join(', ');
  return part.title ? `${sections} (in ${title})` : sections;
}

const CAUSE = {
  time_budget_exceeded: 'die verfügbare Zeit reichte nicht für alle Teile',
};

function partialNote(missing, cause) {
  if (!missing.length) return '';
  const why = CAUSE[cause] || 'meine Prüfungen haben sie nicht freigegeben';
  return `Noch nicht enthalten: ${missing.map(label).join('; ')}. Grund: ${why}. Wenn du möchtest, arbeite ich diese Teile als Nächstes aus.`;
}

function pendingParts(missing, { basis, cause, turn }) {
  if (!missing.length) return null;
  return {
    basis: String(basis || '').slice(0, 2000),
    reason: cause || '',
    turn: Number(turn) || 0,
    parts: missing.map(({ whole, ...part }) => ({ ...part, whole: Boolean(whole) })),
  };
}

// The turn asks what comes next or asks CET to continue, without new facts.
const GOES_ON = new Set(['next_step', 'continue']);
const goesOn = (situation) => GOES_ON.has(situation?.followupKind);

// Mitdenken 1.3: the turn right after a partial delivery continues with the parts it lacked when
// the understanding sees no new order of its own: a question about how to go on without new facts
// or a request to continue (goesOn) or an order that names no parts. A new order with its own parts, a
// topic change or a later turn starts fresh. Structure only, no wording of the message is read.
function resumePending(situation = {}, previous = null) {
  const pending = previous?.pendingParts;
  if (!pending?.parts?.length || pending.turn !== previous.turn) return null;
  const own = situation.requestedOutput;
  if (own?.requested && own.parts?.length) return null;
  const continues =
    goesOn(situation) ||
    (own?.requested === true && !['none', 'new_information'].includes(situation.followupKind));
  if (!continues) return null;
  return pendingOutput(pending, own);
}

// The order of exactly the pending parts (the continuation and the background completion).
function pendingOutput(pending, own = null) {
  return {
    requested: true,
    basis: pending.basis,
    kind: 'internal',
    parts: pending.parts.map(({ whole: _whole, ...part }) => part),
    constraints: own?.constraints || [],
    forbiddenTerms: own?.forbiddenTerms || [],
    subjects: [],
    resumed: true,
  };
}

module.exports = {
  goesOn,
  stillMissing,
  partialNote,
  pendingParts,
  pendingOutput,
  resumePending,
};
