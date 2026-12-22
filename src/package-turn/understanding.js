'use strict';

/**
 * Generic package turn: understanding of one message.
 *
 * One structured model call reads the new message against the case facts so far, the last turns
 * and the tenant knowledge found for it. The fact schema comes from the package's case type
 * (`facts:`), the instruction from its conversation (`conversation.yaml`). The call returns the
 * facts the message states, contradictions it sees and a graded assessment of the user's
 * expertise. Deadlines, checklist and handover are decided by the engines, not here.
 */

const { renderTemplate } = require('../case-engines/conditions');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PREFERENCES = Object.freeze({ more_explanation: 'mehr_erklaerung', short: 'kurz' });

function factProperty(spec, casetype) {
  const description = spec.description ? { description: spec.description } : {};
  switch (spec.type) {
    case 'number':
      return { type: 'number', nullable: true, ...description };
    case 'boolean':
      return { type: 'boolean', nullable: true, ...description };
    case 'date':
      return {
        type: 'string',
        nullable: true,
        description: spec.description || 'YYYY-MM-DD, otherwise null',
      };
    case 'enum':
      return { type: 'string', nullable: true, enum: spec.values, ...description };
    default:
      return {
        type: 'array',
        items: { type: 'string', enum: casetype.types.map((t) => t.id) },
        ...description,
      };
  }
}

/** JSON schema of the understanding call for a case type. */
function understandingSchema(casetype) {
  const properties = {};
  for (const [name, spec] of Object.entries(casetype.facts || {}))
    properties[name] = factProperty(spec, casetype);
  return {
    type: 'object',
    properties: {
      facts: { type: 'object', properties },
      extraDone: {
        type: 'array',
        items: { type: 'string' },
        description: 'Ids of tenantChecklist items the message reports as done.',
      },
      contradictions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            text: { type: 'string' },
            source: { type: 'string', enum: ['user', 'tenant'] },
          },
          required: ['text', 'source'],
        },
      },
      coreQuestion: {
        type: 'string',
        description: 'What the user wants to know or achieve with this message, one sentence.',
      },
      expertise: {
        type: 'object',
        properties: {
          substance: { type: 'number' },
          precision: { type: 'number' },
          completeness: { type: 'number' },
          judgement: { type: 'number' },
          preference: {
            type: 'string',
            enum: ['unchanged', 'more_explanation', 'short', 'standard'],
          },
        },
        required: ['substance', 'precision', 'completeness', 'judgement', 'preference'],
      },
    },
    required: ['facts', 'contradictions', 'coreQuestion', 'expertise'],
  };
}

function buildPrompt(conversation, input) {
  const {
    message,
    recentMessages = [],
    facts = {},
    tenantItems = [],
    tenantRules = [],
    knowledge = [],
    today,
  } = input;
  return JSON.stringify({
    instruction: conversation.understanding.instruction.join('\n'),
    today,
    knownFacts: facts,
    tenantChecklist: tenantItems.map((item) => ({
      id: item.id,
      label: item.label,
      ...(item.explain ? { text: item.explain } : {}),
      ...(item.source ? { source: item.source } : {}),
    })),
    tenantRules: tenantRules.map(({ title, text, validFrom, validUntil, source }) => ({
      title,
      text,
      validFrom,
      validUntil,
      source,
    })),
    tenantExcerpts: knowledge.map((k) => ({ title: k.title, text: k.text })),
    recentMessages: recentMessages.slice(-6),
    currentUserMessage: message,
  });
}

function cleanValue(spec, value, casetype) {
  if (value === null || value === undefined) return null;
  switch (spec.type) {
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
    case 'boolean':
      return typeof value === 'boolean' ? value : null;
    case 'date':
      return typeof value === 'string' && DATE_RE.test(value) ? value : null;
    case 'enum':
      return spec.values.includes(value) ? value : null;
    default: {
      if (!Array.isArray(value)) return null;
      const ids = new Set(casetype.types.map((t) => t.id));
      return [...new Set(value.filter((v) => ids.has(v)))];
    }
  }
}

/**
 * Merge the facts of a message into the case facts. A changed value of a fact marked `change`
 * is reported, so the answer can ask which one holds.
 * @returns {{ facts, changes: Array<{ name, from, to }> }}
 */
function mergeFacts(casetype, previous = {}, update = {}, extraDone = [], tenantItemIds = []) {
  const facts = { ...previous, extra: { ...previous.extra } };
  const changes = [];
  for (const [name, spec] of Object.entries(casetype.facts || {})) {
    const value = cleanValue(spec, update?.[name], casetype);
    if (value === null) continue;
    if (spec.type === 'types') {
      facts[name] = [...new Set([...(previous[name] || []), ...value])];
      continue;
    }
    const before = previous[name];
    if (before !== undefined && before !== null && before !== value && spec.change)
      changes.push({ name, from: before, to: value });
    facts[name] = value;
  }
  for (const id of Array.isArray(extraDone) ? extraDone : [])
    if (tenantItemIds.includes(id)) facts.extra[id] = true;
  return { facts, changes };
}

function changeContradictions(conversation, casetype, changes) {
  return changes.map(({ name, from, to }) => {
    const { label, unit } = casetype.facts[name].change;
    return {
      text: renderTemplate(conversation.understanding.changed, {
        label,
        from,
        to,
        unit: unit ? ` ${unit}` : '',
      }),
      source: 'user',
    };
  });
}

function cleanContradictions(list) {
  return (Array.isArray(list) ? list : [])
    .filter((c) => c && typeof c.text === 'string' && c.text.trim())
    .map((c) => ({
      text: c.text.trim().slice(0, 400),
      source: c.source === 'tenant' ? 'tenant' : 'user',
    }))
    .slice(0, 5);
}

/**
 * @param {object} context  { conversation, casetype }
 * @param {object} input    { message, recentMessages, facts, tenantItems, tenantRules, knowledge, today }
 * @param {object} deps     { llm, llmOptions }
 */
async function understandTurn({ conversation, casetype }, input, { llm, llmOptions = {} }) {
  const raw = await llm.generateStructured(
    understandingSchema(casetype),
    buildPrompt(conversation, input),
    { phase: 'package_understanding', ...llmOptions }
  );
  const tenantItemIds = (input.tenantItems || []).map((item) => item.id);
  const { facts, changes } = mergeFacts(
    casetype,
    input.facts,
    raw?.facts,
    raw?.extraDone,
    tenantItemIds
  );
  const expertise = raw?.expertise || {};
  const preference = expertise.preference;
  return {
    facts,
    contradictions: [
      ...changeContradictions(conversation, casetype, changes),
      ...cleanContradictions(raw?.contradictions),
    ],
    question: typeof raw?.coreQuestion === 'string' ? raw.coreQuestion.slice(0, 400) : '',
    grade: {
      substance: expertise.substance,
      precision: expertise.precision,
      completeness: expertise.completeness,
      judgement: expertise.judgement,
      preference: preference === 'standard' ? 'standard' : PREFERENCES[preference] || null,
    },
  };
}

module.exports = { understandingSchema, buildPrompt, mergeFacts, understandTurn };
