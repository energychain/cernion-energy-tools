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
// "<name> (<13 digits>)" and "<number> - <name>": formats of a cell, not meanings.
const NAMED_IDENTIFIER = /^(.+?)\s*\((\d{13})\)$/u;
const NUMBERED_NAME = /^\d+\s+[-–]\s+(.+)$/u;

const folded = (value) =>
  String(value ?? '')
    .trim()
    .toLocaleLowerCase('de');

// A cell's name and identifier, as far as its format shows them.
function cellName(value) {
  const text = String(value ?? '').trim();
  const named = NAMED_IDENTIFIER.exec(text);
  if (named) return { name: named[1].trim(), identifier: named[2] };
  if (IDENTIFIER.test(text)) return { name: '', identifier: text };
  const numbered = NUMBERED_NAME.exec(text);
  return { name: (numbered ? numbered[1] : text).trim(), identifier: '' };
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
    if (![...target.values()].some((kept) => folded(kept) === folded(name)))
      target.set(folded(name), name);
  };
  const tables = tablesOf(documents);
  // 1. Identifier shape.
  for (const table of tables) {
    const columns = (table.profile?.columns || []).map((column) => column.name);
    const idColumns = columns.filter((column) =>
      (table.rows || []).some((row) => IDENTIFIER.test(String(row[column] ?? '').trim()))
    );
    for (const row of table.rows || [])
      for (const column of columns) {
        const cell = cellName(row[column]);
        if (cell.identifier && cell.name) add(cell.name, cell.identifier);
      }
    // An identifier column names, in each row, the organisation of the one column whose values go
    // with the identifiers one to one (a status or date column repeats across identifiers).
    for (const idColumn of idColumns) {
      const pairs = (table.rows || [])
        .map((row) => [String(row[idColumn] ?? '').trim(), row])
        .filter(([id]) => IDENTIFIER.test(id));
      const ids = new Set(pairs.map(([id]) => id));
      const nameColumns = columns.filter((column) => {
        if (column === idColumn) return false;
        const values = pairs.map(([, row]) => cellName(row[column]).name);
        if (!values.every(lettered)) return false;
        const byId = new Map();
        for (const [index, [id]] of pairs.entries()) {
          if (byId.has(id) && folded(byId.get(id)) !== folded(values[index])) return false;
          byId.set(id, values[index]);
        }
        return new Set(values.map(folded)).size === ids.size;
      });
      if (nameColumns.length === 1)
        for (const [id, row] of pairs) add(cellName(row[nameColumns[0]]).name, id);
    }
  }
  // 2. Column by overlap with an organisation already known.
  const knownNames = () => [
    ...names.values(),
    ...ownNames.values(),
    ...(known.own?.names || []),
    ...(known.recipient ? [known.recipient] : []),
  ];
  const knownIds = new Set([...ownIds, ...(known.identifiers || []).map(String)]);
  for (const table of tables)
    for (const column of (table.profile?.columns || []).map((entry) => entry.name)) {
      const cells = (table.rows || []).map((row) => cellName(row[column]));
      const overlaps = cells.some(
        (cell) =>
          (cell.identifier && knownIds.has(cell.identifier)) ||
          (lettered(cell.name) && knownNames().some((name) => sameName(cell.name, name)))
      );
      if (!overlaps) continue;
      for (const cell of cells) {
        const own =
          (cell.identifier && ownIds.has(cell.identifier)) ||
          (known.own?.names || []).some((name) => sameName(cell.name, name));
        add(cell.name, own ? [...ownIds][0] || '' : cell.identifier);
      }
    }
  return { names: [...names.values()], ownNames: [...ownNames.values()] };
}

module.exports = { readDocumentNames, cellName, sameName };
