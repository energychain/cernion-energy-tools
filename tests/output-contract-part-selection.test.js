'use strict';

jest.mock('../src/llm-client', () => ({ generateStructured: jest.fn() }));
const llm = require('../src/llm-client');
const { extractOutputContract } = require('../src/workbench-output-contract');

// T5 re-consultation (synthetic replay 18.12.): "Gib anschließend nur aus: E Widersprüche,
// F Lücken" after a correction was read as an old output form in 7 of 8 runs; the analysis frame
// replaced the two ordered parts and F was missing. The output-form instruction now names a
// restriction to named parts as a newly ordered output and keeps questions and full revisions out.
test('the output-form instruction treats a restriction to named parts as an ordered output', async () => {
  llm.generateStructured.mockRejectedValue(new SyntaxError('stop after the prompt'));
  await extractOutputContract('Gib anschließend nur aus: E Widersprüche, F Lücken.', [], {
    logger: { info() {}, warn() {} },
    timeoutMs: 1000,
  }).catch(() => null);
  const prompt = JSON.parse(llm.generateStructured.mock.calls[0][1]);
  expect(prompt.instruction).toContain('Keine alte Ausgabeform übernehmen.');
  expect(prompt.instruction).toContain(
    'Beschränkt die aktuelle Bitte die Ausgabe ausdrücklich auf bestimmte benannte Teile'
  );
  expect(prompt.instruction).toContain(
    'ist das eine neu bestellte Ausgabeform: explicit_artifact mit genau diesen Teilen als parts'
  );
  expect(prompt.instruction).toContain(
    'Eine Frage oder Erklärungsbitte zu einem Teil und eine Überarbeitung, nach der die ganze Fassung ausgegeben wird, beschränken die Ausgabe nicht.'
  );
});
