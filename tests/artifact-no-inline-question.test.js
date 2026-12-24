'use strict';

const { instruction } = require('../src/workbench-artifact');

// MIT-Q-AMBIG: an ordered result carried CET's follow-up question twice, once rendered by the
// system ahead of the artifact and once inside the delivered text.
test('the artifact instruction keeps CET follow-up questions out of the delivered text', () => {
  expect(instruction).toContain('In artifact.text keine Rückfrage an den Nutzer');
  expect(instruction).toContain('das System stellt sie einmal vor dem Artefakt');
});

test('questions that are part of the ordered output stay content', () => {
  expect(instruction).toContain('Fragen, die die bestellte Ausgabe selbst enthält');
});
