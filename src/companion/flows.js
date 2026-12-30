'use strict';

/**
 * Flows (Abläufe) of the CET Companion: a fixed order of building blocks of one connection.
 *
 * A flow names its blocks; a run always uses each block's active version. The chain is checked:
 * where a block's end state is not the next block's start state, there is a gap. A flow must be
 * run once with every step confirmed by hand ("Übernehmen"); that run records how long the user
 * looked at each step before confirming it. Only then may the flow run on its own, with these
 * pauses, and only as long as the blocks are the same versions as in that run.
 *
 * Input values (e.g. a MaLo) are asked for when a run starts and never stored.
 */

const MAX_PAUSE_MS = 10 * 60 * 1000;
const BLOCK_RESULTS = Object.freeze([
  'ok',
  'start_mismatch',
  'end_mismatch',
  'failed',
  'cancelled',
  // Not needed: the screen already showed the start of a later block when the run began.
  'skipped',
]);
const RUN_STATUSES = Object.freeze(['completed', 'stopped', 'failed']);

function blockId(doc, prefix) {
  return doc._id.slice(prefix.length);
}

// stateDetails (optional) adds what recognises a state (features, variants) to its reference, so
// a run checks states by how they look, not by their name alone.
function blockView(doc, { prefix, stateName, stateDetails = () => ({}) }) {
  return {
    name: doc.name,
    id: blockId(doc, prefix),
    version: doc.version || 1,
    fromAnywhere: doc.fromAnywhere === true,
    start: {
      id: doc.startStateId,
      name: stateName(doc.startStateId),
      ...stateDetails(doc.startStateId),
    },
    end: { id: doc.endStateId, name: stateName(doc.endStateId), ...stateDetails(doc.endStateId) },
    steps: doc.steps,
    variables: doc.variables || [],
  };
}

/**
 * Resolves the flow's block names to the active versions among `blockDocs` (same connection)
 * and checks the chain. `sameName` compares names the way the service does; `stateName` maps
 * a state id to its name.
 *
 * A return path (Rückweg) is a block that works from any screen and ends in a fixed state, e.g.
 * the main page. Where a block ends elsewhere than the next one starts and a return path ends
 * in the next block's start state, the gap is bridged: the return path runs in between. The
 * bridged block appears in `blocks` with `bridge: true`, so runs, results and pauses include it.
 */
function resolveFlow(flow, blockDocs, { sameName, stateName, stateDetails, prefix }) {
  const activeDocs = blockDocs.filter((doc) => doc.active !== false);
  const view = (doc) => blockView(doc, { prefix, stateName, stateDetails });
  // A named extra block (preparation, finish) as entry of the run, marked with its role.
  const extra = (name, role) => {
    const doc = activeDocs.find((d) => sameName(d.name, name));
    return doc ? { ...view(doc), [role]: true } : { name, missing: true, [role]: true };
  };
  const named = flow.blocks.map((name) => {
    const active = activeDocs.find((doc) => sameName(doc.name, name));
    return active ? view(active) : { name, missing: true };
  });
  const returnPaths = activeDocs
    .filter((doc) => doc.fromAnywhere === true)
    .sort((a, b) => a.name.localeCompare(b.name, 'de'));
  const gaps = [];
  const blocks = [];
  // Preparation: a return path that brings any screen to the first block's start state (e.g.
  // the desktop). It runs first and belongs to the run like any other block.
  const prepare = flow.prepare ? prepareEntry(extra(flow.prepare, 'prepare'), named[0]) : null;
  if (prepare) {
    blocks.push(prepare.entry);
    if (prepare.gap) gaps.push(prepare.gap);
  }
  for (const [index, block] of named.entries()) {
    const gap = gapBefore(named[index - 1], block, index, returnPaths, prefix);
    if (gap) gaps.push(gap);
    if (gap?.bridge) {
      const bridge = returnPaths.find((doc) => blockId(doc, prefix) === gap.bridge.id);
      blocks.push({ ...view(bridge), bridge: true });
    }
    blocks.push(block);
  }
  // Finish: a return path after the last block that restores the origin (e.g. the main page), so
  // the next run can skip the blocks that only lead there.
  let finish = null;
  if (flow.finish) {
    const entry = extra(flow.finish, 'finish');
    finish = {
      name: entry.name,
      missing: Boolean(entry.missing),
      returnPath: Boolean(entry.fromAnywhere),
      ...(entry.end ? { end: entry.end } : {}),
    };
    blocks.push(entry);
  }
  const inputs = [...new Set(blocks.flatMap((block) => block.variables || []))];
  const missing = blocks.filter((block) => block.missing).map((block) => block.name);
  const ids = blocks.map((block) => block.id || null);
  const automatable = missing.length === 0 && approvedFor(flow.approval, ids);
  const learning = pendingLearning(flow.learning, ids, { automatable, missing });
  const readOnlyBlockers = blockersOfReadOnly(blocks);
  // Read-only only as the person marked it, for exactly these versions, and never with a step
  // that by itself confirms, deletes or opens something for editing.
  const readOnly =
    missing.length === 0 && !readOnlyBlockers.length && approvedFor(flow.readOnly, ids);
  return {
    blocks,
    gaps,
    inputs,
    missing,
    automatable,
    learning,
    readOnly,
    readOnlyBlockers,
    prepare: prepare?.summary || null,
    finish,
  };
}

/** The preparation entry, its summary and the gap when it does not lead to the first block. */
function prepareEntry(entry, first) {
  const comparable = !entry.missing && first && !first.missing;
  const leadsToStart = Boolean(comparable && entry.end.id === first.start.id);
  const summary = {
    name: entry.name,
    missing: Boolean(entry.missing),
    returnPath: Boolean(entry.fromAnywhere),
    leadsToStart,
  };
  const gap =
    comparable && !leadsToStart
      ? {
          after: 0,
          from: entry.name,
          to: first.name,
          end: entry.end,
          next: first.start,
          bridge: null,
        }
      : null;
  return { entry, summary, gap };
}

/** The gap between two named blocks, bridged by a return path ending in the next start. */
function gapBefore(previous, block, index, returnPaths, prefix) {
  if (!previous || previous.missing || block.missing || previous.end.id === block.start.id)
    return null;
  const bridge = returnPaths.find((doc) => doc.endStateId === block.start.id) || null;
  return {
    after: index,
    from: previous.name,
    to: block.name,
    end: previous.end,
    next: block.start,
    bridge: bridge ? { id: blockId(bridge, prefix), name: bridge.name } : null,
  };
}

// Steps that rule out "read-only" whatever the person says: a double click runs a list's
// default action (often "edit", i.e. taking a task over), Enter the default button, Delete
// deletes. Fixed safety rule on the action type, not on any label.
const KEYS_NOT_READ_ONLY = new Set(['enter', 'delete']);

function blocksReadOnly(action) {
  if (action?.type === 'double_click') return 'double_click';
  if (action?.type !== 'key') return null;
  const last = String(action.key || '')
    .split('+')
    .pop()
    .trim()
    .toLowerCase();
  return KEYS_NOT_READ_ONLY.has(last) ? 'key' : null;
}

/** Every step of the run's blocks that rules out marking the flow read-only. */
function blockersOfReadOnly(blocks) {
  const found = [];
  for (const block of blocks) {
    for (const [index, step] of (block.steps || []).entries()) {
      const reason = blocksReadOnly(step.action);
      if (reason) found.push({ block: block.name, step: index + 1, reason });
    }
  }
  return found;
}

/** The person's read-only mark for these block versions (null with blockers or gaps). */
function readOnlyMark(resolved, { by, at }) {
  if (resolved.missing.length || resolved.readOnlyBlockers.length) return null;
  return { blockIds: resolved.blocks.map((block) => block.id), by, at };
}

/** Learned for exactly these versions: a new active version needs a manual run again. */
function approvedFor(approval, ids) {
  return (
    Boolean(approval) &&
    approval.blockIds.length === ids.length &&
    approval.blockIds.every((id, index) => id === ids[index])
  );
}

// A flow counts as learned after this many manual runs in a row without correction; the person
// then confirms that it may run by itself (nothing switches automatically).
const LEARN_RUNS = 3;

/** Not yet approved for these versions: how many manual runs in a row went without correction. */
function pendingLearning(learning, ids, { automatable, missing }) {
  if (automatable || missing.length) return null;
  return learningView(learning, ids);
}

/** The clean runs for exactly these block versions (a new version starts at 0). */
function learningView(learning, ids) {
  const runIds = approvedFor(learning, ids) ? learning.runIds || [] : [];
  return {
    cleanRuns: runIds.length,
    needed: LEARN_RUNS,
    ready: runIds.length >= LEARN_RUNS,
    runIds,
  };
}

/**
 * The learning record after a manual run: a clean run (complete, every step confirmed, same block
 * versions) adds to the count, anything else starts it again. Pauses of the latest clean run are
 * kept for the approval.
 */
function learningAfter(learning, ids, { runId, clean, pauses }) {
  const previous = approvedFor(learning, ids) ? learning.runIds || [] : [];
  if (!clean) return { blockIds: ids, runIds: [], pauses: null };
  return { blockIds: ids, runIds: [...previous, runId].slice(-LEARN_RUNS), pauses };
}

/**
 * A run is complete when every block is ok, except blocks skipped at the very start because the
 * screen already showed a later block's start (at least one block ran).
 */
function approvableResults(results) {
  let leading = true;
  for (const result of results) {
    if (result === 'skipped' && leading) continue;
    leading = false;
    if (result !== 'ok') return false;
  }
  return !leading;
}

/**
 * Pauses of blocks a run skipped are taken from the previous approval where it covered the same
 * block version at the same position; otherwise they stay 0 (confirmed by hand when needed).
 */
function mergeSkippedPauses(pauses, results, previous, runBlocks) {
  if (!pauses || !previous?.pauses) return pauses;
  return pauses.map((row, index) =>
    results[index] === 'skipped' &&
    previous.blockIds?.[index] === runBlocks[index]?.id &&
    previous.pauses[index]?.length === row.length
      ? previous.pauses[index]
      : row
  );
}

/** Pauses of a manual run must fit the steps of the run's blocks; values are clipped. */
function normalizePauses(pauses, blocks) {
  // A return path may repeat its steps; the pauses of one round are kept.
  if (!Array.isArray(pauses) || pauses.length !== blocks.length) return null;
  const out = [];
  for (const [index, block] of blocks.entries()) {
    const row = pauses[index];
    if (!Array.isArray(row) || row.length !== block.steps.length) return null;
    out.push(row.map((ms) => Math.max(0, Math.min(MAX_PAUSE_MS, Math.round(Number(ms) || 0)))));
  }
  return out;
}

module.exports = {
  BLOCK_RESULTS,
  LEARN_RUNS,
  learningAfter,
  learningView,
  approvableResults,
  mergeSkippedPauses,
  MAX_PAUSE_MS,
  RUN_STATUSES,
  normalizePauses,
  readOnlyMark,
  resolveFlow,
};
