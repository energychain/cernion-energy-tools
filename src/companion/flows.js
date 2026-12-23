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

/**
 * Resolves the flow's block names to the active versions among `blockDocs` (same connection)
 * and checks the chain. `sameName` compares names the way the service does; `stateName` maps
 * a state id to its name.
 */
function resolveFlow(flow, blockDocs, { sameName, stateName, prefix }) {
  const blocks = flow.blocks.map((name) => {
    const versions = blockDocs.filter((doc) => sameName(doc.name, name));
    const active = versions.find((doc) => doc.active !== false) || null;
    if (!active) return { name, missing: true };
    return {
      name: active.name,
      id: blockId(active, prefix),
      version: active.version || 1,
      start: { id: active.startStateId, name: stateName(active.startStateId) },
      end: { id: active.endStateId, name: stateName(active.endStateId) },
      steps: active.steps,
      variables: active.variables || [],
    };
  });
  const gaps = [];
  for (let i = 0; i + 1 < blocks.length; i += 1) {
    const a = blocks[i];
    const b = blocks[i + 1];
    if (a.missing || b.missing) continue;
    if (a.end.id !== b.start.id) gaps.push({ after: i + 1, end: a.end, next: b.start });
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
  return { blocks, gaps, inputs, missing, automatable };
}

/** Pauses of a manual run must fit the steps of the run's blocks; values are clipped. */
function normalizePauses(pauses, blocks) {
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
