'use strict';

// The understanding schema is sent to the provider as a response schema. Gemini rejects a schema
// that "produces a constraint that has too many states for serving" with HTTP 400, and then every
// main-chat turn runs without understanding (2026-12-23: one extra three-field signal on top of
// 214 properties took the whole chat down). This budget is the last size the provider accepted;
// a new signal has to fit by folding into an existing one or by replacing one, not by growing.
const { SITUATION_SCHEMA } = require('../src/workbench-understanding');

const BUDGET = { properties: 214, bytes: 18300 };

function size(schema) {
  let properties = 0;
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (node.properties) properties += Object.keys(node.properties).length;
    Object.values(node).forEach(walk);
  };
  walk(schema);
  return { properties, bytes: JSON.stringify(schema).length };
}

test('the understanding schema stays within the size the provider serves', () => {
  const current = size(SITUATION_SCHEMA);
  expect(current.properties).toBeLessThanOrEqual(BUDGET.properties);
  expect(current.bytes).toBeLessThanOrEqual(BUDGET.bytes);
});
