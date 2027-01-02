'use strict';

// Case state of a workbench conversation (BK-01..04): updated each turn from the message, the
// documents of the turn and the retrieved evidence; the answer follows the state and is checked
// against it before output. Shares src/case-state with the personal agent.

const {
  caseStateView,
  mergeReflection,
  reflectCaseState,
  reflectionEnabled,
  reviewAnswer,
  takeAddendum,
  ADDENDUM_LABEL,
  updateCaseState,
  authorityGate,
  appendCaseSections,
  withPositionNote,
} = require('./case-state');

// Background reflection after a turn (premium model, phase case_reflection): one per
// conversation at a time, a turn that ends meanwhile is reflected afterwards; the result is
// merged into the state current at write time and an addendum is shown with the next answer.
// Off in tests unless CASE_REFLECTION enables it.
const REFLECTION_TIMEOUT_MS = Number(process.env.CASE_REFLECTION_TIMEOUT_MS) || 300000;
const reflections = require('./case-reflection-queue').createReflectionQueue();

function scheduleReflection(service, p, envelope, { caseState, recentTurns = [], logger } = {}) {
  if (!reflectionEnabled() || !caseState?.turn) return null;
  const key = [p.tenantId, p.actorId, envelope.channel, envelope.conversationId].join(':');
  const conversation = require('./workbench-conversation');
  return reflections.schedule(key, () => {
    const started = Date.now();
    return reflectCaseState(
      caseState,
      { recentTurns },
      {
        tenantId: p.tenantId,
        timeoutMs: REFLECTION_TIMEOUT_MS,
      }
    )
      .then((reflection) =>
        conversation
          .saveCaseState(service.conversationsDb, p, envelope, (current) =>
            mergeReflection(current || caseState, reflection)
          )
          .then(async (merged) => {
            logger?.info?.('Workbench case reflection', {
              ms: Date.now() - started,
              turn: reflection.turn,
              addendum: Boolean(reflection.addendum),
              stored: Boolean(merged),
            });
            await require('./chat-delivery').deliverAddendum(
              service,
              p,
              envelope,
              merged,
              reflection,
              logger
            );
            return merged;
          })
      )
      .catch((error) => {
        logger?.warn?.(`Workbench case reflection failed: ${error.message}`);
        return null;
      });
  });
}

// Mitdenken 2.1: the parts a partial delivery left out are worked out after the turn, one
// completion per conversation at a time (src/workbench-pending-completion.js).
function scheduleCompletion(service, p, envelope, { caseState, complete, logger } = {}) {
  const completion = require('./workbench-pending-completion');
  if (!completion.completionEnabled() || typeof complete !== 'function') return null;
  if (!completion.completable(caseState)) return null;
  const key = [p.tenantId, p.actorId, envelope.channel, envelope.conversationId, 'completion'];
  return reflections.schedule(key.join(':'), () =>
    completion
      .runCompletion(service, p, envelope, { caseState, complete, logger })
      .catch((error) => {
        logger?.warn?.(`Workbench pending parts completion failed: ${error.message}`);
        return null;
      })
  );
}

// An addendum from the background reflection and the background completion of missing parts
// precede the next answer, once.
function withAddendum(reply, caseState) {
  const { addendum, state: afterAddendum } = takeAddendum(caseState);
  const { completion, state } = require('./workbench-pending-completion').takeCompletion(
    afterAddendum
  );
  if ((!addendum && !completion) || !reply?.responseText)
    return { reply, caseState: caseState && state };
  const { COMPLETION_LABEL } = require('./chat-delivery');
  const leading = [
    ...(addendum ? [`${ADDENDUM_LABEL} ${addendum}`] : []),
    ...(completion ? [`${COMPLETION_LABEL} ${completion}`] : []),
  ];
  return {
    reply: { ...reply, responseText: [...leading, reply.responseText].join('\n\n') },
    caseState: state,
  };
}

const MAX_SOURCES = 8;

// Statements the person made earlier (tenant memory) stay reports; documents and other retrieved
// sources are what was observed in a source.
function turnEvidence(envelope = {}, retrieval = {}) {
  const documents = (envelope.documents || [])
    .filter((document) => typeof document?.text === 'string' && document.text.trim())
    .map((document) => ({
      source: `Dokument ${String(document.name || 'Dokument').slice(0, 120)}`,
      kind: 'source_observed',
      content: document.text,
    }));
  const sources = (retrieval?.evidence || [])
    .filter((hit) => hit && String(hit.value || '').trim())
    .slice(0, MAX_SOURCES)
    .map((hit) => {
      const title = String(hit.title || hit.name || hit.source || 'Quelle');
      // General domain knowledge is no observation of this case: its label says so, and the case
      // update and the review treat it as reference (EVIDENCE_CLASSES).
      const general =
        require('./workbench-answer-evidence').evidenceClass(hit) ===
        require('./workbench-answer-evidence').EVIDENCE_CLASSES.general;
      return {
        source: (general ? `Allgemeines Fachwissen: ${title}` : title).slice(0, 160),
        kind: hit.source === 'tenant-memory' ? 'user_reported' : 'source_observed',
        content: String(hit.value),
      };
    });
  return [...documents, ...sources];
}

// What the update did to the diagnosis status (checks) of the case: how many there are, how many
// entered or changed in this turn, and how many ok/failed attempts stayed open for lack of
// evidence. Counts only, for the log; null when the case has no checks and none was refused.
function checkProgress(previous, next) {
  const checks = Array.isArray(next?.checks) ? next.checks : [];
  const known = new Set((previous?.checks || []).map((item) => item.id));
  const turn = next?.turn;
  const refused = (next?.violations || []).filter(
    (row) => row.rule === 'check_without_evidence' && row.turn === turn
  ).length;
  if (!checks.length && !refused) return null;
  return {
    checks: checks.length,
    added: checks.filter((item) => !known.has(item.id)).length,
    changed: checks.filter(
      (item) =>
        known.has(item.id) &&
        (item.history || []).some((row) => row.turn === turn && row.from !== null)
    ).length,
    refused,
  };
}

async function updateTurnCaseState({
  previous,
  envelope,
  retrieval,
  tenantId,
  logger,
  lastAnswer = '',
  processFamilies = [],
  actorId = null,
  learnedRules = [],
}) {
  // Unreadable or partly read files of the turn stay open in the case (RFP FR-INT-005).
  const withInputs = (state) =>
    require('./input-clarification').recordInputs(state, {
      issues: envelope?.inputIssues,
      documents: envelope?.documents,
    });
  try {
    const next = withInputs(
      await updateCaseState(
        previous || null,
        {
          message: envelope?.userRequest || '',
          newEvidence: turnEvidence(envelope, retrieval),
          lastAnswer,
          processFamilies,
          learnedRules,
          // A turn that shows a screen keeps the diagnosis status (checks) of the case.
          screenShown: require('./workbench-screen-answer').screenShown({
            documents: envelope?.documents,
          }),
        },
        { tenantId, actorId }
      )
    );
    const progress = checkProgress(previous, next);
    if (progress) logger?.info?.('Workbench case checks', progress);
    return next;
  } catch (error) {
    logger?.warn?.(`Workbench case state update failed: ${error.message}`);
    return previous || null;
  }
}

// Revises only the passages the check flags. Drafts are checked too: a letter to a third party
// that asserts liability or damage without evidence is the riskiest text an answer can carry
// (conversation pack MICRO-006, CROSS-004); a fallback is never revised.
// Evidence of the turn the answer read whole (keepWhole, e.g. a company method from the knowledge
// pack): the review and the authority gate see it, since the case update ran without it.
// One item per source, its sections in order under their titles: the review and the gate take a
// few items only, and a skill arrives as one hit per section, so its later sections (procedure,
// rules, deadlines) never reached them and its steps were struck as unsupported (pilot UAT skill
// turns, 2026-12-14).
// A case found by the turn (its number, record of notes and tasks, also those taken over from a
// merged case) reaches the answer whole, so it reaches the review too, first: without it a note
// taken over from another case was struck as unbacked (UAT COR-004 after #276, F-361 0 of 3).
const reviewedWhole = (hit) => hit?.metadata?.keepWhole === true || hit?.source === 'cases';
function wholeTurnEvidence(evidence = []) {
  const bySource = new Map();
  const hits = Array.isArray(evidence) ? evidence : [];
  const ordered = [
    ...hits.filter((hit) => hit?.source === 'cases'),
    ...hits.filter((hit) => hit?.source !== 'cases'),
  ];
  for (const hit of ordered) {
    if (!reviewedWhole(hit) || !String(hit.value || '').trim()) continue;
    const source = hit.source === 'cases' ? hit.metadata?.name || 'cases' : hit.title || hit.source;
    const section = hit.metadata?.sectionTitle;
    const part = section ? `## ${section}\n${String(hit.value)}` : String(hit.value);
    bySource.set(source, [...(bySource.get(source) || []), part]);
  }
  return [...bySource].map(([source, parts]) => ({ source, content: parts.join('\n\n') }));
}

// The files of the case as the answer read them (inventory, tables with their rows, digests or
// sections), one entry per file, for the step that writes a missing work order or section.
function caseDocumentTexts(evidence = []) {
  const byFile = new Map();
  for (const hit of Array.isArray(evidence) ? evidence : []) {
    if (hit?.retrievalSource !== 'documents' || hit.metadata?.ownConversation !== true) continue;
    byFile.set(hit.source, [...(byFile.get(hit.source) || []), String(hit.value || '')]);
  }
  return [...byFile].map(([source, parts]) => ({ source, content: parts.join('\n') }));
}

// The revisions after the answer see the case documents: one that names a restricted term of the
// turn's outward text more often than the answer it revises would undo the disclosure review of
// that text, so the answer stands unrevised (gate G3: a letter got a third party's name back).
function keptDisclosure(answer, revised, situation, evidence, logger) {
  if (!situation || revised === answer) return revised;
  const disclosure = require('./workbench-disclosure-review');
  const terms = disclosure.disclosureTerms(situation, { evidence });
  const before = disclosure.mentionCount(answer, terms);
  const after = disclosure.mentionCount(revised, terms);
  if (after <= before) return revised;
  logger?.info?.('Workbench answer revision kept out', { before, after });
  return answer;
}

// The sentences the finding of the case files wrote (the lead of the answer, the paragraphs of the
// letter) stand as written: a revision that drops one of them undid the finding (gate G1 T7: the
// review rewrote the lead as "noch genauer zu bewerten"), so the answer stands unrevised.
function keptFinding(answer, revised, finding, logger) {
  if (!finding || revised === answer) return revised;
  const own = [finding.answerLead, ...(Array.isArray(finding.letter) ? finding.letter : [])]
    .map((text) => String(text || '').trim())
    .filter((text) => text && answer.includes(text));
  const dropped = own.filter((text) => !revised.includes(text)).length;
  if (!dropped) return revised;
  logger?.info?.('Workbench answer revision kept out', { finding: dropped });
  return answer;
}

async function reviewTurnReply(
  reply,
  caseState,
  {
    tenantId,
    logger,
    unsourced = [],
    evidence = [],
    outbound = false,
    message = '',
    conversation = [],
    envelopeShown = false,
    questions = [],
    assignments = [],
    ordered = false,
    knowledge = false,
    deferred = null,
    situation = null,
  } = {}
) {
  // A fallback is no answer to correct: a revision would turn it into an invented one (TWL).
  if (!caseState || !reply?.responseText || reply.answerStatus === 'fallback') return reply;
  const turnEvidence = wholeTurnEvidence(evidence);
  const caseDocuments = caseDocumentTexts(evidence);
  // File names the answer may cite: the turn's sources and attachments and the person's messages.
  const files = require('./source-file-names');
  const knownFiles = [
    ...files.evidenceFileTexts(evidence),
    ...(Array.isArray(conversation) ? conversation : [])
      .filter((turn) => turn?.role === 'user')
      .map((turn) => turn.content),
    message,
  ];
  try {
    const history = Array.isArray(conversation) ? conversation : [];
    const previousAnswer = history.findLast((turn) => turn?.role === 'assistant')?.content;
    const review = await reviewAnswer(reply.responseText, caseState, {
      unknownFiles: files.unknownFileNames(reply.responseText, knownFiles),
      tenantId,
      unsourced,
      turnEvidence,
      caseDocuments,
      questions,
      assignments,
      logger,
      orderedOutput: ordered,
      // The finding the answer stated from the case files (letter substance, gate G1 T7).
      caseFinding: reply[require('./workbench-case-finding').CASE_FINDING] || null,
      // The previous answer, so a correction turn does not blame the person's material for it.
      previousAnswer: typeof previousAnswer === 'string' ? previousAnswer : '',
      personMessages: [
        ...history
          .filter((turn) => turn?.role === 'user' && turn.content !== message)
          .map((turn) => turn.content),
        message,
      ],
    });
    if (review.issues.length)
      logger?.info?.(
        `Workbench case state answer review: ${review.issues.map((issue) => issue.kind).join(', ')}${review.revised ? ' (revised)' : ''}`
      );
    // Authority gate (DEV-UAT-003) on the reviewed text: unbacked governance becomes an option.
    const gate = await authorityGate(review.reply, caseState, {
      tenantId,
      turnEvidence,
      caseDocuments,
      outbound,
      message,
    }).catch((error) => {
      logger?.warn?.(`Workbench authority gate failed: ${error.message}`);
      return { reply: review.reply, unbacked: [], revised: false };
    });
    if (gate.unbacked.length)
      logger?.info?.('Workbench authority gate', {
        unbacked: gate.unbacked.map((row) => row.subject),
        revised: gate.revised,
      });
    const revised = keptFinding(
      reply.responseText,
      keptDisclosure(reply.responseText, gate.reply, situation, evidence, logger),
      reply[require('./workbench-case-finding').CASE_FINDING],
      logger
    );
    // The station's artefact and the value of clarification follow as their own sections; a
    // document draft stays as it is.
    // A file the turn does not know never stands as a source, whatever the review left.
    const checked = files.markUnknownFileNames(
      revised,
      files.unknownFileNames(revised, knownFiles)
    );
    require('./processing-record').recordStep({
      step: 'Herkunft zitierter Dateinamen',
      method: 'regelbasiert',
      component: 'src/source-file-names.js',
    });
    const noted = withPositionNote(checked, caseState, { outbound });
    const text = reply.draft
      ? noted
      : await appendCaseSections(noted, caseState, {
          tenantId,
          turnEvidence,
          logger,
          envelope: envelopeShown,
          ordered,
          knowledge,
          deferred,
        });
    return text === reply.responseText ? reply : { ...reply, responseText: text };
  } catch (error) {
    logger?.warn?.(`Workbench case state answer review failed: ${error.message}`);
    return reply;
  }
}

const ENVELOPE_LABELS = {
  object: 'Gegenstand',
  task: 'Aufgabe',
  organisationRole: 'Rolle des Unternehmens',
  processFamily: 'Prozessfamilie',
  caseType: 'Falltyp',
  urgency: 'Dringlichkeit',
  deadline: 'Frist',
};

// A person sets or corrects an envelope field of the case (RFP FR-INT-003). The entry is marked
// human with roles and time; the previous value stays with it. CET_ENVELOPE_CORRECTION_ROLES
// restricts who may do this; without it every authenticated role may, and is recorded.
async function envelopeCommand(service, p, envelope, turnAction) {
  const request = turnAction?.envelopeCorrection;
  if (!request) return null;
  const allowed = String(process.env.CET_ENVELOPE_CORRECTION_ROLES || '')
    .split(',')
    .map((role) => role.trim())
    .filter(Boolean);
  const label = ENVELOPE_LABELS[request.field];
  if (allowed.length && !(p.roles || []).some((role) => allowed.includes(role)))
    return {
      mode: 'correction',
      responseText: `${label} darf nur eine dafür befugte Rolle ändern; nichts wurde geändert.`,
    };
  // The continuation flag is no field of the envelope.
  const correction = { field: request.field, value: request.value };
  const saved = await require('./workbench-conversation').saveCaseState(
    service.conversationsDb,
    p,
    envelope,
    (current) =>
      current
        ? require('./case-state').correctEnvelope(current, {
            ...correction,
            actorId: p.actorId,
            roles: p.roles,
          })
        : null
  );
  // The correction is recorded and the turn always goes on: the answer shows the corrected
  // envelope and still answers what else the message asks (UAT INT-003 on b0866cdb: a supplied
  // market role stayed a plain statement; UAT ROU-003 on 97bd0b7c: a customer's answer was taken as
  // a deadline correction and the routing question in the same message went unanswered).
  return { continueContent: true, saved: Boolean(saved) };
}

module.exports = {
  wholeTurnEvidence,
  caseDocumentTexts,
  envelopeCommand,
  reflections,
  caseStateView,
  reflectionEnabled,
  reviewTurnReply,
  scheduleReflection,
  scheduleCompletion,
  turnEvidence,
  updateTurnCaseState,
  checkProgress,
  withAddendum,
};
