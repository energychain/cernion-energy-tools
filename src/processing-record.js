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
  companion_job: {
    step: 'Companion-Ablauf für den Fall wählen',
    component: 'src/workbench-companion-turn.js',
  },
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
  correction_learning: {
    step: 'Regel aus Korrekturen entwerfen',
    component: 'src/correction-learning.js',
  },
  correction_replay: {
    step: 'Regelentwurf an Fällen prüfen',
    component: 'src/correction-learning.js',
  },
  knowledge_need: {
    step: 'Wissensbedarfe abgleichen',
    component: 'src/knowledge-need-recognition.js',
  },
  role_answer: { step: 'Antwort auf Rollenrückfrage', component: 'src/role-signals.js' },
  working_context: {
    step: 'Arbeitskontext erkennen',
    component: 'src/workbench-role-context.js',
  },
  case_search: { step: 'Fallsuche nach Inhalt', component: 'src/workbench-case-search.js' },
  capability_loop: {
    step: 'Auswahl lesender Systemabfragen',
    component: 'src/workbench-capability-loop.js',
  },
  micro_agent_recognition: {
    step: 'Erkennung fachlicher Muster',
    component: 'src/micro-agents/recognizer.js',
  },
  micro_agent_consequences: {
    step: 'Folgen fachlicher Muster',
    component: 'src/micro-agents/orchestrator.js',
  },
  document_digest: {
    step: 'Verdichtung der Falldokumente',
    component: 'src/case-document-digest.js',
  },
  memory_assessment: {
    step: 'Bewertung einer Mitteilung gegen das Mandantengedächtnis',
    component: 'src/tenant-memory.js',
  },
  'output-contract': {
    step: 'Verlangte Ausgabeform erkennen',
    component: 'src/workbench-output-contract.js',
  },
  'token-roles': {
    step: 'Rolle von Kennungen erkennen',
    component: 'src/workbench-code-classification.js',
  },
  'turn-contract': {
    step: 'Rolle von Kennungen erkennen',
    component: 'src/workbench-code-classification.js',
  },
  'conversation-preferences': {
    step: 'Gesprächsvorlieben erkennen',
    component: 'src/workbench-preference-extraction.js',
  },
  // Weekly, outside any turn: improvement proposals for the operators from the anonymised report.
  self_diagnosis: {
    step: 'Entwicklungsvorschlag aus der Selbstdiagnose',
    component: 'src/self-diagnosis.js',
  },
  'requested-clarification': {
    step: 'Rückfrage formulieren',
    component: 'src/workbench-clarification.js',
  },
});

// Domain agents of the micro-agent packs: phase micro_agent_<name>, file of the pack.
const PACK_FILES = Object.freeze({ mako: 'marktkommunikation' });
function packPhase(phase) {
  const name = /^micro_agent_([a-z]+)$/u.exec(String(phase || ''))?.[1];
  if (!name) return null;
  return {
    step: `Fachagent ${PACK_FILES[name] || name}`,
    component: `src/micro-agents/packs/${PACK_FILES[name] || name}.expanders.js`,
  };
}

const storage = new AsyncLocalStorage();

// Runs fn with an empty record; steps of everything it awaits land in that record.
function withProcessingRecord(fn) {
  return storage.run({ steps: [], counts: { omitted: 0 }, phase: null }, fn);
}

// Model calls inside fn that carry no phase of their own count for this phase. Only the record
// reads it; the call options (and with them the phase model) stay as they are.
function withPhase(phase, fn) {
  const record = storage.getStore();
  if (!record || !phase) return fn();
  return storage.run({ ...record, phase }, fn);
}

function recordStep({ step, method, component, detail } = {}) {
  const record = storage.getStore();
  if (!record || !step || !METHODS.includes(method)) return;
  if (record.steps.length >= STEP_LIMIT) {
    record.counts.omitted += 1;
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
  const record = storage.getStore();
  if (!record) return;
  phase = phase || record.phase;
  const known = PHASES[phase] || packPhase(phase);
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
  return { steps: record.steps.slice(), omitted: record.counts.omitted };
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
  withPhase,
  packPhase,
  recordStep,
  recordLlmCall,
  stepsSoFar,
  keepProcessing,
};
