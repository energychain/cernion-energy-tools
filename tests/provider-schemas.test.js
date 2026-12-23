'use strict';

// Schemas sent to the model provider as response schema. Two shapes made the provider reject the
// request with HTTP 400 in production while mocked unit tests passed: an empty enum value
// ("enum[0]: cannot be empty", turn action) and maxItems on the many-field annotation rows
// (schema too complex). The provider is the judge; these rules keep the known rejections out.
const schemas = {
  turnAction: require('../src/workbench-turn-action').SCHEMA,
  annotation: require('../src/workbench-free-answer').ANNOTATION_SCHEMA,
  knowledgeLoopPlan: require('../src/workbench-knowledge-loop').PLAN_SCHEMA,
  memoryScope: require('../src/tenant-memory').SCOPE_CHECK_SCHEMA,
};

function walk(node, visit, path = '$') {
  if (!node || typeof node !== 'object') return;
  visit(node, path);
  for (const [key, value] of Object.entries(node)) walk(value, visit, `${path}.${key}`);
}

test.each(Object.entries(schemas))('%s has no empty enum value', (_name, schema) => {
  const empty = [];
  walk(schema, (node, path) => {
    if (Array.isArray(node.enum) && node.enum.some((value) => value === '')) empty.push(path);
  });
  expect(empty).toEqual([]);
});

test('the annotation rows carry no maxItems (provider schema limit)', () => {
  const bounded = [];
  walk(schemas.annotation, (node, path) => {
    if (Object.hasOwn(node, 'maxItems')) bounded.push(path);
  });
  expect(bounded).toEqual([]);
});

test('every turn-action field is required, so the model fills the parameters', () => {
  const { SCHEMA } = require('../src/workbench-turn-action');
  expect([...SCHEMA.required].sort()).toEqual(Object.keys(SCHEMA.properties).sort());
});

test('"none" in a turn action means the field does not apply', () => {
  const { normalize } = require('../src/workbench-turn-action');
  expect(
    normalize({
      action: 'function',
      target: 'coverage',
      positive: true,
      agentKind: 'none',
      phrase: 'Alpha Review',
      neighborPhrase: '',
      identifier: '',
      description: '',
      preference: 'none',
    }).correction
  ).toEqual({
    type: 'function',
    target: 'coverage',
    correction: { score: 1 },
    phrase: 'Alpha Review',
  });
  expect(
    normalize({ action: 'function', target: 'none', positive: true, agentKind: 'none' }).correction
  ).toBeNull();
});

// The provider compiles a response schema into a decoding grammar and rejects it with HTTP 400
// ("too many states for serving") above a size limit. After a small addition (backlogQuestion)
// every first turn on 2026-12-23 failed that way. grammarSize estimates the grammar from what
// remains in the provider copy: property names, one unit per property, string, number, object
// and array (arrays cost more the deeper they are nested) and per enum value. Calibrated with
// live probes on the situation and the case-update schema (116 padded variants): the largest
// accepted estimate was 4094, the smallest rejected 4102. Descriptions, length and item limits
// are stripped before the call and do not count.
const GRAMMAR_BUDGET = 4090;
function grammarSize(schema, depth = 1) {
  if (!schema || typeof schema !== 'object') return 0;
  let size = { object: 5, string: schema.enum ? 0 : 4, number: 6, integer: 6 }[schema.type] || 0;
  for (const [key, child] of Object.entries(schema.properties || {}))
    size += key.length + 5 + grammarSize(child, depth);
  if (schema.items) size += 4 + 3 * depth + grammarSize(schema.items, depth + 1);
  return size + 2 * (schema.enum?.length || 0);
}

const understanding = require('../src/workbench-understanding');
const caseState = require('../src/case-state');
const providerGrammars = {
  'understanding, first turn': understanding.situationProviderGrammar({ previous: null }),
  'understanding, first turn with a mail thread': understanding.situationProviderGrammar({
    previous: null,
    threadTimeline: [{ date: '2026-01-01' }],
  }),
  'understanding, first turn with package triggers': understanding.situationProviderGrammar({
    previous: null,
    packageTriggers: [{ id: 'p1' }],
  }),
  'understanding, follow-up': understanding.situationProviderGrammar({ previous: {} }),
  'understanding, follow-up with package triggers': understanding.situationProviderGrammar({
    previous: {},
    packageTriggers: [{ id: 'p1' }],
  }),
  'case update': understanding.toFacadeSchema(
    understanding.answerProviderSchema(caseState.CASE_UPDATE_SCHEMA)
  ),
  'case update with learned rules': understanding.toFacadeSchema(
    understanding.answerProviderSchema(caseState.updateSchema([{ id: 'r1' }]))
  ),
};
// The provider's schema subset as the copies reach it (src/adapters/gemini.js providerSchema).
const PROVIDER_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'items',
  'enum',
  'minimum',
  'maximum',
]);

describe('provider grammar of the understanding and the case update', () => {
  test.each(Object.entries(providerGrammars))('%s stays within the grammar budget', (_n, s) => {
    expect(grammarSize(s)).toBeLessThanOrEqual(GRAMMAR_BUDGET);
  });

  test.each(Object.entries(providerGrammars))('%s uses only provider keywords', (_n, schema) => {
    const unsupported = [];
    walk(schema, (node, path) => {
      if (path.endsWith('.properties')) return;
      for (const key of Object.keys(node))
        if (!PROVIDER_KEYWORDS.has(key) && !/^\d+$/u.test(key)) unsupported.push(`${path}.${key}`);
    });
    expect(unsupported).toEqual([]);
  });

  test.each(Object.entries(providerGrammars))('%s requires every property', (_n, schema) => {
    const open = [];
    walk(schema, (node, path) => {
      if (node.type === 'object' && node.properties)
        if (
          [...node.required].sort((a, b) => a.localeCompare(b)).join() !==
          Object.keys(node.properties)
            .sort((a, b) => a.localeCompare(b))
            .join()
        )
          open.push(path);
    });
    expect(open).toEqual([]);
  });

  test('the understanding grammar carries no numeric bounds (enforced locally)', () => {
    const bounded = [];
    walk(understanding.situationProviderGrammar({ previous: {} }), (node, path) => {
      if (Object.hasOwn(node, 'minimum') || Object.hasOwn(node, 'maximum')) bounded.push(path);
    });
    expect(bounded).toEqual([]);
  });

  test('fields a first turn fixes stay out of its grammar, a follow-up keeps them', () => {
    const first = Object.keys(
      understanding.situationProviderGrammar({ previous: null }).properties
    );
    const followup = Object.keys(
      understanding.situationProviderGrammar({ previous: {} }).properties
    );
    expect(first).not.toEqual(expect.arrayContaining(['followupKind']));
    expect(first).not.toEqual(expect.arrayContaining(['answerFeedback']));
    expect(first).not.toEqual(expect.arrayContaining(['timeline']));
    expect(followup).toEqual(expect.arrayContaining(['followupKind', 'answerFeedback']));
    const thread = understanding.situationProviderGrammar({
      previous: null,
      threadTimeline: [{ date: '2026-01-01' }],
    });
    expect(Object.keys(thread.properties)).toEqual(expect.arrayContaining(['timeline']));
  });
});

test('provider diagnostics name a rejected schema without echoing the request', () => {
  const { llmErrorDetails } = require('../src/workbench-llm-errors');
  const rejected = Object.assign(
    new Error(
      '[Provider Error]: Error fetching from https://provider.example/v1/models/m:generate: [400 Bad Request] The specified schema produces a constraint that has too many states for serving. Typical causes: "PRIVATE DOCUMENT"'
    ),
    { status: 400 }
  );
  expect(llmErrorDetails(rejected)).toMatchObject({
    providerStatus: 400,
    providerMessage:
      'The specified schema produces a constraint that has too many states for serving',
  });
  const echoed = Object.assign(new Error('Invalid value at "contents": PRIVATE DOCUMENT'), {
    status: 400,
  });
  expect(llmErrorDetails(echoed).providerMessage).toBe('Invalid value at …');
  expect(JSON.stringify(llmErrorDetails(echoed))).not.toContain('PRIVATE');
  const unclosed = Object.assign(new Error(`Bad request ${'„x'.repeat(20000)}`), { status: 400 });
  const started = Date.now();
  expect(llmErrorDetails(unclosed).providerMessage).toBeUndefined();
  expect(Date.now() - started).toBeLessThan(500);
  const typographic = Object.assign(new Error('Field „PRIVATE“ is not allowed; quote it'), {
    status: 400,
  });
  expect(llmErrorDetails(typographic).providerMessage).toBe('Field … is not allowed');
});
