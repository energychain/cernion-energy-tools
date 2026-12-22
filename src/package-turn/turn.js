'use strict';

/**
 * Generic package turn: one conversation turn of a task package.
 *
 *   1. Load the case of this conversation and the user's expertise.
 *   2. Search the tenant knowledge for the message (tenant knowledge bases, with citations).
 *   3. Understanding (one structured model call): facts, contradictions, expertise grade.
 *   4. Deterministic: the package runtime evaluates checklist, rules, handover; expertise level.
 *   5. Answer (one model call) in the style of the level, plus the deterministic status block.
 *   6. Save case and expertise.
 *
 * Everything subject-specific comes from the package (case type facts, conversation texts, rules);
 * the tenant setup adds its items, dated rules, role names and parameters. All dependencies are
 * injected so the turn runs the same in the service and in tests.
 */

const { tenantItems } = require('../case-engines/checklist');
const { initialExpertise, updateExpertise, answerStyle } = require('../case-engines/expertise');
const { understandTurn } = require('./understanding');
const { buildAnswerPrompt, renderStatus, fallbackText } = require('./answer');

const MAX_KNOWLEDGE = 4;
const MAX_KNOWLEDGE_CHARS = 1500;
const MAX_STORED_TURNS = 12;

function isoDay(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  return (value instanceof Date ? value : new Date()).toISOString().slice(0, 10);
}

function newCase() {
  return { facts: {}, turns: [], contradictions: [], handovers: [], createdAt: null };
}

/**
 * Contradictions between tenant documents stay with the case until handed over; contradictions in
 * the user's own data are asked in the turn they appear.
 */
function mergeContradictions(stored = [], current = []) {
  const all = [...stored.filter((c) => c.source === 'tenant'), ...current];
  const seen = new Set();
  return all.filter((c) => {
    const key = `${c.source}:${c.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function findKnowledge(searchKnowledge, query, logger) {
  if (typeof searchKnowledge !== 'function') return [];
  try {
    const results = (await searchKnowledge(query)) || [];
    return results.slice(0, MAX_KNOWLEDGE).map((r) => ({
      title: String(r.title || r.documentTitle || '').slice(0, 160) || '—',
      text: String(r.content || r.text || '').slice(0, MAX_KNOWLEDGE_CHARS),
      citation: r.citation || r.citationId || null,
    }));
  } catch (error) {
    logger?.warn?.(`[package-turn] knowledge search failed: ${error?.message || error}`);
    return [];
  }
}

// The search sees the case type and the types named so far, so a short follow-up still finds
// the right passages.
function knowledgeQuery(conversation, casetype, facts, message) {
  const labels = new Map(casetype.types.map((t) => [t.id, t.label]));
  const topic = (facts[casetype.typesFact] || []).map((id) => labels.get(id) || id).join(', ');
  const hint = conversation.knowledgeHint || casetype.label;
  const suffix = topic ? ': ' + topic : '';
  return `${message}\n(${hint}${suffix})`;
}

function setupExtensions(setup = {}) {
  return {
    extraChecklist: setup.extraChecklist,
    rules: setup.rules,
    roles: setup.roles,
    params: setup.params,
  };
}

function caseMetadata({ expertise, style, checklist, findings, handovers, contradictions }) {
  return {
    level: expertise.level,
    style,
    checklist: {
      done: checklist.done.length,
      total: checklist.items.length,
      mandatoryOpen: checklist.mandatoryOpen,
      complete: checklist.complete,
    },
    findings: findings.map(({ ruleId, severity, dueDate, review }) => ({
      ruleId,
      severity,
      ...(dueDate ? { dueDate } : {}),
      review,
    })),
    handovers: handovers.map(({ id, department }) => ({ id, department })),
    contradictions: contradictions.length,
  };
}

/**
 * @param {object} input  { message, recentMessages }
 * @param {object} deps   { runtime, llm, store, setup, searchKnowledge, today, logger, llmOptions }
 *   runtime: package runtime (src/case-packages/runtime.js) of a package with a conversation
 *   store: { loadCase(), saveCase(state), loadExpertise(), saveExpertise(state) }
 */
async function runPackageTurn(input, deps) {
  const { runtime, llm, store, setup = {}, logger, llmOptions = {} } = deps;
  const conversation = runtime.pkg.conversation;
  const casetype = runtime.casetype(conversation.casetype);
  const extensions = setupExtensions(setup);
  const today = isoDay(deps.today);
  const message = String(input.message || '').trim();
  const recentMessages = (input.recentMessages || [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
    .map((m) => ({ role: m.role, content: String(m.content || '').slice(0, 2000) }));

  const state = { ...newCase(), ...(await store.loadCase()) };
  const expertiseBefore = { ...initialExpertise(), ...(await store.loadExpertise()) };
  const items = tenantItems(extensions);

  const times = {};
  const timed = async (name, task) => {
    const start = Date.now();
    try {
      return await task();
    } finally {
      times[name] = Date.now() - start;
    }
  };

  const knowledge = await timed('knowledge', () =>
    findKnowledge(
      deps.searchKnowledge,
      knowledgeQuery(conversation, casetype, state.facts, message),
      logger
    )
  );

  let understanding;
  try {
    understanding = await timed('understanding', () =>
      understandTurn(
        { conversation, casetype },
        {
          message,
          recentMessages,
          facts: state.facts,
          tenantItems: items,
          tenantRules: Array.isArray(setup.rules) ? setup.rules : [],
          knowledge,
          today,
        },
        { llm, llmOptions }
      )
    );
  } catch (error) {
    logger?.warn?.(`[package-turn] understanding failed: ${error?.message || error}`);
    understanding = { facts: state.facts, contradictions: [], question: message, grade: {} };
  }

  const contradictions = mergeContradictions(state.contradictions, understanding.contradictions);
  const contradictionFact = casetype.contradictions?.fact || 'contradictions';
  const facts = { ...understanding.facts, [contradictionFact]: contradictions };
  const evaluated = runtime.evaluateCase({ casetype: casetype.id, facts, today, extensions });
  const { checklist, findings, handovers, note } = evaluated;
  const expertise = updateExpertise(expertiseBefore, understanding.grade);
  const style = answerStyle(expertise);

  let text;
  try {
    text = await timed('answer', () =>
      llm.generateText(
        buildAnswerPrompt(conversation, {
          message,
          question: understanding.question || message,
          recentMessages,
          style,
          checklist,
          findings,
          handovers,
          contradictions,
          knowledge,
          tenantName: setup.tenantName,
          today,
        }),
        { phase: 'package_answer', ...llmOptions }
      )
    );
  } catch (error) {
    logger?.warn?.(`[package-turn] answer failed: ${error?.message || error}`);
    text = fallbackText(conversation, { checklist, style });
  }
  const sources = [...new Set(knowledge.map((k) => k.title))];
  const status = renderStatus(conversation, {
    checklist,
    findings,
    handovers,
    note,
    style,
    sources,
  });
  const content = [String(text || '').trim(), status].filter(Boolean).join('\n\n---\n\n');

  const now = new Date().toISOString();
  const { [contradictionFact]: _omit, ...storedFacts } = facts;
  await store.saveCase({
    facts: storedFacts,
    contradictions,
    handovers: handovers.map((h) => h.id),
    turns: [
      ...(state.turns || []),
      { at: now, level: expertise.level, style, open: checklist.mandatoryOpen },
    ].slice(-MAX_STORED_TURNS),
    createdAt: state.createdAt || now,
    updatedAt: now,
  });
  await store.saveExpertise(expertise);

  return {
    content,
    metadata: {
      package: runtime.manifest.id,
      ...caseMetadata({ expertise, style, checklist, findings, handovers, contradictions }),
      knowledgeCitations: knowledge.map((k) => k.citation).filter(Boolean),
      phaseTimes: times,
    },
  };
}

module.exports = { runPackageTurn, mergeContradictions, knowledgeQuery };
