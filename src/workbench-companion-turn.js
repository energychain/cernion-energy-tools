'use strict';

// A case conversation starts an approved companion flow (Ablauf) on its own: when the person's
// request needs what a flow fetches from a third-party system (e.g. the documents of a market
// location), CET queues the flow as a job without asking; the person's companion runs it and
// hands the files into this case (services/companion.service.js). Only flows that already run
// automatically are offered. The model chooses from the tenant's flows by meaning; the one
// deterministic guard is for safety: every input value must be a reference of this case.

const { displayIdentifier } = require('./workbench-identifiers');

const MAX_FLOWS = 20;

// Several flows may serve one request together (e.g. the documents of a market location from
// two views): CET queues them as one job group, with one start note and one result message.
const MAX_GROUP = 3;

const INSTRUCTION =
  'Entscheide, ob CET für die aktuelle Bitte der Person jetzt freigegebene Companion-Abläufe ausführen soll. Ein Ablauf bedient ein Fremdsystem automatisch und legt dessen Ergebnisse (z. B. heruntergeladene Unterlagen) in diesen Fall. run=true nur, wenn die aktuelle Bitte genau das braucht, was die Abläufe laut Name und Beschreibung liefern, und jeder Eingabewert der Abläufe als Kennung in references steht. flowIds sind alle Abläufe, die die Bitte zusammen braucht (höchstens drei, in sinnvoller Reihenfolge), meist einer; mehrere nur, wenn sie zusammen das Erbetene liefern und mit denselben Eingabewerten laufen. label ist eine kurze Bezeichnung dessen, was zusammen geholt wird, ohne Eingabewerte (höchstens der Name der Eingabe). Eingabewerte ausschließlich wörtlich aus references übernehmen, nie erfinden, ergänzen oder umformen. Kein Ablauf für reine Wissensfragen, Entwürfe, Zusammenfassungen oder wenn die Unterlagen schon im Fall liegen (caseDocuments). caseRuns nennt, welcher Ablauf wann welche Dateien in diesen Fall gelegt hat: einen Ablauf, der dort schon erfolgreich gelaufen ist, nur erneut, wenn die Person ausdrücklich einen neuen oder aktualisierten Stand will. basis ist das wörtliche Belegstück der Bitte. Sonst run=false, flowIds=[], values=[], label="", basis="".';

function schema(flowIds) {
  return {
    type: 'object',
    properties: {
      run: { type: 'boolean' },
      flowIds: {
        type: 'array',
        maxItems: MAX_GROUP,
        items: { type: 'string', enum: flowIds },
      },
      values: {
        type: 'array',
        maxItems: 10,
        items: {
          type: 'object',
          properties: { input: { type: 'string' }, value: { type: 'string' } },
          required: ['input', 'value'],
        },
      },
      label: { type: 'string' },
      basis: { type: 'string' },
    },
    required: ['run', 'flowIds', 'values', 'label', 'basis'],
  };
}

function companionCaseJobsEnabled(env = process.env) {
  return (
    String(env.COMPANION_ENABLED || '').toLowerCase() === 'true' &&
    !['0', 'false', 'no', 'off'].includes(
      String(env.COMPANION_CASE_JOBS || '')
        .trim()
        .toLowerCase()
    )
  );
}

// The references of this case a flow may receive as input values.
function caseReferences(situation, caseState) {
  const values = [
    ...(situation?.identifiers || []).filter(displayIdentifier).map((entry) => entry.value),
    ...(caseState?.identifiers || [])
      .map((entry) => entry.observedValue ?? entry.value)
      .filter((value) => displayIdentifier({ kind: 'Kennung', value })),
  ];
  return [...new Set(values.map((value) => String(value).trim()).filter(Boolean))].slice(0, 40);
}

// The values one flow receives: every input a reference of the case; null otherwise.
function flowValues(flow, raw, allowed) {
  const values = {};
  for (const input of flow.inputs) {
    const value = String(
      (raw.values || []).find((entry) => entry?.input === input)?.value ?? ''
    ).trim();
    if (!value || !allowed.has(value)) return null;
    values[input] = value;
  }
  return values;
}

/**
 * The flows the model chose, each with values that are all references of the case; null when
 * none, or when any chosen flow lacks a valid value (a group runs whole or not at all).
 */
function chosenRuns(raw, flows, references) {
  const ids = Array.isArray(raw?.flowIds) ? raw.flowIds : [raw?.flowId].filter(Boolean);
  if (!raw?.run || !ids.length) return null;
  const allowed = new Set(references);
  const runs = [];
  for (const id of [...new Set(ids)].slice(0, MAX_GROUP)) {
    const flow = flows.find((entry) => entry.id === id);
    const values = flow && flowValues(flow, raw, allowed);
    if (!values) return null;
    runs.push({ flow, values });
  }
  return { runs, label: labelWithoutValues(raw.label, runs) };
}

// The group label outlives the job's values (it heads the result message), so it never keeps one.
function labelWithoutValues(label, runs) {
  let text = String(label || '');
  for (const value of new Set(runs.flatMap((run) => Object.values(run.values)))) {
    text = text.split(value).join(' ');
  }
  return text.replaceAll(/\s+/g, ' ').trim().slice(0, 120);
}

// The first chosen flow (single-flow callers).
function chosenRun(raw, flows, references) {
  return chosenRuns(raw, flows, references)?.runs[0] || null;
}

// Names of the documents the case already holds (a flow need not fetch them again).
async function caseDocumentNames(store, p, caseId) {
  if (!store?.listEvidence || !caseId) return [];
  const entries = await store.listEvidence({
    tenantId: p.tenantId,
    actorId: p.actorId,
    caseId,
    clearance: p.clearance || [],
  });
  return entries
    .map((entry) => entry.extracts?.document?.name)
    .filter(Boolean)
    .slice(-30);
}

function flowList(flows) {
  const names = flows.map((flow) => `„${flow.name}“`);
  if (names.length === 1) return `den Ablauf ${names[0]}`;
  return `die Abläufe ${names.slice(0, -1).join(', ')} und ${names.at(-1)}`;
}

// One note for one flow or a group: what runs, for which values, and (without a connected
// companion) the screens the person can send as screenshots instead.
function startedNote(flow, values, connected = true, { more = [], label = '' } = {}) {
  const all = [flow, ...more];
  const named = Object.values(values);
  const forValues = named.length ? ` für ${named.join(', ')}` : '';
  const what = `${flowList(all)}${forValues}`;
  const intro = label && all.length > 1 ? `Ich hole ${label}. ` : '';
  const done =
    all.length > 1
      ? 'sobald sie durchgelaufen sind, liegen ihre Unterlagen in diesem Fall und ich melde mich hier mit einem Ergebnis.'
      : 'sobald er durchgelaufen ist, liegen seine Unterlagen in diesem Fall und ich melde mich hier.';
  if (connected) return `${intro}Ich habe im Companion ${what} gestartet; ${done}`;
  // Without a connected companion the person can still help at once: screenshots of the screens
  // the flows would have visited.
  const views = [...new Set(all.flatMap((entry) => entry.views || []))].map((name) => `„${name}“`);
  let shots =
    ' Wenn es schneller gehen soll: Schick mir Screenshots der Ansichten, die du dafür öffnen würdest, dann arbeite ich gleich damit.';
  if (views.length) {
    const noun = views.length === 1 ? 'der Ansicht' : 'der Ansichten';
    shots = ` Wenn es schneller gehen soll: Schick mir Screenshots ${noun} ${views.join(', ')}${forValues}, dann arbeite ich gleich damit.`;
  }
  const runs = all.length > 1 ? 'laufen die Abläufe' : 'läuft der Ablauf';
  return `${intro}Dein Companion ist gerade nicht mit diesem System verbunden, deshalb habe ich ${what} für ihn bereitgestellt; sobald du ihn verbindest (mit deinem eigenen CET-Zugang), ${runs} an und ich melde mich hier mit den Unterlagen.${shots}`;
}

// Creates one job per chosen run, as one group when there are several; collects what started.
async function createJobs(ctx, base, chosen, logger) {
  const group =
    chosen.runs.length > 1
      ? { id: require('node:crypto').randomUUID(), size: chosen.runs.length, label: chosen.label }
      : null;
  const started = [];
  const notes = [];
  let connected = true;
  for (const [index, run] of chosen.runs.entries()) {
    try {
      const result = await ctx.call('companion.createJob', {
        ...base,
        flowId: run.flow.id,
        values: run.values,
        ...(group ? { group: { ...group, index } } : {}),
      });
      if (result?.created) {
        started.push({ run, job: result.job });
        if (result.companionConnected === false) connected = false;
      } else if (result?.reason === 'duplicate')
        notes.push(
          `Der Ablauf „${run.flow.name}“ für diesen Fall läuft bereits oder ist gerade gelaufen; ich starte ihn nicht noch einmal.`
        );
    } catch (error) {
      logger?.warn?.(`Companion job not queued: ${error.message}`);
    }
  }
  return { group, started, notes, connected };
}

// What every job of this turn carries: case, principal and where the result is delivered.
function jobBase({ p, caseId, caseRef, envelope }) {
  return {
    caseId,
    ...(caseRef ? { caseRef: String(caseRef).slice(0, 40) } : {}),
    principal: {
      tenantId: p.tenantId,
      actorId: p.actorId,
      roles: p.roles || [],
      clearance: p.clearance || [],
    },
    delivery: {
      channel: envelope?.channel || null,
      conversationId: envelope?.conversationId || null,
      openWebuiOrgId: envelope?.openWebuiOrgId || null,
      openWebuiUserId: envelope?.openWebuiUserId || null,
      openWebuiUserEmail: envelope?.openWebuiUserEmail || null,
    },
  };
}

// The flows that already ran for this case: name, end and the files they delivered, newest first.
async function caseRuns(ctx, tenantId, caseId) {
  const companion = ctx.broker?.getLocalService?.('companion');
  if (!companion?.findDocs || !caseId) return [];
  const jobs = await companion.findDocs(tenantId, 'companion_job', null, { caseId });
  return jobs
    .filter((job) => job.caseId === caseId && job.status === 'done' && job.flowName)
    .sort((a, b) => String(b.finishedAt).localeCompare(String(a.finishedAt)))
    .slice(0, 10)
    .map((job) => ({
      flow: job.flowName,
      finishedAt: job.finishedAt || null,
      files: (job.files || [])
        .filter((file) => file.accepted)
        .map((file) => file.name)
        .slice(0, 10),
    }));
}

// Material the decision reads lazily; an unavailable source is left out, not fatal.
async function lazy(source, label, logger) {
  try {
    return (typeof source === 'function' ? await source() : source) || [];
  } catch (error) {
    logger?.warn?.(`${label} unavailable for the companion decision: ${error.message}`);
    return [];
  }
}

// Asks the model which of the usable flows this request needs; null when none or on failure.
async function decideRuns(
  { p, situation, envelope, documents, runs = [], logger, usable, references },
  client
) {
  const [names, previousRuns] = await Promise.all([
    lazy(documents, 'Case documents', logger),
    lazy(runs, 'Case runs', logger),
  ]);
  let raw;
  try {
    raw = await client.generateStructured(
      schema(usable.map((flow) => flow.id)),
      JSON.stringify({
        instruction: INSTRUCTION,
        request: String(envelope?.userRequest || '').slice(0, 4000),
        concern: situation?.concern || '',
        references,
        caseDocuments: names.slice(0, 30),
        caseRuns: previousRuns,
        flows: usable.map(({ id, name, description, inputs }) => ({
          id,
          name,
          description,
          inputs,
        })),
      }),
      {
        ...require('./workbench-understanding').llmOptions(p.tenantId),
        phase: 'companion_job',
        tenantId: p.tenantId,
      }
    );
  } catch (error) {
    logger?.warn?.(`Companion job decision failed: ${error.message}`);
    return null;
  }
  return chosenRuns(raw, usable, references);
}

// The tenant's runnable flows this turn could use, with the references they may receive; null
// when no flow could run.
async function usableFlows(ctx, { p, situation, caseState, logger }) {
  const companion = ctx.broker?.getLocalService?.('companion');
  if (!companion?.automatableFlows) return null;
  let flows;
  try {
    flows = (await companion.automatableFlows(p.tenantId)).slice(0, MAX_FLOWS);
  } catch (error) {
    logger?.warn?.(`Companion flows unavailable: ${error.message}`);
    return null;
  }
  const references = caseReferences(situation, caseState);
  // A flow with inputs needs a reference of the case; without any, only flows without inputs.
  const usable = flows.filter((flow) => !flow.inputs.length || references.length);
  return usable.length ? { usable, references } : null;
}

/**
 * For a conversation without a case: whether the request needs an approved flow. A chosen run
 * makes the turn case work, so a case opens and the run is queued there (requestCompanionRun
 * with `decided`). Null when no flow is needed or none could run.
 */
async function decideCaseFreeRun(
  ctx,
  { p, situation, envelope, logger },
  client = require('./llm-client')
) {
  if (!companionCaseJobsEnabled() || !p?.tenantId) return null;
  const options = await usableFlows(ctx, { p, situation, caseState: null, logger });
  if (!options) return null;
  return decideRuns({ p, situation, envelope, documents: [], logger, ...options }, client);
}

/**
 * Queues an approved flow for this case when the request needs it; a run already decided for
 * this turn (`decided`, see decideCaseFreeRun) is queued without asking again. Returns
 * { note, job, started } (the note joins the answer; started names the flows) or { note: '' }.
 */
async function requestCompanionRun(
  ctx,
  { p, caseId, caseRef, situation, caseState, envelope, documents = [], decided = null, logger },
  client = require('./llm-client')
) {
  const none = { note: '' };
  if (!companionCaseJobsEnabled() || !caseId || !p?.tenantId) return none;
  let chosen = decided;
  if (!chosen) {
    const options = await usableFlows(ctx, { p, situation, caseState, logger });
    if (!options) return none;
    chosen = await decideRuns(
      {
        p,
        situation,
        envelope,
        documents,
        runs: () => caseRuns(ctx, p.tenantId, caseId),
        logger,
        ...options,
      },
      client
    );
  }
  if (!chosen) return none;
  const base = jobBase({ p, caseId, caseRef, envelope });
  const { group, started, notes, connected } = await createJobs(ctx, base, chosen, logger);
  if (!started.length) return notes.length ? { note: notes.join(' ') } : none;
  const [first, ...rest] = started;
  const note = startedNote(first.run.flow, first.run.values, connected, {
    more: rest.map((entry) => entry.run.flow),
    label: group?.label || '',
  });
  return {
    note: [note, ...notes].join(' '),
    job: first.job,
    started: started.map((entry) => entry.run.flow.name),
    ...(started.length > 1 ? { jobs: started.map((entry) => entry.job) } : {}),
  };
}

module.exports = {
  INSTRUCTION,
  schema,
  companionCaseJobsEnabled,
  caseReferences,
  caseDocumentNames,
  chosenRun,
  chosenRuns,
  startedNote,
  decideCaseFreeRun,
  requestCompanionRun,
};
