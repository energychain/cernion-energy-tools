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
]);
const RUN_STATUSES = Object.freeze(['completed', 'stopped', 'failed']);

function blockId(doc, prefix) {
  return doc._id.slice(prefix.length);
}

function blockView(doc, { prefix, stateName }) {
  return {
    name: doc.name,
    id: blockId(doc, prefix),
    version: doc.version || 1,
    fromAnywhere: doc.fromAnywhere === true,
    start: { id: doc.startStateId, name: stateName(doc.startStateId) },
    end: { id: doc.endStateId, name: stateName(doc.endStateId) },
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
function resolveFlow(flow, blockDocs, { sameName, stateName, prefix }) {
  const activeDocs = blockDocs.filter((doc) => doc.active !== false);
  const named = flow.blocks.map((name) => {
    const active = activeDocs.find((doc) => sameName(doc.name, name));
    return active ? blockView(active, { prefix, stateName }) : { name, missing: true };
  });
  const returnPaths = activeDocs
    .filter((doc) => doc.fromAnywhere === true)
    .sort((a, b) => a.name.localeCompare(b.name, 'de'));
  const gaps = [];
  const blocks = [];
  // Preparation: a return path that brings any screen to the first block's start state (e.g.
  // the desktop). It runs first and belongs to the run like any other block.
  let prepare = null;
  if (flow.prepare) {
    const doc = activeDocs.find((d) => sameName(d.name, flow.prepare));
    const entry = doc
      ? { ...blockView(doc, { prefix, stateName }), prepare: true }
      : { name: flow.prepare, missing: true, prepare: true };
    const first = named[0];
    prepare = {
      name: entry.name,
      missing: Boolean(entry.missing),
      returnPath: Boolean(entry.fromAnywhere),
      leadsToStart: Boolean(
        !entry.missing && first && !first.missing && entry.end.id === first.start.id
      ),
    };
    blocks.push(entry);
    if (!entry.missing && first && !first.missing && !prepare.leadsToStart) {
      gaps.push({
        after: 0,
        from: entry.name,
        to: first.name,
        end: entry.end,
        next: first.start,
        bridge: null,
      });
    }
  }
  for (const [index, block] of named.entries()) {
    const previous = named[index - 1];
    if (previous && !previous.missing && !block.missing && previous.end.id !== block.start.id) {
      const bridge = returnPaths.find((doc) => doc.endStateId === block.start.id) || null;
      gaps.push({
        after: index,
        from: previous.name,
        to: block.name,
        end: previous.end,
        next: block.start,
        bridge: bridge ? { id: blockId(bridge, prefix), name: bridge.name } : null,
      });
      if (bridge) blocks.push({ ...blockView(bridge, { prefix, stateName }), bridge: true });
    }
    blocks.push(block);
  }
  const inputs = [...new Set(blocks.flatMap((block) => block.variables || []))];
  const missing = blocks.filter((block) => block.missing).map((block) => block.name);
  const ids = blocks.map((block) => block.id || null);
  const approval = flow.approval || null;
  // Learned for exactly these versions: a new active version needs a manual run again.
  const automatable =
    Boolean(approval) &&
    missing.length === 0 &&
    approval.blockIds.length === ids.length &&
    approval.blockIds.every((id, index) => id === ids[index]);
  return { blocks, gaps, inputs, missing, automatable, prepare };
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
  MAX_PAUSE_MS,
  RUN_STATUSES,
  normalizePauses,
  resolveFlow,
};
