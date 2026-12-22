'use strict';

/**
 * Netzanschluss-Lotse: one conversation turn.
 *
 *   1. Load the case of this conversation and the employee's expertise.
 *   2. Search the Stadtwerk knowledge for the message (tenant knowledge bases, with citations).
 *   3. Understanding (one structured model call): facts, contradictions, expertise grade.
 *   4. Deterministic: checklist, deadline/sequence rules, handover triggers, expertise level.
 *   5. Answer (one model call) in the style of the level, plus the deterministic status block.
 *   6. Save case and expertise.
 *
 * All dependencies are injected so the turn runs the same in the service and in tests.
 */

const { evaluateChecklist, tenantItems } = require('./checklist');
const { evaluateRules } = require('./rules');
const { evaluateHandover, handoverNote, LABELS } = require('./handover');
const { initialExpertise, updateExpertise, answerStyle } = require('./expertise');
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

function mergeContradictions(stored = [], current = []) {
  // Contradictions between Stadtwerk documents stay with the case until handed over; contradictions
  // in the user's own data are asked in the turn they appear.
  const kept = stored.filter((w) => w.quelle === 'stadtwerk');
  const all = [...kept, ...current];
  const seen = new Set();
  return all.filter((w) => {
    const k = `${w.quelle}:${w.beschreibung}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

async function findKnowledge(searchKnowledge, query, logger) {
  if (typeof searchKnowledge !== 'function') return [];
  try {
    const results = (await searchKnowledge(query)) || [];
    return results.slice(0, MAX_KNOWLEDGE).map((r) => ({
      title: String(r.title || r.documentTitle || 'Unterlage des Stadtwerks').slice(0, 160),
      text: String(r.content || r.text || '').slice(0, MAX_KNOWLEDGE_CHARS),
      citation: r.citation || r.citationId || null,
    }));
  } catch (error) {
    logger?.warn?.(`[lotse] knowledge search failed: ${error?.message || error}`);
    return [];
  }
}

/**
 * @param {object} input  { message, recentMessages }
 * @param {object} deps   { llm, store, searchKnowledge, profile, today, logger, llmOptions }
 *   store: { loadCase(), saveCase(state), loadExpertise(), saveExpertise(state) }
 */
async function runLotseTurn(input, deps) {
  const { llm, store, profile = {}, logger, llmOptions = {} } = deps;
  const today = isoDay(deps.today);
  const message = String(input.message || '').trim();
  const recentMessages = (input.recentMessages || [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
    .map((m) => ({ role: m.role, content: String(m.content || '').slice(0, 2000) }));

  const state = { ...newCase(), ...((await store.loadCase()) || {}) };
  const expertiseBefore = { ...initialExpertise(), ...((await store.loadExpertise()) || {}) };
  const items = tenantItems(profile);

  const times = {};
  const timed = async (name, task) => {
    const start = Date.now();
    try {
      return await task();
    } finally {
      times[name] = Date.now() - start;
    }
  };

  // The search sees the topic of the case, so a short follow-up still finds the right passages.
  const topic = (state.facts.vorhaben || []).map((type) => LABELS[type] || type).join(', ');
  const query = `${message}\n(Netzanschlussbegehren${topic ? `: ${topic}` : ''})`;
  const knowledge = await timed('knowledge', () =>
    findKnowledge(deps.searchKnowledge, query, logger)
  );

  let understanding;
  try {
    understanding = await timed('understanding', () =>
      understandTurn(
        {
          message,
          recentMessages,
          facts: state.facts,
          tenantItems: items,
          tenantRules: Array.isArray(profile.rules) ? profile.rules : [],
          knowledge,
          today,
        },
        { llm, llmOptions }
      )
    );
  } catch (error) {
    logger?.warn?.(`[lotse] understanding failed: ${error?.message || error}`);
    understanding = { facts: state.facts, contradictions: [], question: message, grade: {} };
  }

  const contradictions = mergeContradictions(state.contradictions, understanding.contradictions);
  const facts = { ...understanding.facts, widersprueche: contradictions };
  const checklist = evaluateChecklist(facts, profile);
  const findings = evaluateRules(facts, { today, profile, mandatoryOpen: checklist.mandatoryOpen });
  const handovers = evaluateHandover(facts, findings, profile);
  const note = handoverNote({ facts, checklist, findings, handovers });
  const expertise = updateExpertise(expertiseBefore, understanding.grade);
  const style = answerStyle(expertise);

  let text;
  try {
    text = await timed('answer', () =>
      llm.generateText(
        buildAnswerPrompt({
          message,
          question: understanding.question || message,
          recentMessages,
          style,
          checklist,
          findings,
          handovers,
          contradictions,
          knowledge,
          stadtwerk: profile.stadtwerkName,
          today,
        }),
        { phase: 'lotse_answer', ...llmOptions }
      )
    );
  } catch (error) {
    logger?.warn?.(`[lotse] answer failed: ${error?.message || error}`);
    text = fallbackText({ checklist, style });
  }
  const sources = [...new Set(knowledge.map((k) => k.title))];
  const status = renderStatus({ checklist, findings, handovers, note, style, sources });
  const content = [String(text || '').trim(), status].filter(Boolean).join('\n\n---\n\n');

  const now = new Date().toISOString();
  const { widersprueche: _omit, ...storedFacts } = facts;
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
      knowledgeCitations: knowledge.map((k) => k.citation).filter(Boolean),
      phaseTimes: times,
    },
  };
}

module.exports = { runLotseTurn, mergeContradictions };
