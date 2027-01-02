'use strict';

// Turn transcripts for development and debugging: what a chat turn received and answered, with
// the diagnostics needed to see why (understanding, applied output frame, sources and their
// faults, timings, build). Stored per tenant for a limited time and readable only by support and
// tenant administration (services/turn-transcript.service.js).

const crypto = require('node:crypto');

const LIMITS = { message: 20000, answer: 60000, trace: 20000, evidence: 40 };

const clip = (value, max) => String(value ?? '').slice(0, max);
const list = (value) => (Array.isArray(value) ? value : []);

function settings(env = process.env) {
  const tenants = String(env.CET_TURN_TRANSCRIPT_TENANTS || '')
    .split(',')
    .map((row) => row.trim())
    .filter(Boolean);
  const days = Number(env.CET_TURN_TRANSCRIPT_RETENTION_DAYS);
  return {
    enabled: String(env.CET_TURN_TRANSCRIPTS || 'on').toLowerCase() !== 'off',
    tenants,
    retentionDays: Number.isFinite(days) && days > 0 ? Math.min(days, 90) : 14,
  };
}

function recordedFor(tenantId, env = process.env) {
  const config = settings(env);
  return config.enabled && (!config.tenants.length || config.tenants.includes(tenantId));
}

// The person is kept as a stable pseudonym, never as the account id.
const actorRef = (tenantId, actorId) =>
  crypto.createHash('sha256').update(`${tenantId}\u0000${actorId}`).digest('hex').slice(0, 16);

function situationView(situation = {}) {
  const output = situation.requestedOutput || {};
  return {
    concern: clip(situation.concern, 600),
    turnKind: situation.turnKind || '',
    followupKind: situation.followupKind || '',
    outputKind: situation.outputKind || '',
    analysisRequest: situation.analysisRequest
      ? {
          asked: Boolean(situation.analysisRequest.asked),
          questions: list(situation.analysisRequest.questions).map((row) => clip(row, 300)),
        }
      : null,
    requestedOutput: output.requested
      ? {
          kind: output.kind || '',
          sections: list(output.parts).flatMap((part) => list(part.sections)),
        }
      : null,
    sourceRestriction: situation.sourceRestriction?.scope || '',
    caseReference: situation.conversationPreferences?.caseReference || '',
    retrievalTerms: list(situation.retrievalTerms).slice(0, 20),
    hypotheses: list(situation.hypotheses)
      .map((row) => row?.id || row)
      .slice(0, 10),
    // The open questions of the turn with their stable keys: a question asked again in later turns
    // shows whether its key stayed unanswered (practice replay 26.12.: three turns opened with the
    // same question, the cause was not visible).
    missingInformation: list(situation.missingInformation)
      .slice(0, 10)
      .map((row) => ({
        key: clip(row?.key, 80),
        question: clip(row?.question, 300),
        answered: Boolean(row?.answered),
        blocking: Boolean(row?.blocking),
        decisive: Boolean(row?.decisive),
        reason: clip(row?.reason, 40),
      })),
  };
}

// A chat turn reports its sources as { name, status, hitCount, ms } (sourceMetadata); older
// shapes carry { source, hits }. Both are read so a transcript names every source.
function sourceView(row = {}) {
  return {
    source: row.source || row.name || '',
    status: row.status || '',
    ms: Number.isFinite(row.ms) ? row.ms : null,
    hits: Number.isFinite(row.hitCount) ? row.hitCount : list(row.hits).length,
  };
}

// One turn as a transcript document; `at` and `id` come from the caller so tests stay stable.
// Names of the checks that rejected the answer ("field:rule" → count); closed shape, no text.
function filterRulesView(rules) {
  if (!rules || typeof rules !== 'object') return null;
  const entries = Object.entries(rules)
    .filter(([key, count]) => /^[a-z]+:[a-z_]+$/u.test(key) && Number.isFinite(count))
    .slice(0, 20);
  return entries.length ? Object.fromEntries(entries) : null;
}

// The rejected paragraphs behind those counts: rule name and an excerpt of at most 120
// characters, tenant-local in this record only (R4: the cause without guessing).
function filterSamplesView(samples) {
  const entries = list(samples)
    .filter((entry) => /^[a-z]+:[a-z_]+$/u.test(entry?.rule) && typeof entry.excerpt === 'string')
    .slice(0, 12)
    .map((entry) => ({ rule: entry.rule, excerpt: entry.excerpt.slice(0, 120) }));
  return entries.length ? entries : null;
}

function transcriptOf({ p, envelope, response, build, at, id, retentionDays }) {
  const metadata = response?.metadata || {};
  const filters = filterRulesView(metadata.filterRules);
  const samples = filterSamplesView(response?.filterSamples);
  return {
    _id: id,
    type: 'turn_transcript',
    tenantId: p.tenantId,
    actorRef: actorRef(p.tenantId, p.actorId),
    roles: list(p.roles).slice(0, 10),
    at,
    expiresAt: new Date(Date.parse(at) + retentionDays * 86400000).toISOString(),
    build: build || '',
    channel: envelope?.channel || '',
    conversationId: envelope?.conversationId || '',
    caseId: response?.cetCaseId || response?.caseId || '',
    message: clip(envelope?.userRequest, LIMITS.message),
    answer: clip(response?.responseText, LIMITS.answer),
    state: response?.state || '',
    answerStatus: response?.answerStatus || '',
    latencyMs: Number.isFinite(response?.latencyMs) ? response.latencyMs : null,
    phaseTimes: response?.phaseTimes || {},
    situation: situationView(response?.situation),
    sources: list(response?.sources).map(sourceView),
    faults: list(metadata.sourceFaults),
    correlationId: metadata.correlationId || '',
    degraded: metadata.degraded
      ? {
          reason: metadata.degradedReason || '',
          phase: metadata.degradedPhase || '',
          ...(filters ? { filters } : {}),
          ...(samples ? { samples } : {}),
        }
      : null,
    // The answer's length budget (P4): words before, budget, none|shortened|cut, words after.
    budget: metadata.answerBudget
      ? {
          words: metadata.answerBudget.words,
          budget: metadata.answerBudget.budget,
          depth: metadata.answerBudget.depth || 'normal',
          action: metadata.answerBudget.action,
          finalWords: metadata.answerBudget.finalWords,
        }
      : null,
    // The screen form post-check (PR-A): deviation codes before and after, none|repaired|shortened.
    screenForm: metadata.screenForm
      ? {
          deviations: list(metadata.screenForm.deviations).slice(0, 10),
          action: metadata.screenForm.action,
          remaining: list(metadata.screenForm.remaining).slice(0, 10),
        }
      : null,
    partial: metadata.partial
      ? {
          part: metadata.partial.part || '',
          cause: metadata.partial.cause || '',
          ...(Number.isFinite(metadata.partial.dropped)
            ? { dropped: metadata.partial.dropped }
            : {}),
        }
      : null,
    evidence: list(response?.evidence)
      .slice(0, LIMITS.evidence)
      .map((row) => ({
        source: row?.source || '',
        title: clip(row?.title, 200),
        retrievalSource: row?.retrievalSource || '',
        kind: row?.kind || '',
      })),
    // RFP FR-INT-004: what this turn added to the case, each with its layer (extraction,
    // interpretation, human addition or correction).
    provenance: provenanceView(response?.provenance),
    retrievalTrace: clip(JSON.stringify(response?.retrievalTrace || []), LIMITS.trace),
  };
}

function provenanceView(value) {
  if (!value || typeof value !== 'object') return null;
  const rows = (key, fields) =>
    list(value[key])
      .slice(0, LIMITS.evidence)
      .map((row) => Object.fromEntries(fields.map((field) => [field, row?.[field] ?? ''])));
  return {
    evidence: rows('evidence', ['id', 'kind', 'layer', 'source', 'fingerprint', 'turn']),
    claims: rows('claims', ['id', 'statement', 'basis', 'layer', 'evidenceIds', 'replacedBy']),
    corrections: rows('corrections', ['subject', 'value', 'replaces', 'correctedBy', 'layer']),
  };
}

// The list view leaves out the full texts.
function summaryOf(doc) {
  return {
    id: doc._id,
    at: doc.at,
    build: doc.build,
    caseId: doc.caseId,
    conversationId: doc.conversationId,
    state: doc.state,
    latencyMs: doc.latencyMs,
    message: clip(doc.message, 200),
    answerLength: String(doc.answer || '').length,
    frame: doc.situation?.requestedOutput?.kind || '',
    faults: list(doc.faults).map((row) => `${row.name}:${row.status}`),
    degraded: doc.degraded,
    partial: doc.partial || null,
  };
}

// The structured outcome of a turn for the self-diagnosis (src/self-diagnosis.js): no message,
// answer, case, conversation, person or evidence.
function outcomeOf(doc) {
  return {
    at: doc.at,
    state: doc.state || '',
    answerStatus: doc.answerStatus || '',
    latencyMs: Number.isFinite(doc.latencyMs) ? doc.latencyMs : null,
    phaseTimes: doc.phaseTimes && typeof doc.phaseTimes === 'object' ? doc.phaseTimes : {},
    sources: list(doc.sources).map((row) => ({
      source: row?.source || '',
      status: row?.status || '',
      ms: Number.isFinite(row?.ms) ? row.ms : null,
    })),
    faults: list(doc.faults).map((row) => ({ name: row?.name || '', status: row?.status || '' })),
    degraded: doc.degraded || null,
    partial: doc.partial || null,
  };
}

module.exports = { settings, recordedFor, transcriptOf, summaryOf, outcomeOf, actorRef, LIMITS };
