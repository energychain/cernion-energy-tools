'use strict';

// Integration contracts (RFP IR-002): for an integration, the contract names the leading system,
// the data objects with their fields, the allowed read direction, the allowed write direction,
// the behaviour on failure and the responsible role. A contract with a gap or a contradiction is
// not accepted, and a datasource that carries a contract is read and written only within it:
// fields outside the object are dropped, other objects and other directions are refused with a
// classified error before any call to the source, and every row names the system it came from.

const { MoleculerClientError } = require('moleculer').Errors;

const READ_DIRECTION = 'source_to_cet';
const WRITE_DIRECTION = 'cet_to_source';
const WRITE_MODES = new Set(['disabled', 'enabled']);
const READ_METHODS = new Set(['GET', 'HEAD']);

const ERRORS = {
  INTEGRATION_CONTRACT_INVALID: 422,
  INTEGRATION_CONTRACT_MISSING: 409,
  INTEGRATION_OBJECT_NOT_APPROVED: 403,
  INTEGRATION_DIRECTION_DENIED: 403,
  INTEGRATION_WRITE_DISABLED: 409,
  INTEGRATION_WRITE_UNSUPPORTED: 501,
};

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const list = (value) => (Array.isArray(value) ? value : []);

function objectProblems(objects, names) {
  const problems = [];
  if (!objects.length) problems.push('Es ist kein Datenobjekt vereinbart.');
  for (const object of objects) {
    const name = text(object?.name);
    if (!name) problems.push('Ein Datenobjekt hat keinen Namen.');
    else if (names.has(name)) problems.push(`Das Datenobjekt ${name} ist doppelt vereinbart.`);
    names.add(name);
    const fields = list(object?.fields).map(text);
    if (!fields.length || fields.some((field) => !field))
      problems.push(`Für das Datenobjekt ${name || '(ohne Namen)'} sind keine Felder vereinbart.`);
  }
  return problems;
}

function readProblems(read, names) {
  const problems = [];
  if (read.direction !== READ_DIRECTION && read.direction !== 'none')
    problems.push(`Die Leserichtung muss ${READ_DIRECTION} oder none sein.`);
  const readObjects = list(read.objects).map(text);
  if (read.direction === READ_DIRECTION && !readObjects.length)
    problems.push('Die Leserichtung nennt kein Datenobjekt.');
  if (read.direction === 'none' && readObjects.length)
    problems.push('Die Leserichtung ist none, nennt aber Datenobjekte.');
  for (const name of readObjects)
    if (!names.has(name)) problems.push(`Lesen von ${name}: kein vereinbartes Datenobjekt.`);
  return problems;
}

function writeProblems(write, leadingSystem, names) {
  const problems = [];
  if (!WRITE_MODES.has(write.mode))
    problems.push('Der Schreibmodus muss disabled oder enabled sein.');
  if (write.direction !== undefined && write.direction !== WRITE_DIRECTION)
    problems.push(`Die Schreibrichtung kann nur ${WRITE_DIRECTION} sein.`);
  const writeObjects = list(write.objects).map(text);
  if (write.mode === 'disabled' && writeObjects.length)
    problems.push('Schreiben ist deaktiviert, nennt aber Datenobjekte.');
  if (write.mode === 'enabled' && !writeObjects.length)
    problems.push('Schreiben ist aktiviert, nennt aber kein Datenobjekt.');
  if (write.mode === 'enabled' && text(leadingSystem).toUpperCase() === 'CET')
    problems.push('CET ist führend; ein Schreibweg in das Quellsystem widerspricht dem.');
  for (const name of writeObjects)
    if (!names.has(name)) problems.push(`Schreiben von ${name}: kein vereinbartes Datenobjekt.`);
  return problems;
}

// Why a contract cannot be activated; empty when it can.
function contractProblems(contract) {
  if (!contract || typeof contract !== 'object' || Array.isArray(contract))
    return ['Der Integrationsvertrag fehlt.'];
  const problems = [];
  if (!text(contract.leadingSystem)) problems.push('Das führende System fehlt.');
  if (!text(contract.responsibleRole)) problems.push('Die verantwortliche Rolle fehlt.');
  const names = new Set();
  // Arguments run in order: the objects fill `names` before the read and write paths use them.
  problems.push(
    ...objectProblems(list(contract.objects), names),
    ...readProblems(contract.read || {}, names),
    ...writeProblems(contract.write || {}, contract.leadingSystem, names)
  );
  const failure = contract.errorBehaviour || {};
  if (!text(failure.onFailure)) problems.push('Das Fehlerverhalten fehlt.');
  if (!text(failure.escalation)) problems.push('Der Eskalationsweg im Fehlerfall fehlt.');
  return problems;
}

// The stored form: normalised, with its version; an invalid contract is refused, never stored
// inactive and silently skipped.
function activateContract(contract, previous, at = new Date().toISOString()) {
  const problems = contractProblems(contract);
  if (problems.length)
    throw contractError('INTEGRATION_CONTRACT_INVALID', problems.join(' '), { problems });
  return {
    leadingSystem: text(contract.leadingSystem),
    responsibleRole: text(contract.responsibleRole),
    objects: list(contract.objects).map((object) => ({
      name: text(object.name),
      fields: [...new Set(list(object.fields).map(text))],
    })),
    read: {
      direction: contract.read.direction,
      objects: list(contract.read.objects).map(text),
    },
    write: {
      mode: contract.write.mode,
      direction: WRITE_DIRECTION,
      objects: list(contract.write.objects).map(text),
    },
    errorBehaviour: {
      onFailure: text(contract.errorBehaviour.onFailure),
      retry: text(contract.errorBehaviour.retry),
      escalation: text(contract.errorBehaviour.escalation),
    },
    version: (Number(previous?.version) || 0) + 1,
    activatedAt: at,
  };
}

function contractError(code, message, data = {}) {
  return new MoleculerClientError(message, ERRORS[code] || 400, code, data);
}

// What a refusal tells the caller: the contract, the role and the way to retry or escalate.
function refusal(contract, code, message, extra = {}) {
  return contractError(code, message, {
    leadingSystem: contract.leadingSystem,
    contractVersion: contract.version,
    responsibleRole: contract.responsibleRole,
    retry: contract.errorBehaviour?.retry || '',
    escalation: contract.errorBehaviour?.escalation || '',
    ...extra,
  });
}

function objectOf(contract, requested, allowed) {
  const name = text(requested) || (allowed.length === 1 ? allowed[0] : '');
  return { name, object: contract.objects.find((object) => object.name === name) };
}

// Checks a read before the source is called; returns the object it covers.
function checkRead(contract, { object: requested, method } = {}) {
  if (contract.read.direction !== READ_DIRECTION)
    throw refusal(
      contract,
      'INTEGRATION_DIRECTION_DENIED',
      'Lesen ist für diese Integration nicht vereinbart.'
    );
  if (method && !READ_METHODS.has(String(method).toUpperCase()))
    throw refusal(
      contract,
      'INTEGRATION_DIRECTION_DENIED',
      `Ein Lesezugriff darf das Quellsystem nicht mit ${String(method).toUpperCase()} aufrufen.`,
      { method: String(method).toUpperCase() }
    );
  const { name, object } = objectOf(contract, requested, contract.read.objects);
  if (!object || !contract.read.objects.includes(name))
    throw refusal(
      contract,
      'INTEGRATION_OBJECT_NOT_APPROVED',
      `Das Datenobjekt ${name || '(nicht genannt)'} ist für das Lesen nicht vereinbart.`,
      { object: name || null }
    );
  return object;
}

// Only the agreed fields leave the read, each row labelled with its source.
function contractRows(contract, object, rows) {
  const fields = new Set(object.fields);
  const dropped = new Set();
  const out = list(rows).map((row) => {
    const kept = {};
    for (const [key, value] of Object.entries(row || {}))
      if (fields.has(key)) kept[key] = value;
      else dropped.add(key);
    return {
      ...kept,
      _provenance: {
        leadingSystem: contract.leadingSystem,
        object: object.name,
        contractVersion: contract.version,
      },
    };
  });
  return { rows: out, droppedFields: [...dropped].sort((a, b) => a.localeCompare(b)) };
}

// Checks a write before the source is called.
function checkWrite(contract, { object: requested } = {}) {
  if (!contract)
    throw contractError(
      'INTEGRATION_CONTRACT_MISSING',
      'Ohne Integrationsvertrag schreibt CET in kein Quellsystem.'
    );
  if (contract.write.mode !== 'enabled')
    throw refusal(
      contract,
      'INTEGRATION_WRITE_DISABLED',
      'Der Schreibweg dieser Integration ist deaktiviert; es wurde nichts geändert.',
      { object: text(requested) || null }
    );
  const { name, object } = objectOf(contract, requested, contract.write.objects);
  if (!object || !contract.write.objects.includes(name))
    throw refusal(
      contract,
      'INTEGRATION_OBJECT_NOT_APPROVED',
      `Das Datenobjekt ${name || '(nicht genannt)'} ist für das Schreiben nicht vereinbart; es wurde nichts geändert.`,
      { object: name || null }
    );
  return object;
}

// The machine-readable export: the six contract features of every contracted datasource.
function exportContracts(sources) {
  return list(sources)
    .filter((source) => source?.integrationContract)
    .map((source) => ({
      sourceId: source.id,
      name: source.name,
      connectorType: source.connectorType,
      ...source.integrationContract,
    }));
}

module.exports = {
  ERRORS,
  READ_DIRECTION,
  WRITE_DIRECTION,
  activateContract,
  checkRead,
  checkWrite,
  contractError,
  contractProblems,
  contractRows,
  exportContracts,
};
