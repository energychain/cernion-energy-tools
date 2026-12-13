'use strict';

// A short CPU profile of the running process for performance diagnosis (turn timing): sampled in
// process through node:inspector (no debugging port is opened), at most one at a time and for a
// bounded time. The result names code locations and their sampled time only, never data.

const inspector = require('node:inspector');

const MAX_SECONDS = 60;
const TOP = 40;
const state = { running: null, last: null };

const post = (session, method, params = {}) =>
  new Promise((resolve, reject) =>
    session.post(method, params, (error, result) => (error ? reject(error) : resolve(result)))
  );

// Self time per function from a V8 CPU profile, the largest first.
function summarize(profile, { top = TOP, root = process.cwd() } = {}) {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const interval =
    profile.samples.length > 0
      ? (profile.endTime - profile.startTime) / 1000 / profile.samples.length
      : 0;
  const self = new Map();
  for (const id of profile.samples) self.set(id, (self.get(id) || 0) + 1);
  const byFunction = new Map();
  for (const [id, count] of self) {
    const frame = nodes.get(id)?.callFrame || {};
    const url = String(frame.url || '')
      .replace(`file://${root}/`, '')
      .replace(root + '/', '');
    const key = `${frame.functionName || '(anonymous)'} ${url}:${(frame.lineNumber ?? -1) + 1}`;
    byFunction.set(key, (byFunction.get(key) || 0) + count);
  }
  // The nearest frame of the application's own code above each sampled function: which of its
  // calls spends the time inside a library (a PouchDB scan, JSON parsing).
  const parent = new Map();
  for (const node of profile.nodes)
    for (const child of node.children || []) parent.set(child, node.id);
  const own = (url) => /\/(src|services)\//u.test(url) && !url.includes('node_modules');
  const appCaller = (id) => {
    for (let at = id; at !== undefined; at = parent.get(at)) {
      const frame = nodes.get(at)?.callFrame || {};
      if (own(String(frame.url || '')))
        return `${frame.functionName || '(anonymous)'} ${String(frame.url)
          .replace(`file://${root}/`, '')
          .replace(/^file:\/\/.*?\/(src|services)\//u, '$1/')}:${(frame.lineNumber ?? -1) + 1}`;
    }
    return null;
  };
  const byCaller = new Map();
  for (const [id, count] of self) {
    const frame = nodes.get(id)?.callFrame || {};
    if (own(String(frame.url || ''))) continue;
    const caller = appCaller(id);
    if (caller) byCaller.set(caller, (byCaller.get(caller) || 0) + count);
  }
  const totalMs = Math.round((profile.endTime - profile.startTime) / 1000);
  const rows = [...byFunction.entries()]
    .map(([location, count]) => ({ location, ms: Math.round(count * interval) }))
    .toSorted((a, b) => b.ms - a.ms);
  const idle = rows
    .filter((row) => /^\((idle|program|garbage collector)\)/u.test(row.location))
    .reduce((sum, row) => ({ ...sum, [row.location.split(' ')[0]]: row.ms }), {});
  return {
    totalMs,
    samples: profile.samples.length,
    idle,
    top: rows.filter((row) => !/^\((idle|program)\)/u.test(row.location)).slice(0, top),
    // Library time by the application call it serves.
    callers: [...byCaller.entries()]
      .map(([location, count]) => ({ location, ms: Math.round(count * interval) }))
      .toSorted((a, b) => b.ms - a.ms)
      .slice(0, top),
  };
}

// Starts a profile for `seconds`; resolves with its summary when it ends.
async function profileFor(seconds) {
  if (state.running) return null;
  const duration = Math.min(Math.max(Number(seconds) || 10, 1), MAX_SECONDS);
  const session = new inspector.Session();
  session.connect();
  const startedAt = new Date().toISOString();
  state.running = { startedAt, seconds: duration };
  try {
    await post(session, 'Profiler.enable');
    await post(session, 'Profiler.setSamplingInterval', { interval: 1000 });
    await post(session, 'Profiler.start');
    await new Promise((resolve) => setTimeout(resolve, duration * 1000));
    const { profile } = await post(session, 'Profiler.stop');
    state.last = { startedAt, seconds: duration, ...summarize(profile) };
    return state.last;
  } finally {
    session.disconnect();
    state.running = null;
  }
}

const status = () => ({ running: state.running, last: state.last });

module.exports = { profileFor, status, summarize, MAX_SECONDS };
