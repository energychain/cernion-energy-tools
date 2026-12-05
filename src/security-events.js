'use strict';

// Security event log (RFP SEC-010): every request the API refuses for missing authentication or
// authorisation (401/403) is recorded revision-near: one JSON line per event in a daily file,
// chained by hash so a removed or altered line is detectable, without the client address in
// plain text, and pruned after the retention period. A broker event lets alerting react.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const RECORDED = new Set([401, 403]);
const state = { lastHash: '', lastDay: '', pruned: '', minute: '', count: 0, suppressed: 0 };
// A flood of refused requests (a scanner) is capped per minute; the next recorded event names how
// many were left out, so the log stays complete in count without filling the disk.
const PER_MINUTE = () => Math.max(1, Number(process.env.SECURITY_EVENTS_PER_MINUTE) || 300);

const directory = () =>
  process.env.SECURITY_EVENTS_PATH || path.join(process.cwd(), 'data', 'security-events');
const retentionDays = () => Math.max(1, Number(process.env.SECURITY_EVENTS_RETENTION_DAYS) || 180);
const sha = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

function prune(dir, today) {
  if (state.pruned === today) return;
  state.pruned = today;
  const limit = Date.now() - retentionDays() * 86400000;
  for (const name of fs.readdirSync(dir)) {
    const day = /^(\d{4}-\d{2}-\d{2})\.jsonl$/u.exec(name)?.[1];
    if (day && Date.parse(`${day}T00:00:00Z`) < limit)
      fs.rmSync(path.join(dir, name), { force: true });
  }
}

function lastHashOf(file) {
  try {
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    return JSON.parse(lines.at(-1)).hash || '';
  } catch {
    return '';
  }
}

// Records one refused request; never throws, a failing log must not change the response.
function recordSecurityEvent({ status, code, method, url, meta = {}, remoteAddress = '', broker }) {
  if (!RECORDED.has(status)) return null;
  try {
    const dir = directory();
    fs.mkdirSync(dir, { recursive: true });
    const at = new Date().toISOString();
    const minute = at.slice(0, 16);
    if (state.minute !== minute) Object.assign(state, { minute, count: 0 });
    if (++state.count > PER_MINUTE()) {
      state.suppressed += 1;
      return null;
    }
    const today = at.slice(0, 10);
    const file = path.join(dir, `${today}.jsonl`);
    if (state.lastDay !== today) {
      state.lastDay = today;
      state.lastHash = lastHashOf(file);
      prune(dir, today);
    }
    const event = {
      at,
      kind: status === 401 ? 'authentication_refused' : 'authorisation_refused',
      status,
      code: String(code || ''),
      method: String(method || ''),
      route: String(url || '')
        .split('?')[0]
        .slice(0, 200),
      tenantId: meta.tenantId || meta.authUser?.tenantId || meta.apiToken?.tenantId || null,
      actorId: meta.authUser?.userId || meta.apiToken?.id || null,
      client: remoteAddress ? sha(remoteAddress).slice(0, 16) : null,
      suppressedBefore: state.suppressed,
      previous: state.lastHash,
    };
    state.suppressed = 0;
    event.hash = sha(JSON.stringify(event));
    fs.appendFileSync(file, `${JSON.stringify(event)}\n`);
    state.lastHash = event.hash;
    broker?.emit?.('security.event', event);
    // The operations log carries the same reference without content, so a support or audit
    // check finds the event without access to the data directory (RFP SEC-010).
    broker?.logger?.warn?.('Security event recorded', {
      kind: event.kind,
      code: event.code,
      status: event.status,
      route: event.route,
      tenantId: event.tenantId,
      hash: event.hash,
    });
    return event;
  } catch {
    return null;
  }
}

// Verifies the chain of one day's file: every line's hash matches its content and its predecessor.
function verifyDay(day) {
  const file = path.join(directory(), `${day}.jsonl`);
  const lines = fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
    : [];
  let previous = null;
  for (const [index, line] of lines.entries()) {
    const event = JSON.parse(line);
    const { hash, ...rest } = event;
    if (sha(JSON.stringify(rest)) !== hash) return { valid: false, line: index + 1 };
    if (previous !== null && event.previous !== previous) return { valid: false, line: index + 1 };
    previous = hash;
  }
  return { valid: true, events: lines.length };
}

function resetForTests() {
  Object.assign(state, {
    lastHash: '',
    lastDay: '',
    pruned: '',
    minute: '',
    count: 0,
    suppressed: 0,
  });
}

module.exports = { recordSecurityEvent, verifyDay, resetForTests };
