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

// Appends one event to the day's chained file, within the per-minute cap; returns it or null.
function append(build) {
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
  const event = { at, ...build(), suppressedBefore: state.suppressed, previous: state.lastHash };
  state.suppressed = 0;
  event.hash = sha(JSON.stringify(event));
  fs.appendFileSync(file, `${JSON.stringify(event)}\n`);
  state.lastHash = event.hash;
  return event;
}

// Records one refused request; never throws, a failing log must not change the response.
function recordSecurityEvent({
  status,
  code,
  method,
  url,
  meta = {},
  remoteAddress = '',
  requestId = null,
  broker,
}) {
  if (!RECORDED.has(status)) return null;
  try {
    const event = append(() => ({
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
      // The request id the client received, so an audit finds the refusal (RFP IR-001).
      requestId: requestId ? String(requestId).slice(0, 80) : null,
    }));
    if (!event) return null;
    broker?.emit?.('security.event', event);
    // The operations log carries the same reference without content, so a support or audit
    // check finds the event without access to the data directory (RFP SEC-010).
    broker?.logger?.warn?.('Security event recorded', {
      kind: event.kind,
      code: event.code,
      status: event.status,
      route: event.route,
      tenantId: event.tenantId,
      requestId: event.requestId,
      hash: event.hash,
    });
    return event;
  } catch {
    return null;
  }
}

const GOVERNANCE_KINDS = new Set([
  'data_flow_register_unapproved',
  'egress_undeclared',
  'gate_blocked',
  'llm_training_blocked',
  'model_activation_unapproved',
  'org_model_fields_ignored',
  'parameter_refused',
  'tool_refused',
]);

// Records a governance event in the same chained log (RFP FR-EVI-005, FR-GAT-003, SEC-006, AI-006,
// SEC-007): a blocked action, a refused model call, an unapproved model configuration or a refused
// tool call or tool parameter. Without content:
// kind, tenant, actor, case and a short reason only. Never throws.
function recordGovernanceEvent({ kind, tenantId, actorId, caseId, reason, broker } = {}) {
  if (!GOVERNANCE_KINDS.has(kind)) return null;
  try {
    const event = append(() => ({
      kind,
      tenantId: tenantId || null,
      actorId: actorId || null,
      caseId: caseId || null,
      reason: String(reason || '').slice(0, 200),
    }));
    if (!event) return null;
    broker?.emit?.('governance.event', event);
    broker?.logger?.warn?.('Governance event recorded', {
      kind: event.kind,
      tenantId: event.tenantId,
      caseId: event.caseId,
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

// A client address as a stable pseudonym, never the address itself.
const clientRef = (remoteAddress) => (remoteAddress ? sha(remoteAddress).slice(0, 16) : null);

module.exports = {
  recordSecurityEvent,
  recordGovernanceEvent,
  verifyDay,
  resetForTests,
  clientRef,
};
