'use strict';

const { classifyWorkbenchIntent, lookupIntent } = require('../src/workbench-intent-router');

// Iserlohn practice run 2026-12-10: a seven-part management assignment containing "Welche …" and
// "Fälle" was answered as an empty case list. Lookups stay for short single-sentence requests.
describe('read-only lookups only for short requests', () => {
  test('a short list request stays a lookup', () => {
    const message = 'Zeige mir die offenen Fälle.';
    expect(lookupIntent(classifyWorkbenchIntent(message), message)).toBe('data_lookup');
  });

  test('a long multi-part assignment is a content turn', () => {
    const message =
      'Analysiere den folgenden synthetischen Lagebericht als kritischer Sparringspartner. ' +
      'Fälle werden teilweise weitergegeben, bevor Voraussetzungen bestätigt sind. ' +
      'Auftrag: 1. Welche sieben Themen benötigen die höchste Aufmerksamkeit? ' +
      '2. Welche Warnsignale zeigen, dass Fälle bewegt, aber nicht stabilisiert werden?';
    expect(classifyWorkbenchIntent(message)).toBe('data_lookup');
    expect(lookupIntent(classifyWorkbenchIntent(message), message)).toBe('decision_support');
  });

  test('other intents are unchanged', () => {
    expect(lookupIntent('knowledge_query', 'Was ist eine APERAK?')).toBe('knowledge_query');
  });
});
