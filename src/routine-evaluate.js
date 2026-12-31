'use strict';

/**
 * Evaluation of a routine run: once the companion job of a run ends, the result files on the
 * run's case become tables (the same path as a table uploaded in chat), one read-only query groups
 * their rows by reason, and the owner gets one short digest with the groups as a table. Nothing is
 * opened, assigned or changed: the digest only proposes.
 */

const { notifyOwner, ownerMeta } = require('./routine-run');

// The query the analysis is asked for, after the routine's own question.
const GROUPING =
  'Gib genau eine Abfrage zurück: je Grund eine Zeile mit den Spalten grund, anzahl ' +
  '(eindeutige Kennungen), dubletten (Kennungen, die mehrfach vorkommen) und beispiele ' +
  '(bis zu 3 Kennungen, kommagetrennt), absteigend nach anzahl.';
const STORE_QUESTION = 'Ergebnis der Routine ablegen';
const MAX_GROUPS = 12;
const MAX_DIGEST_WORDS = 120;

const FAILED = {
  failed: (r, w) =>
    `Die Routine „${r.title}“ für ${w}: Der Ablauf ist ohne Ergebnis beendet worden. Ich werte diesmal nichts aus.`,
  expired: (r, w) =>
    `Die Routine „${r.title}“ für ${w}: Der Companion hat den Ablauf nicht rechtzeitig übernommen. Ich werte diesmal nichts aus.`,
  no_result: (r, w) =>
    `Die Routine „${r.title}“ für ${w}: Der Ablauf lieferte keine auswertbare Tabelle.`,
  not_evaluated: (r, w) =>
    `Die Routine „${r.title}“ für ${w}: Die Tabelle liegt im Fall, die Auswertung ist aber gescheitert. Frag mich im Fall danach, dann versuche ich es dort.`,
};

// The run's result files as documents of its case, only those the companion delivered.
async function resultDocuments(broker, routine, event) {
  const store = broker.getLocalService?.('workbench')?.store;
  if (!store?.listEvidence) return [];
  const accepted = new Set(
    (event.files || []).filter((file) => file.accepted).map((file) => file.name)
  );
  if (!accepted.size) return [];
  const evidence = await store.listEvidence({ tenantId: routine.tenantId, caseId: event.caseId });
  return evidence
    .map((entry) => entry.extracts?.document)
    .filter((document) => document?.text && accepted.has(document.name))
    .map((document) => ({ name: document.name, text: document.text }));
}

// The result tables, stored through the dataset path a chat upload takes.
async function resultTables(broker, routine, event, documents) {
  const stored = await broker.call(
    'dataset.turn',
    {
      question: STORE_QUESTION,
      documents,
      conversationId: `routine:${routine._id}:${event.window}`.slice(0, 200),
      channel: 'api',
    },
    { meta: ownerMeta(routine) }
  );
  return (stored?.datasetIds || []).slice(0, 6);
}

function number(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

// The grouping rows, read by column meaning: first text column the reason, then the counts.
function groupsFrom(part) {
  const rows = Array.isArray(part?.rows) ? part.rows : [];
  if (!rows.length) return [];
  const columns = part.columns?.length ? part.columns : Object.keys(rows[0]);
  const find = (pattern, fallback) => columns.find((column) => pattern.test(column)) || fallback;
  const reason = find(/grund|reason|ursache/iu, columns[0]);
  const count = find(
    /anzahl|count/iu,
    columns.find((c) => typeof rows[0][c] === 'number')
  );
  const duplicates = find(/dublette|duplicate/iu, null);
  const examples = find(/beispiel|example/iu, null);
  return rows.slice(0, MAX_GROUPS).map((row) => ({
    reason: String(row[reason] ?? '').slice(0, 120) || 'ohne Angabe',
    count: number(row[count]),
    duplicates: duplicates ? number(row[duplicates]) : 0,
    examples: examples ? String(row[examples] ?? '').slice(0, 120) : '',
  }));
}

function cell(value) {
  return String(value).replaceAll('|', '/').replaceAll('\n', ' ');
}

/** The owner's digest: one short paragraph, then the groups as a table. */
function digestText(routine, window, groups) {
  const total = groups.reduce((sum, group) => sum + group.count, 0);
  const duplicates = groups.reduce((sum, group) => sum + group.duplicates, 0);
  const lead = [
    `Routine „${routine.title}“ für ${window}: ${total} Einträge in ${groups.length} ${
      groups.length === 1 ? 'Gruppe' : 'Gruppen'
    }.`,
    duplicates ? `${duplicates} Kennungen kamen mehrfach vor und sind einmal gezählt.` : '',
    groups[0] ? `Größte Gruppe: ${groups[0].reason} (${groups[0].count}).` : '',
    'Die Tabelle liegt im Fall der Routine; sag dort „zeig Gruppe …“, dann gehe ich sie mit dir durch.',
  ]
    .filter(Boolean)
    .join(' ');
  const words = lead.split(/\s+/u);
  const paragraph =
    words.length > MAX_DIGEST_WORDS ? `${words.slice(0, MAX_DIGEST_WORDS).join(' ')} …` : lead;
  const table = [
    '| Grund | Anzahl | Beispiele |',
    '| --- | ---: | --- |',
    ...groups.map(
      (group) => `| ${cell(group.reason)} | ${group.count} | ${cell(group.examples || '–')} |`
    ),
  ];
  return `${paragraph}\n\n${table.join('\n')}`;
}

/**
 * Evaluates the run a closed companion job belongs to. Returns
 * { evaluation: 'digest' | 'failed' | 'no_result' | 'not_evaluated', groups?, datasetIds? }.
 */
async function evaluateRun(broker, routine, event, logger) {
  const window = event.window;
  const tell = (reason, text) =>
    notifyOwner(broker, routine, {
      text: text || FAILED[reason](routine, window),
      dedupKey: `routine:${routine._id}:${window}:${reason}`,
      kind: reason === 'digest' ? 'routine_digest' : 'routine_notice',
      logger,
    });
  if (event.status !== 'done') {
    const reason = event.status === 'expired' ? 'expired' : 'failed';
    return { evaluation: 'failed', reason, notified: await tell(reason) };
  }
  let ids = [];
  try {
    const documents = await resultDocuments(broker, routine, event);
    if (documents.length) ids = await resultTables(broker, routine, event, documents);
  } catch (error) {
    logger?.warn?.(`Routine result not stored as table: ${error.message}`);
  }
  if (!ids.length) return { evaluation: 'no_result', notified: await tell('no_result') };
  let groups;
  try {
    const result = await broker.call(
      'dataset.analyze',
      {
        ids,
        question: `${routine.evaluation.question}\n\n${GROUPING}`.slice(-2000),
        phrase: false,
      },
      { meta: ownerMeta(routine) }
    );
    groups = groupsFrom(result?.parts?.[0]);
  } catch (error) {
    logger?.warn?.(`Routine evaluation failed: ${error.message}`);
  }
  if (!groups?.length)
    return {
      evaluation: 'not_evaluated',
      datasetIds: ids,
      notified: await tell('not_evaluated'),
    };
  return {
    evaluation: 'digest',
    datasetIds: ids,
    groups: groups.map(({ reason, count, duplicates }) => ({ reason, count, duplicates })),
    notified: await tell('digest', digestText(routine, window, groups)),
  };
}

module.exports = { GROUPING, groupsFrom, digestText, evaluateRun };
