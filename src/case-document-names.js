'use strict';

// The names of the organisations a case's documents name, read from their structure, not from
// their wording: the disclosure review of a reply gets them even when the understanding missed
// one (gate G3 T4: a supplier listed only in a contract register reached the letter).
//
// 1. Identifier shape: a cell with a 13-digit identifier ("Name (9900000000003)", or the
//    identifier in one column and the name in another column of the same row) names that
//    organisation. EDIFACT interchange addressees are identifiers of the same shape.
// 2. Column by overlap: a table column with at least one value naming an organisation already
//    known (by 1, the recipient or the own organisation) names an organisation in every value.
//    A "<number> - <name>" value names the organisation after the separator.
// No header words and no word lists: which column names organisations follows from its values.

const { parseDatasetText } = require('./dataset-input');

const IDENTIFIER = /^\d{13}$/u;
const DIGITS = /^\d+$/u;

const folded = (value) =>
  String(value ?? '')
    .trim()
    .toLocaleLowerCase('de');

// A cell's name and identifier, as far as its format shows them: "<name> (<13 digits>)", a bare
// identifier, or "<number> - <name>" (the name after the separator).
function cellName(value) {
  const text = String(value ?? '').trim();
  const open = text.lastIndexOf('(');
  if (text.endsWith(')') && open > 0 && IDENTIFIER.test(text.slice(open + 1, -1)))
    return { name: text.slice(0, open).trim(), identifier: text.slice(open + 1, -1) };
  if (IDENTIFIER.test(text)) return { name: '', identifier: text };
  for (const separator of [' - ', ' – ']) {
    const at = text.indexOf(separator);
    if (at > 0 && DIGITS.test(text.slice(0, at).trim()))
      return { name: text.slice(at + separator.length).trim(), identifier: '' };
  }
  return { name: text, identifier: '' };
}

// The same organisation: equal names, or one name contained in the other where the shorter has
// at least five characters (a legal form or a short name around the same name).
function sameName(a, b) {
  const x = folded(a);
  const y = folded(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [shorter, longer] = x.length <= y.length ? [x, y] : [y, x];
  return shorter.length >= 5 && longer.includes(shorter);
}

// A value with letters: a name can be in it (a date, amount or flag cannot).
const lettered = (value) => /\p{L}{2}/u.test(String(value ?? ''));

function tablesOf(documents) {
  return (documents || []).flatMap((doc) => {
    if (typeof doc?.text !== 'string' || !doc.text.trim()) return [];
    try {
      return parseDatasetText(doc.text, doc.name || 'Tabelle');
    } catch {
      return [];
    }
  });
}

const columnsOf = (table) => (table.profile?.columns || []).map((column) => column.name);

// 1a. Cells carrying a name with its identifier.
function namedIdentifiers(table, add) {
  for (const row of table.rows || [])
    for (const column of columnsOf(table)) {
      const cell = cellName(row[column]);
      if (cell.identifier && cell.name) add(cell.name, cell.identifier);
    }
}

// The one column whose values go with the identifiers one to one (a status or date column repeats
// across identifiers), or none.
function nameColumn(table, idColumn, pairs) {
  const ids = new Set(pairs.map(([id]) => id));
  const matches = columnsOf(table).filter((column) => {
    if (column === idColumn) return false;
    const values = pairs.map(([, row]) => cellName(row[column]).name);
    if (!values.every(lettered)) return false;
    const byId = new Map();
    const consistent = pairs.every(([id], index) => {
      const seen = byId.get(id);
      byId.set(id, values[index]);
      return seen === undefined || folded(seen) === folded(values[index]);
    });
    return consistent && new Set(values.map(folded)).size === ids.size;
  });
  return matches.length === 1 ? matches[0] : null;
}

// 1b. An identifier column names, in each row, the organisation of the column that goes with it.
function pairedIdentifiers(table, add) {
  for (const idColumn of columnsOf(table)) {
    const pairs = (table.rows || [])
      .map((row) => [String(row[idColumn] ?? '').trim(), row])
      .filter(([id]) => IDENTIFIER.test(id));
    if (!pairs.length) continue;
    const column = nameColumn(table, idColumn, pairs);
    if (column) for (const [id, row] of pairs) add(cellName(row[column]).name, id);
  }
}

// 2. A column with one value naming a known organisation names one in every value.
function overlappingColumns(table, add, { knownNames, knownIds, ownIds, ownNames }) {
  for (const column of columnsOf(table)) {
    const cells = (table.rows || []).map((row) => cellName(row[column]));
    const known = cells.some(
      (cell) =>
        (cell.identifier && knownIds.has(cell.identifier)) ||
        (lettered(cell.name) && knownNames().some((name) => sameName(cell.name, name)))
    );
    if (!known) continue;
    for (const cell of cells) {
      const own =
        (cell.identifier && ownIds.has(cell.identifier)) ||
        ownNames.some((name) => sameName(cell.name, name));
      add(cell.name, own ? [...ownIds][0] || '' : cell.identifier);
    }
  }
}

/**
 * Reads the organisations the documents name.
 * @param {Array<{name?: string, text: string}>} documents
 * @param {{ recipient?: string, own?: { identifiers?: string[], names?: string[] },
 *   identifiers?: string[] }} known - recipient, own organisation and identifiers already read
 *   (e.g. EDIFACT addressees)
 * @returns {{ names: string[], ownNames: string[] }} the organisations named and, among them,
 *   those carrying an own identifier
 */
function readDocumentNames(documents, known = {}) {
  const ownIds = new Set((known.own?.identifiers || []).map(String));
  const names = new Map();
  const ownNames = new Map();
  const add = (name, identifier = '') => {
    if (!lettered(name)) return;
    const target = identifier && ownIds.has(identifier) ? ownNames : names;
    if (!target.has(folded(name))) target.set(folded(name), name);
  };
  const tables = tablesOf(documents);
  for (const table of tables) {
    namedIdentifiers(table, add);
    pairedIdentifiers(table, add);
  }
  const context = {
    knownNames: () => [
      ...names.values(),
      ...ownNames.values(),
      ...(known.own?.names || []),
      ...(known.recipient ? [known.recipient] : []),
    ],
    knownIds: new Set([...ownIds, ...(known.identifiers || []).map(String)]),
    ownIds,
    ownNames: known.own?.names || [],
  };
  for (const table of tables) overlappingColumns(table, add, context);
  return { names: [...names.values()], ownNames: [...ownNames.values()] };
}

module.exports = { readDocumentNames, cellName, sameName };
