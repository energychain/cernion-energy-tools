'use strict';

// Mitdenken 1.2: a partial delivery names the ordered parts it lacks and keeps them in the case
// state, so they are not silently lost. Format comparison of the outline only: a part counts as
// delivered when the final text carries its title (or every missing section) as a heading.
const { sameHeading } = require('./workbench-artifact');

const headingsOf = (text) =>
  [...String(text || '').matchAll(/^#{1,6}\s+(.+?)\s*$/gm)].map((match) => match[1]);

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

const label = (part) =>
  part.whole || !part.sections?.length
    ? `„${part.title || 'Teil'}“`
    : part.sections.map((section) => `„${section}“`).join(', ') +
      (part.title ? ` (in „${part.title}“)` : '');

const CAUSE = {
  time_budget_exceeded: 'die verfügbare Zeit reichte nicht für alle Teile',
};

function partialNote(missing, cause) {
  if (!missing.length) return '';
  const why = CAUSE[cause] || 'meine Prüfungen haben sie nicht freigegeben';
  return `Noch nicht enthalten: ${missing.map(label).join('; ')}. Grund: ${why}. Diese Teile kann ich gesondert ausarbeiten, wenn du sie anforderst.`;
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

module.exports = { stillMissing, partialNote, pendingParts };
