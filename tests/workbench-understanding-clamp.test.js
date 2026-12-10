'use strict';

const { clampToSchema } = require('../src/workbench-understanding');

// BM-001 on b97695f9: a verbatim basis of a long assignment exceeded maxLength and the whole
// understanding failed; the output is cut to the schema limits instead.
test('overlong strings and lists are cut to the schema limits', () => {
  const schema = {
    type: 'object',
    properties: {
      basis: { type: 'string', maxLength: 5 },
      nested: {
        type: 'object',
        properties: {
          questions: { type: 'array', maxItems: 2, items: { type: 'string', maxLength: 3 } },
        },
      },
      rows: {
        type: 'array',
        items: { type: 'object', properties: { text: { type: 'string', maxLength: 2 } } },
      },
    },
  };
  const value = {
    basis: 'abcdefgh',
    nested: { questions: ['abcd', 'ef', 'ghij'] },
    rows: [{ text: 'xyz' }],
    other: 'unchanged value',
  };
  clampToSchema(value, schema);
  expect(value).toEqual({
    basis: 'abcde',
    nested: { questions: ['abc', 'ef'] },
    rows: [{ text: 'xy' }],
    other: 'unchanged value',
  });
});
