'use strict';

// Companion jobs: a case asks the companion to run an approved (automatable) flow. CET creates
// the job during a case turn; the person's companion, connected to the flow's system, claims it,
// runs the flow automatically, hands the downloaded files over into the case and finishes the
// job. The input values (e.g. a market location id) come from the case and stay on the job only
// until it is finished.

const JOB_PREFIX = 'cjb:';
const JOB_STATUSES = Object.freeze(['queued', 'claimed', 'done', 'failed', 'expired']);
const OPEN = new Set(['queued', 'claimed']);
// A claimed job whose companion went silent this long is offered again.
const LEASE_MS = 30 * 60 * 1000;
// A job nobody picked up within this time expires (the case hears about it).
const QUEUE_TTL_MS = 24 * 60 * 60 * 1000;
// The same flow with the same values for the same case is not queued twice within this time.
const DEDUP_MS = 60 * 60 * 1000;
const MAX_JOB_FILES = 20;
// A companion that asked for work within this time counts as connected (it asks every 15 s).
const PRESENCE_MS = 2 * 60 * 1000;
const PRESENCE_PREFIX = 'cpr:';

/** The presence document of one person's companion on one connection. */
function presenceId(tenantId, actorId, connectionKey) {
  const hash = require('node:crypto')
    .createHash('sha256')
    .update([tenantId, actorId, connectionKey].join('\u0000'))
    .digest('hex')
    .slice(0, 40);
  return `${PRESENCE_PREFIX}${hash}`;
}

function valuesKey(values = {}) {
  return JSON.stringify(
    Object.keys(values)
      .sort((a, b) => a.localeCompare(b))
      .map((key) => [key, String(values[key])])
  );
}

/** An open or recent job of the same case, flow and values: the new one would repeat it. */
function duplicateOf(jobs, { caseId, flowId, values }, now = Date.now()) {
  const key = valuesKey(values);
  return (
    jobs.find(
      (job) =>
        job.caseId === caseId &&
        job.flowId === flowId &&
        job.valuesKey === key &&
        (OPEN.has(job.status) || now - Date.parse(job.createdAt) < DEDUP_MS)
    ) || null
  );
}

/** Whether a companion may claim this job now (queued, or claimed by a companion gone silent). */
function claimable(job, now = Date.now()) {
  if (job.status === 'queued') return now - Date.parse(job.createdAt) < QUEUE_TTL_MS;
  return job.status === 'claimed' && Date.parse(job.leaseUntil || 0) < now;
}

function expired(job, now = Date.now()) {
  return job.status === 'queued' && now - Date.parse(job.createdAt) >= QUEUE_TTL_MS;
}

/** What the companion sees of a job: no tenant internals, values only while it is open. */
function publicJob(doc) {
  return {
    id: doc._id.slice(JOB_PREFIX.length),
    status: doc.status,
    caseRef: doc.caseRef || null,
    flow: { id: doc.flowId, name: doc.flowName },
    connectionKey: doc.connectionKey,
    ...(OPEN.has(doc.status) ? { values: doc.values || {} } : {}),
    files: (doc.files || []).map(({ name, size, accepted, reason }) => ({
      name,
      size,
      accepted,
      ...(reason ? { reason } : {}),
    })),
    createdAt: doc.createdAt,
    ...(doc.finishedAt ? { finishedAt: doc.finishedAt } : {}),
  };
}

/** Why a file was not taken into the case, in words for the chat (no file content). */
function refusalText(error) {
  if (
    String(error?.type || '').startsWith('FILE_CHANNEL') ||
    error?.type === 'WORKBENCH_DOCUMENT_LIMIT'
  )
    return String(error.message || '').slice(0, 200);
  if (error?.message === 'Document text required') return 'kein lesbarer Inhalt';
  return 'konnte nicht in die Fallakte übernommen werden';
}

function filesText(count) {
  return count === 1 ? '1 Datei liegt' : `${count} Dateien liegen`;
}

/** The first line of the result: what happened to the flow. */
function headline(job, flow, accepted) {
  if (job.status === 'done') {
    if (!accepted)
      return `Der Companion hat den Ablauf ${flow} ausgeführt; dabei sind keine Dateien angekommen.`;
    return `Der Companion hat den Ablauf ${flow} ausgeführt; ${filesText(accepted)} jetzt als Unterlage in diesem Fall:`;
  }
  if (job.status === 'expired')
    return `Der Ablauf ${flow} wurde nicht ausgeführt: Kein Companion mit dieser Verbindung hat ihn innerhalb eines Tages übernommen.`;
  const note = job.note ? ` (${job.note})` : '';
  const kept = accepted ? ' Diese Dateien sind trotzdem im Fall:' : '';
  return `Der Ablauf ${flow} ist im Companion nicht durchgelaufen${note}.${kept}`;
}

/** The chat message a finished job leaves in its case. Names and counts only, no values. */
function resultText(job) {
  const flow = `„${job.flowName}“`;
  const accepted = (job.files || []).filter((file) => file.accepted);
  const refused = (job.files || []).filter((file) => !file.accepted);
  const lines = [headline(job, flow, accepted.length)];
  for (const file of accepted) lines.push(`- ${file.name}`);
  if (refused.length) lines.push('Nicht übernommen:');
  for (const file of refused) {
    const reason = file.reason ? ` – ${file.reason}` : '';
    lines.push(`- ${file.name}${reason}`);
  }
  return lines.join('\n');
}

module.exports = {
  JOB_PREFIX,
  JOB_STATUSES,
  LEASE_MS,
  QUEUE_TTL_MS,
  DEDUP_MS,
  MAX_JOB_FILES,
  PRESENCE_MS,
  presenceId,
  valuesKey,
  duplicateOf,
  claimable,
  expired,
  publicJob,
  refusalText,
  resultText,
};
