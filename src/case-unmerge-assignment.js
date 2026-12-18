'use strict';

// Separating a merged case with material added in the meantime (RFP FR-COR-004, UAT COR-004
// edge case): notes, documents and tasks that reached the joint case after the merge are not
// silently kept by the target. CET lists them and the person assigns each one: it stays with the
// joint case (current), moves to the separated case (separated), or belongs to both (both). Nothing
// is deleted: a moved note stays in the joint case marked as separated, so its ids and the claims
// citing it stay intact; the separated case gets a copy that names its origin.

const { createCaseState, normalizeCaseState } = require('./case-state');

const TARGETS = ['current', 'separated', 'both'];
const LABEL_CHARS = 160;

const list = (value) => (Array.isArray(value) ? value : []);
const short = (value) => {
  const text = String(value || '')
    .replace(/\s+/gu, ' ')
    .trim();
  return text.length > LABEL_CHARS ? `${text.slice(0, LABEL_CHARS - 1)}…` : text;
};

// Material of the joint case newer than the merge, numbered for the question. Without the case
// turn of the merge (merges before this change) nothing can be told apart: null.
function addedSince(caseState, mergeTurn) {
  if (!Number.isInteger(mergeTurn)) return null;
  const state = normalizeCaseState(caseState);
  const evidence = state.evidence
    .filter((item) => item.turn > mergeTurn && !item.separatedTo)
    .map((item) => ({
      kind: 'evidence',
      id: item.id,
      label: `Notiz/Beleg: ${short(item.content || item.source)}`,
    }));
  const tasks = state.nextActions
    .filter((row) => row.updatedAtTurn > mergeTurn)
    .map((row) => ({ kind: 'task', id: row.actionId, label: `Aufgabe: ${short(row.action)}` }));
  return [...evidence, ...tasks].map((item, index) => ({ ...item, n: index + 1 }));
}

function question(items, { currentRef, separatedRef }) {
  return [
    `Seit der Zusammenführung ist im Fall ${currentRef} Folgendes hinzugekommen:`,
    ...items.map((item) => `${item.n}. ${item.label}`),
    `Wohin gehört jeder Eintrag: bei ${currentRef} bleiben, zu ${separatedRef} wechseln oder in beide Fälle? Erst danach trenne ich ${separatedRef} ab; bis dahin bleibt die Zusammenführung bestehen.`,
  ].join('\n');
}

// The person's assignment as {n: target}; complete only when every listed item has one.
function assignmentOf(items, rows) {
  const byNumber = new Map();
  for (const row of list(rows)) {
    const n = Number(row?.item);
    if (TARGETS.includes(row?.to) && items.some((item) => item.n === n)) byNumber.set(n, row.to);
  }
  return {
    complete: items.every((item) => byNumber.has(item.n)),
    targetOf: (item) => byNumber.get(item.n),
  };
}

const nextNumber = (prefix, ids) =>
  Math.max(
    0,
    ...ids.map((id) => Number(String(id).slice(prefix.length))).filter(Number.isInteger)
  ) + 1;

// Applies the assignment to both case states; returns them with the audit record.
function applyAssignment({ current, separated, items, targetOf, refs }) {
  const joint = normalizeCaseState(current);
  const own = separated ? normalizeCaseState(separated) : createCaseState();
  const record = [];
  for (const item of items) {
    const to = targetOf(item);
    record.push({ n: item.n, kind: item.kind, id: item.id, to });
    if (to === 'current') continue;
    const origin = { case: refs.currentRef, id: item.id };
    if (item.kind === 'evidence') {
      const index = joint.evidence.findIndex((row) => row.id === item.id);
      const copy = {
        ...joint.evidence[index],
        id: `E${nextNumber(
          'E',
          own.evidence.map((row) => row.id)
        )}`,
        turn: own.turn,
        copiedFrom: origin,
      };
      delete copy.separatedTo;
      own.evidence.push(copy);
      if (to === 'separated')
        joint.evidence[index] = { ...joint.evidence[index], separatedTo: refs.separatedRef };
    } else {
      const index = joint.nextActions.findIndex((row) => row.actionId === item.id);
      own.nextActions.push({
        ...joint.nextActions[index],
        actionId: `A${nextNumber(
          'A',
          own.nextActions.map((row) => row.actionId)
        )}`,
        dependsOn: [],
        copiedFrom: origin,
      });
      if (to === 'separated') joint.nextActions.splice(index, 1);
    }
  }
  return { current: joint, separated: own, record };
}

module.exports = { TARGETS, addedSince, applyAssignment, assignmentOf, question };
