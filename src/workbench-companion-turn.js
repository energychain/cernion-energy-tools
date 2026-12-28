'use strict';

// A case conversation starts an approved companion flow (Ablauf) on its own: when the person's
// request needs what a flow fetches from a third-party system (e.g. the documents of a market
// location), CET queues the flow as a job without asking; the person's companion runs it and
// hands the files into this case (services/companion.service.js). Only flows that already run
// automatically are offered. The model chooses from the tenant's flows by meaning; the one
// deterministic guard is for safety: every input value must be a reference of this case.

const { displayIdentifier } = require('./workbench-identifiers');

const MAX_FLOWS = 20;

const INSTRUCTION =
  'Entscheide, ob CET für die aktuelle Bitte der Person jetzt einen der freigegebenen Companion-Abläufe ausführen soll. Ein Ablauf bedient ein Fremdsystem automatisch und legt dessen Ergebnisse (z. B. heruntergeladene Unterlagen) in diesen Fall. run=true nur, wenn die aktuelle Bitte genau das braucht, was ein Ablauf laut Name und Beschreibung liefert, und jeder Eingabewert des Ablaufs als Kennung in references steht. Eingabewerte ausschließlich wörtlich aus references übernehmen, nie erfinden, ergänzen oder umformen. Kein Ablauf für reine Wissensfragen, Entwürfe, Zusammenfassungen oder wenn die Unterlagen schon im Fall liegen (caseDocuments). basis ist das wörtliche Belegstück der Bitte. Sonst run=false, flowId="", values=[], basis="".';

function schema(flowIds) {
  return {
    type: 'object',
    properties: {
      run: { type: 'boolean' },
      flowId: { type: 'string', enum: ['', ...flowIds] },
      values: {
        type: 'array',
        maxItems: 10,
        items: {
          type: 'object',
          properties: { input: { type: 'string' }, value: { type: 'string' } },
          required: ['input', 'value'],
        },
      },
      basis: { type: 'string' },
    },
    required: ['run', 'flowId', 'values', 'basis'],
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

/**
 * The flow the model chose, with values that are all references of the case; null otherwise.
 */
function chosenRun(raw, flows, references) {
  if (!raw?.run || !raw.flowId) return null;
  const flow = flows.find((entry) => entry.id === raw.flowId);
  if (!flow) return null;
  const allowed = new Set(references);
  const values = {};
  for (const input of flow.inputs) {
    const value = String(
      (raw.values || []).find((entry) => entry?.input === input)?.value ?? ''
    ).trim();
    if (!value || !allowed.has(value)) return null;
    values[input] = value;
  }
  return { flow, values };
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

function startedNote(flow, values, connected = true) {
  const named = Object.values(values);
  const forValues = named.length ? ` für ${named.join(', ')}` : '';
  const what = `den Ablauf „${flow.name}“${forValues}`;
  if (connected)
    return `Ich habe im Companion ${what} gestartet; sobald er durchgelaufen ist, liegen seine Unterlagen in diesem Fall und ich melde mich hier.`;
  // Without a connected companion the person can still help at once: screenshots of the screens
  // the flow would have visited.
  const views = (flow.views || []).map((name) => `„${name}“`);
  let shots =
    ' Wenn es schneller gehen soll: Schick mir Screenshots der Ansichten, die du dafür öffnen würdest, dann arbeite ich gleich damit.';
  if (views.length) {
    const noun = views.length === 1 ? 'der Ansicht' : 'der Ansichten';
    shots = ` Wenn es schneller gehen soll: Schick mir Screenshots ${noun} ${views.join(', ')}${forValues}, dann arbeite ich gleich damit.`;
  }
  return `Dein Companion ist gerade nicht mit diesem System verbunden, deshalb habe ich ${what} für ihn bereitgestellt; sobald du ihn verbindest (mit deinem eigenen CET-Zugang), läuft der Ablauf an und ich melde mich hier mit den Unterlagen.${shots}`;
}

/**
 * Queues an approved flow for this case when the request needs it. Returns { note, job } (the
 * note joins the answer) or { note: '' }.
 */
async function requestCompanionRun(
  ctx,
  { p, caseId, caseRef, situation, caseState, envelope, documents = [], logger },
  client = require('./llm-client')
) {
  const none = { note: '' };
  if (!companionCaseJobsEnabled() || !caseId || !p?.tenantId) return none;
  const companion = ctx.broker?.getLocalService?.('companion');
  if (!companion?.automatableFlows) return none;
  let flows;
  try {
    flows = (await companion.automatableFlows(p.tenantId)).slice(0, MAX_FLOWS);
  } catch (error) {
    logger?.warn?.(`Companion flows unavailable: ${error.message}`);
    return none;
  }
  if (!flows.length) return none;
  const references = caseReferences(situation, caseState);
  // A flow with inputs needs a reference of the case; without any, only flows without inputs.
  const usable = flows.filter((flow) => !flow.inputs.length || references.length);
  if (!usable.length) return none;
  let names = [];
  try {
    names = typeof documents === 'function' ? await documents() : documents;
  } catch (error) {
    logger?.warn?.(`Case documents unavailable for the companion decision: ${error.message}`);
  }
  let raw;
  try {
    raw = await client.generateStructured(
      schema(usable.map((flow) => flow.id)),
      JSON.stringify({
        instruction: INSTRUCTION,
        request: String(envelope?.userRequest || '').slice(0, 4000),
        concern: situation?.concern || '',
        references,
        caseDocuments: (names || []).slice(0, 30),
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
    return none;
  }
  const chosen = chosenRun(raw, usable, references);
  if (!chosen) return none;
  try {
    const result = await ctx.call('companion.createJob', {
      caseId,
      ...(caseRef ? { caseRef: String(caseRef).slice(0, 40) } : {}),
      flowId: chosen.flow.id,
      values: chosen.values,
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
    });
    if (result?.created)
      return {
        note: startedNote(chosen.flow, chosen.values, result.companionConnected !== false),
        job: result.job,
      };
    if (result?.reason === 'duplicate')
      return {
        note: `Der Ablauf „${chosen.flow.name}“ für diesen Fall läuft bereits oder ist gerade gelaufen; ich starte ihn nicht noch einmal.`,
        job: result.job,
      };
    return none;
  } catch (error) {
    logger?.warn?.(`Companion job not queued: ${error.message}`);
    return none;
  }
}

module.exports = {
  INSTRUCTION,
  schema,
  companionCaseJobsEnabled,
  caseReferences,
  caseDocumentNames,
  chosenRun,
  startedNote,
  requestCompanionRun,
};
