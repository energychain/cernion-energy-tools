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

// Mitdenken 1.4 ("Lieferstand statt Schätzung"): an outlined delivery leaves a record per ordered
// part: delivered (its title stands as a heading), the size of its section and the ordered
// sections it lacks. A part is thin when it lacks ordered sections or its section is well below
// the median of the delivered ones. Format comparison of the outline only, no reading of content.
const THIN_SHARE = 0.5;

// Heading lines of a text with their line index and Markdown level.
function headingRows(lines) {
  return lines.flatMap((line, index) => {
    const title = headingsOf(line)[0];
    return title ? [{ index, title, level: line.length - line.replace(/^#+/u, '').length }] : [];
  });
}

// Each ordered part's section: from its title heading to the next heading of the same or a
// higher level, searched in outline order.
function partSections(parts, text) {
  const lines = String(text || '').split('\n');
  const rows = headingRows(lines);
  let from = 0;
  return parts.map((part) => {
    const start = rows.find((row) => row.index >= from && sameHeading(row.title, part.title));
    if (!start) return { part, delivered: false, chars: 0, headings: [] };
    const end = rows.find((row) => row.index > start.index && row.level <= start.level);
    const stop = end ? end.index : lines.length;
    from = stop;
    return {
      part,
      delivered: true,
      chars: lines
        .slice(start.index + 1, stop)
        .join('\n')
        .trim().length,
      headings: rows
        .filter((row) => row.index > start.index && row.index < stop)
        .map((row) => row.title),
    };
  });
}

function deliveryRecord(request, text, { turn } = {}) {
  const parts = request?.requested && !request.resumed ? request.parts || [] : [];
  if (parts.length < 2) return null;
  const sections = partSections(parts, text);
  const sizes = sections.filter((item) => item.delivered).map((item) => item.chars);
  if (!sizes.length) return null;
  const floor = require('./pilot-metrics').median(sizes) * THIN_SHARE;
  return {
    turn: Number(turn) || 0,
    basis: String(request.basis || '').slice(0, 2000),
    parts: sections.map(({ part, delivered, chars, headings }) => {
      const missingSections = delivered
        ? (part.sections || []).filter(
            (section) => !headings.some((heading) => sameHeading(heading, section))
          )
        : [];
      return {
        title: part.title || '',
        delivered,
        chars,
        missingSections,
        thin: delivered && (missingSections.length > 0 || chars < floor),
      };
    }),
  };
}

// Keeps the record of an outlined delivery in the case state; other turns leave it as it is.
function recordDelivery(caseState, request, text) {
  if (!caseState || !text) return;
  const record = deliveryRecord(request, text, { turn: caseState.turn });
  if (record) caseState.deliveryRecord = record;
}

// The turn right after an outlined delivery goes on without an order of its own (goesOn): the
// answer gets the record as delivery in the case view, so its status sentence states facts.
// Missing parts keep their own path (resumePending), which sets an ordered output.
function deliveryView(situation = {}, previous = null) {
  const record = previous?.deliveryRecord;
  if (!record?.parts?.length || record.turn !== previous.turn) return {};
  if (!goesOn(situation) || situation.requestedOutput?.requested) return {};
  return {
    delivery: {
      parts: record.parts.map(({ title, delivered, thin, chars, missingSections }) => ({
        title,
        delivered,
        thin,
        chars,
        missingSections,
      })),
    },
  };
}

module.exports = {
  deliveryRecord,
  recordDelivery,
  deliveryView,
  goesOn,
  stillMissing,
  partialNote,
  pendingParts,
  pendingOutput,
  resumePending,
};
