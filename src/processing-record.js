'use strict';

// Processing record of a turn (RFP AI-001): every step that worked on the case, with its method
// class (regelbasiert, statistisch, generativ, menschlich) and the component that ran it. The
// declaration of these classes is docs/governance/ai-function-register.md; the record is its
// evidence for one case and turn. Mixed chains (a generated proposal held by a rule) show up as
// separate steps in the order they ran.

const { AsyncLocalStorage } = require('node:async_hooks');

const METHODS = Object.freeze(['regelbasiert', 'statistisch', 'generativ', 'menschlich']);
const STEP_LIMIT = 60;
const TURN_LIMIT = 20;

// The phases of the workbench turn, by the function they serve (see the function register).
const PHASES = Object.freeze({
  understanding: {
    step: 'Verständnis des Anliegens',
    component: 'src/workbench-understanding.js',
  },
  turn_action: { step: 'Art der Eingabe erkennen', component: 'src/workbench-turn-action.js' },
  case_update: { step: 'Fallzustand fortschreiben', component: 'src/case-state.js' },
  case_review: { step: 'Prüfung der Antwort', component: 'src/case-state.js' },
  case_artifact: { step: 'Ergebnisdokument des Falls', component: 'src/case-state.js' },
  case_reflection: { step: 'Nachgelagerte Fallreflexion', component: 'src/case-state.js' },
  answer: { step: 'Antwort', component: 'src/workbench-understanding.js' },
  answer_annotation: { step: 'Antwort', component: 'src/workbench-free-answer.js' },
  disclosure: { step: 'Offenlegungsprüfung', component: 'src/workbench-disclosure-review.js' },
  skill_selection: { step: 'Auswahl der Fachanleitungen', component: 'src/workbench-skills.js' },
  context_gate: { step: 'Nutzung fremden Kontexts', component: 'src/foreign-context-gate.js' },
  knowledge_loop: { step: 'Wissenssuche', component: 'src/workbench-knowledge-loop.js' },
  memory_scope: { step: 'Mandantengedächtnis', component: 'src/tenant-memory.js' },
  micro_agent_recognition: {
    step: 'Erkennung fachlicher Muster',
    component: 'src/micro-agents/recognizer.js',
  },
  micro_agent_consequences: {
    step: 'Folgen fachlicher Muster',
    component: 'src/micro-agents/orchestrator.js',
  },
});

const storage = new AsyncLocalStorage();

// Runs fn with an empty record; steps of everything it awaits land in that record.
function withProcessingRecord(fn) {
  return storage.run({ steps: [], omitted: 0 }, fn);
}

function recordStep({ step, method, component, detail } = {}) {
  const record = storage.getStore();
  if (!record || !step || !METHODS.includes(method)) return;
  if (record.steps.length >= STEP_LIMIT) {
    record.omitted += 1;
    return;
  }
  record.steps.push({
    step: String(step).slice(0, 120),
    method,
    component: String(component || 'unbekannt').slice(0, 120),
    ...(detail ? { detail: String(detail).slice(0, 120) } : {}),
  });
}

// An LLM call: embeddings are statistical, every other operation is generative.
function recordLlmCall({ phase, operation, model } = {}) {
  if (!storage.getStore()) return;
  const known = PHASES[phase];
  const statistical = operation === 'embeddings';
  recordStep({
    step:
      known?.step || (statistical ? 'Vektorsuche' : `Generativer Schritt (${phase || operation})`),
    method: statistical ? 'statistisch' : 'generativ',
    component: known?.component || 'src/llm-client.js',
    detail: [phase || operation, model].filter(Boolean).join(' · '),
  });
}

function stepsSoFar() {
  const record = storage.getStore();
  if (!record) return null;
  return { steps: record.steps.slice(), omitted: record.omitted };
}

// Adds the record of this turn to the case state; the oldest turns drop out past the limit.
function keepProcessing(state, turn, record = stepsSoFar()) {
  if (!state || !record?.steps.length || !Number.isInteger(turn)) return state;
  const rows = (Array.isArray(state.processing) ? state.processing : []).filter(
    (row) => row.turn !== turn
  );
  rows.push({
    turn,
    steps: record.steps,
    ...(record.omitted ? { omittedSteps: record.omitted } : {}),
  });
  state.processing = rows.slice(-TURN_LIMIT);
  return state;
}

module.exports = {
  METHODS,
  PHASES,
  withProcessingRecord,
  recordStep,
  recordLlmCall,
  stepsSoFar,
  keepProcessing,
};
