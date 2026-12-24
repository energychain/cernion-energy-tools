'use strict';

// A source that fails inside a turn (RFP NFR-003) is named in the answer with a reference, so the
// person knows the answer rests on fewer sources and support finds the failure in the log. The
// note names the source and the kind of failure only, never request content.

const { randomUUID } = require('node:crypto');

const LABELS = {
  'knowledge-rag': 'Wissensbasis',
  'knowledge-rag-federated': 'verbundene Wissensbasis',
  'knowledge-gateway': 'Unternehmenswissen',
  datapoint: 'Datenpunkte',
  'object-store': 'Ablage',
  'willi-mako': 'Marktkommunikationswissen',
  'analysis-planner': 'Analyseplanung',
  'capability-read': 'Fachsystem-Abfrage',
  pipeline: 'Quellensuche',
  skills: 'Arbeitsanleitungen',
  // Sources of CET's own records (src/workbench-self-knowledge.js).
  cases: 'Fälle',
  'tenant-memory': 'Tenant-Gedächtnis',
  documents: 'Dokumente',
  datasets: 'Datensätze',
  'knowledge-register': 'Wissensbedarfe',
  'self-improvement': 'Selbst erkannte Fehler',
  // Stored material of the conversation core (src/workbench-conversation-core.js).
  'stored-material': 'Abgelegtes Material',
};
// A source without a label is named generically: the answer never shows an internal identifier.
const UNNAMED = 'eine weitere Quelle';
const sourceLabel = (name) => (Object.hasOwn(LABELS, name) ? LABELS[name] : UNNAMED);
const FAULTS = new Set(['timeout', 'unavailable']);

function sourceFaults(sources = []) {
  const seen = new Set();
  return (Array.isArray(sources) ? sources : [])
    .filter((entry) => FAULTS.has(entry?.status))
    .map((entry) => ({
      name: String(entry.name || entry.source || 'Quelle'),
      status: entry.status,
    }))
    .filter((entry) => !seen.has(entry.name) && seen.add(entry.name));
}

// The reference of a turn: the request id when it has a safe format, else a new one.
const correlationReference = (requestId) =>
  /^[A-Za-z0-9._-]{8,80}$/u.test(String(requestId || '')) ? String(requestId) : randomUUID();

function sourceFaultNote(sources, { requestId } = {}) {
  const faults = sourceFaults(sources);
  if (!faults.length) return null;
  const correlationId = correlationReference(requestId);
  const named = faults.map(
    (row) =>
      `${sourceLabel(row.name)} (${row.status === 'timeout' ? 'Zeitbudget überschritten' : 'nicht erreichbar'})`
  );
  return {
    correlationId,
    faults,
    text:
      `Hinweis: In diesem Schritt war ${named.join(', ')} nicht nutzbar; die Antwort stützt sich ` +
      `nur auf die übrigen Quellen. Fall und Angaben bleiben erhalten – bitte die Nachricht später ` +
      `erneut senden, wenn diese Quelle gebraucht wird (Referenz ${correlationId}).`,
  };
}

module.exports = {
  FAULTS,
  LABELS,
  correlationReference,
  sourceFaults,
  sourceFaultNote,
  sourceLabel,
};
