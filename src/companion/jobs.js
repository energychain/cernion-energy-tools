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
// A hand-over job: files the person downloaded in the companion outside a flow go into a case
// the person chose. The companion holds it from the start; it is never offered to a companion.
const HAND_OVER = 'hand_over';
const HAND_OVER_NAME = 'Übergabe aus dem Companion';
// Large files reach CET in parts: a proxy in front of CET may refuse bodies of 1 MB and more.
const PART_PREFIX = 'cup:';
const MAX_PART_BASE64 = 700 * 1024;
const MAX_PARTS = 40;

const MAX_VIEWS = 8;

/** The distinct end states of a flow's blocks, in order (at most 8 names). */
function flowViews(blocks = []) {
  const names = [];
  for (const block of blocks) {
    const name = String(block?.end?.name || '').trim();
    if (name && !names.includes(name)) names.push(name);
  }
  return names.slice(0, MAX_VIEWS);
}

/** An input name for comparison: case and whitespace ignored. */
function inputKey(name) {
  return String(name ?? '')
    .replace(/\s+/gu, '')
    .toLowerCase();
}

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

function expired(job, now = Date.now()) {
  return job.status === 'queued' && now - Date.parse(job.createdAt) >= QUEUE_TTL_MS;
}

/** Whether a job no longer runs or waits (done, failed, expired, or past its queue time). */
function closed(job, now = Date.now()) {
  return !OPEN.has(job.status) || expired(job, now);
}

/**
 * Whether a companion may claim this job now (queued, or claimed by a companion gone silent).
 * A job of a group waits until every job of the group with a lower index is closed (others are
 * the jobs it is looked at with), so the flows of a group run one after the other.
 */
function claimable(job, now = Date.now(), others = []) {
  if (job.kind === HAND_OVER) return false;
  if (job.group) {
    const before = others.filter(
      (other) =>
        other._id !== job._id &&
        other.group?.id === job.group.id &&
        other.group.index < job.group.index
    );
    if (!before.every((other) => closed(other, now))) return false;
  }
  if (job.status === 'queued') return now - Date.parse(job.createdAt) < QUEUE_TTL_MS;
  return job.status === 'claimed' && Date.parse(job.leaseUntil || 0) < now;
}

/** Oldest first; the jobs of a group, created in one go, by their index. */
function claimOrder(a, b) {
  return a.createdAt.localeCompare(b.createdAt) || (a.group?.index ?? 0) - (b.group?.index ?? 0);
}

/** What the companion sees of a job: no tenant internals, values only while it is open. */
function publicJob(doc) {
  return {
    id: doc._id.slice(JOB_PREFIX.length),
    ...(doc.kind === HAND_OVER ? { kind: HAND_OVER } : {}),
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
    ...(doc.group ? { group: publicGroup(doc.group) } : {}),
    createdAt: doc.createdAt,
    ...(doc.finishedAt ? { finishedAt: doc.finishedAt } : {}),
  };
}

function publicGroup(group) {
  return {
    id: group.id,
    index: group.index,
    size: group.size,
    ...(group.label ? { label: group.label } : {}),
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
function handOverHeadline(job, accepted) {
  if (accepted)
    return `Aus dem Companion übergeben: ${filesText(accepted)} jetzt als Unterlage in diesem Fall:`;
  const note = job.note ? ` (${job.note})` : '';
  return `Aus dem Companion ist keine Datei in diesem Fall angekommen${note}.`;
}

function headline(job, flow, accepted) {
  if (job.kind === HAND_OVER) return handOverHeadline(job, accepted);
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

/** The id of one part of a file being uploaded to a job. */
function partId(jobId, uploadId, index) {
  return `${PART_PREFIX}${jobId}:${uploadId}:${String(index).padStart(3, '0')}`;
}

/**
 * The file from its parts (base64 each, in order). Throws 'upload_incomplete' when a part is
 * missing. Each part is decoded on its own, so parts need not end on a base64 boundary.
 */
function assembleParts(parts, count) {
  const byIndex = new Map(parts.map((part) => [part.index, part.contentBase64]));
  const buffers = [];
  for (let index = 0; index < count; index += 1) {
    if (!byIndex.has(index)) throw new Error('upload_incomplete');
    buffers.push(Buffer.from(byIndex.get(index), 'base64'));
  }
  return Buffer.concat(buffers).toString('base64');
}

const CLOSED_IDENTIFIERS = new Set(['foreign', 'superseded', 'rejected']);
const MAX_CASE_VALUES = 20;

/**
 * The identifiers of a case to fill input fields with: from the case state (kind, what they
 * belong to, value; closed ones left out) and the case situation, each value once.
 */
function caseValues(situation, caseState) {
  const out = [];
  const seen = new Set();
  const add = (kind, entity, value) => {
    const text = String(value ?? '').trim();
    if (!text || text.length > 120 || seen.has(text)) return;
    seen.add(text);
    out.push({
      kind: String(kind || '').slice(0, 80),
      entity: String(entity || '').slice(0, 200),
      value: text,
    });
  };
  for (const entry of caseState?.identifiers || []) {
    if (!CLOSED_IDENTIFIERS.has(entry?.status))
      add(entry?.kind, entry?.entity, entry?.observedValue ?? entry?.value);
  }
  for (const entry of situation?.identifiers || []) add(entry?.kind, '', entry?.value);
  return out.slice(0, MAX_CASE_VALUES);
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

/**
 * The one chat message a group of jobs leaves in its case once none of them is open any more: a
 * first line (the group's label, how many flows ran), then the result of each job in index order.
 */
function groupResultText(group) {
  const sorted = [...group].sort((a, b) => (a.group?.index ?? 0) - (b.group?.index ?? 0));
  const label = sorted.find((job) => job.group?.label)?.group.label;
  const failed = sorted.filter((job) => job.status !== 'done').length;
  const count = sorted.length;
  let summary;
  if (failed) {
    const notRun = failed === 1 ? 'ist 1' : 'sind ' + failed;
    summary = `Von ${count} Companion-Abläufen ${notRun} nicht durchgelaufen.`;
  } else {
    const ran = count === 1 ? 'den Ablauf' : 'alle ' + count + ' Abläufe';
    summary = `Der Companion hat ${ran} ausgeführt.`;
  }
  return [label ? `${label} – ${summary}` : summary, ...sorted.map(resultText)].join('\n\n');
}

module.exports = {
  JOB_PREFIX,
  JOB_STATUSES,
  LEASE_MS,
  QUEUE_TTL_MS,
  DEDUP_MS,
  MAX_JOB_FILES,
  PRESENCE_MS,
  HAND_OVER,
  HAND_OVER_NAME,
  PART_PREFIX,
  MAX_PART_BASE64,
  MAX_PARTS,
  presenceId,
  flowViews,
  inputKey,
  partId,
  assembleParts,
  caseValues,
  valuesKey,
  duplicateOf,
  claimable,
  claimOrder,
  closed,
  expired,
  publicJob,
  refusalText,
  resultText,
  groupResultText,
};
