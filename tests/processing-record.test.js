'use strict';

const fs = require('fs');
const path = require('path');
const record = require('../src/processing-record');
const { applyCaseUpdate, createCaseState, authorityGate } = require('../src/case-state');

// RFP AI-001: every step of a turn carries its method class and component, mixed chains step by
// step, and the declaration (function register) covers every component the record names.
describe('processing record', () => {
  test('records nothing outside a turn', () => {
    record.recordStep({ step: 'x', method: 'regelbasiert', component: 'src/x.js' });
    record.recordLlmCall({ phase: 'case_update', operation: 'generate_structured' });
    expect(record.stepsSoFar()).toBeNull();
  });

  test('keeps LLM calls, embeddings and rule steps in order with one method class each', async () => {
    const steps = await record.withProcessingRecord(async () => {
      record.recordLlmCall({ phase: 'case_update', operation: 'generate_structured', model: 'm1' });
      applyCaseUpdate(createCaseState(), { workIntent: { task: 'prüfen' } }, { turn: 1 });
      record.recordLlmCall({ operation: 'embeddings' });
      record.recordLlmCall({ phase: 'unlisted_phase', operation: 'generate_text' });
      record.recordStep({ step: 'ohne Klasse', method: 'KI', component: 'src/x.js' });
      return record.stepsSoFar().steps;
    });
    expect(steps).toEqual([
      {
        step: 'Fallzustand fortschreiben',
        method: 'generativ',
        component: 'src/case-state.js',
        detail: 'case_update · m1',
      },
      {
        step: 'Regelprüfung des Fallzustands',
        method: 'regelbasiert',
        component: 'src/case-state.js',
      },
      {
        step: 'Vektorsuche',
        method: 'statistisch',
        component: 'src/llm-client.js',
        detail: 'embeddings',
      },
      {
        step: 'Generativer Schritt (unlisted_phase)',
        method: 'generativ',
        component: 'src/llm-client.js',
        detail: 'unlisted_phase',
      },
    ]);
    expect(steps.every((row) => record.METHODS.includes(row.method))).toBe(true);
  });

  test('a call without own phase takes the phase of its caller, only in the record', async () => {
    const { repairOutput } = require('../src/workbench-llm-repair');
    let seenOptions;
    const steps = await record.withProcessingRecord(async () => {
      await repairOutput({
        options: { timeoutMs: 1000 },
        phase: 'understanding',
        generate: async ({ attemptOptions }) => {
          seenOptions = attemptOptions;
          record.recordLlmCall({ operation: 'generate_structured', model: 'm1' });
          return {};
        },
      });
      record.recordLlmCall({ phase: 'micro_agent_mako', operation: 'generate_structured' });
      record.recordLlmCall({ operation: 'generate_text' });
      return record.stepsSoFar().steps;
    });
    expect(seenOptions).not.toHaveProperty('phase');
    expect(steps.map((row) => [row.step, row.component])).toEqual([
      ['Verständnis des Anliegens', 'src/workbench-understanding.js'],
      ['Fachagent marktkommunikation', 'src/micro-agents/packs/marktkommunikation.expanders.js'],
      ['Generativer Schritt (generate_text)', 'src/llm-client.js'],
    ]);
  });

  test('every repair phase and pack agent phase names a declared component', () => {
    const root = path.join(__dirname, '..');
    const doc = fs.readFileSync(path.join(root, 'docs/governance/ai-function-register.md'), 'utf8');
    const phases = new Set();
    for (const file of fs.readdirSync(path.join(root, 'src'))) {
      if (!file.endsWith('.js')) continue;
      const source = fs.readFileSync(path.join(root, 'src', file), 'utf8');
      for (const match of source.matchAll(/repairOutput\(\{[^}]*?phase: '([^']+)'/gs))
        phases.add(match[1]);
    }
    const packs = path.join(root, 'src/micro-agents/packs');
    for (const file of fs.readdirSync(packs).filter((name) => name.endsWith('.expanders.js'))) {
      const source = fs.readFileSync(path.join(packs, file), 'utf8');
      for (const match of source.matchAll(/PHASE = '([^']+)'/g)) phases.add(match[1]);
    }
    expect(phases.size).toBeGreaterThan(10);
    for (const phase of phases) {
      const known = record.PHASES[phase] || record.packPhase(phase);
      expect([phase, Boolean(known)]).toEqual([phase, true]);
      expect(fs.existsSync(path.join(root, known.component))).toBe(true);
      const declared = known.component.startsWith('src/micro-agents/packs/')
        ? 'src/micro-agents/packs/'
        : known.component;
      expect(doc).toContain(`\`${declared}`);
    }
  });

  test('the authority gate records its rule step after the generated check', async () => {
    const llm = { generateStructured: async () => ({ unbacked: [], revisedReply: '' }) };
    const steps = await record.withProcessingRecord(async () => {
      await authorityGate('Die Netzwirtschaft ist zuständig.', createCaseState(), { llm });
      return record.stepsSoFar().steps.map((row) => row.step);
    });
    expect(steps).toContain('Zuständigkeiten gegen Belege halten');
  });

  test('keeps the last turns on the case state and replaces a repeated turn', () => {
    const state = createCaseState();
    for (let turn = 1; turn <= 22; turn += 1)
      record.keepProcessing(state, turn, {
        steps: [{ step: 'Antwort', method: 'generativ', component: 'src/x.js' }],
        omitted: 0,
      });
    record.keepProcessing(state, 22, {
      steps: [{ step: 'Prüfung', method: 'regelbasiert', component: 'src/x.js' }],
      omitted: 3,
    });
    expect(state.processing).toHaveLength(20);
    expect(state.processing[0].turn).toBe(3);
    expect(state.processing.at(-1)).toEqual({
      turn: 22,
      steps: [{ step: 'Prüfung', method: 'regelbasiert', component: 'src/x.js' }],
      omittedSteps: 3,
    });
    expect(record.keepProcessing(state, 23, { steps: [], omitted: 0 }).processing).toHaveLength(20);
  });

  test('the function register declares every component the record can name', () => {
    const root = path.join(__dirname, '..');
    const doc = fs.readFileSync(path.join(root, 'docs/governance/ai-function-register.md'), 'utf8');
    const components = new Set(Object.values(record.PHASES).map((row) => row.component));
    components.add('src/llm-client.js');
    for (const dir of ['src', 'src/micro-agents']) {
      for (const file of fs.readdirSync(path.join(root, dir))) {
        if (!file.endsWith('.js')) continue;
        const source = fs.readFileSync(path.join(root, dir, file), 'utf8');
        if (!source.includes("require('./processing-record').recordStep(")) continue;
        for (const match of source.matchAll(/component: '([^']+)'/g)) components.add(match[1]);
      }
    }
    expect(components.size).toBeGreaterThan(10);
    for (const component of components) expect(doc).toContain(`\`${component}\``);
  });
});
