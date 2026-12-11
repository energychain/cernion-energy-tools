'use strict';

const { evidencePrefix } = require('../src/workbench-understanding');
const { recognize } = require('../src/micro-agents/recognizer');

// BM-001 transcript on 8339f695: the person's evidence list E1–E9 and the retrieved sources E1, E2
// shared their numbers; the micro-agent concern was the first 300 characters of the message.
test('retrieved sources are numbered Q… when the person numbers evidence E…', () => {
  expect(evidencePrefix('| E1 | Wechselbeleg | … |')).toBe('Q');
  expect(evidencePrefix('Was bedeutet APERAK?')).toBe('E');
});

test('the understood concern is what the packs search for, the message stays the quote', async () => {
  const objects = await recognize({
    text: 'Synthetischer langer Text mit Evidenzliste und sechs Fragen',
    concern: 'Negativer Prozessbeleg bei abweichendem Endzustand',
    packs: [],
    call: async () => [],
    semantic: false,
  });
  expect(objects[0]).toMatchObject({
    kind: 'concern',
    value: 'Negativer Prozessbeleg bei abweichendem Endzustand',
    provenance: { quote: 'Synthetischer langer Text mit Evidenzliste und sechs Fragen' },
  });
});
