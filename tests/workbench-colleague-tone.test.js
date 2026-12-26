'use strict';
// Colleague tone (practice test): answers read like an audit report. The document answer and the
// case update are asked for plain language and for a value of the clarification only on change.
const fs = require('node:fs');
const sourceOf = (name) => fs.readFileSync(require.resolve(name), 'utf8');

test('the case update restates the value of the clarification only when its effect changes', () => {
  const source = sourceOf('../src/case-state');
  expect(source).toContain('set=true nur, wenn sich die Wirkung der Klärung tatsächlich ändert');
  expect(source).toContain('dieselbe Wirkung in anderen Worten ist keine Änderung');
});

test('the document answer starts with the answer and speaks about the content', () => {
  const source = sourceOf('../src/workbench-document-question');
  expect(source).toContain('Beginne mit der Antwort selbst');
  expect(source).toContain('nicht über die Abschnitte');
  expect(source).not.toContain('Beginne mit einem Satz, der den Gegenstand der Frage');
});
