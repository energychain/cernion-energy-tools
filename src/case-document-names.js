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
//
// A date range in a row that names an organisation ("01.01.2026 - 30.09.2026") is that
// organisation's period: the case documents tie it to it (a contract register row).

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

// The sheets of an extracted workbook ("Sheet: <name>" and its comma-separated rows, as the file
// channel writes it), each with its text.
const SHEET = 'Sheet: ';
function sheetsOf(text) {
  if (!text.startsWith(SHEET)) return [text];
  return text
    .split(`\n\n${SHEET}`)
    .map((part, index) => (index ? SHEET + part : part))
    .filter((part) => part.trim());
}

// A sheet too small for a dataset (its header and a single row) is still a table of the case: a
// contract register with one contract names its parties in that row.
function smallSheet(text) {
  const { parseRecords, parseCsvLine } = require('./csv-text');
  const body = text.slice(text.indexOf('\n') + 1);
  const [header, ...rows] = parseRecords(body)
    .filter((line) => line.trim())
    .map((line) => parseCsvLine(line, ','));
  if (!header || header.length < 2 || !rows.length) return [];
  if (rows.some((row) => row.length !== header.length)) return [];
  return [
    {
      rows: rows.map((row) => Object.fromEntries(header.map((name, i) => [name, row[i]]))),
      profile: { columns: header.map((name) => ({ name })) },
    },
  ];
}

function tablesOf(documents) {
  return (documents || []).flatMap((doc) => {
    if (typeof doc?.text !== 'string' || !doc.text.trim()) return [];
    return sheetsOf(doc.text.trim()).flatMap((text) => {
      try {
        const tables = parseDatasetText(text, doc.name || 'Tabelle');
        return tables.length || !text.startsWith(SHEET) ? tables : smallSheet(text);
      } catch {
        return [];
      }
    });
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

// The calendar month names of the locale, folded: the format of a written date, not a word list.
const MONTHS = Array.from({ length: 12 }, (_, month) =>
  new Intl.DateTimeFormat('de', { month: 'long', timeZone: 'UTC' })
    .format(new Date(Date.UTC(2000, month, 1)))
    .toLocaleLowerCase('de')
);

const pad = (value) => String(value).padStart(2, '0');

// A day, month and year read as one calendar date (yyyy-mm-dd), or '' where they are none.
function dateKey(day, month, year) {
  const d = Number(day);
  const m = DIGITS.test(month) ? Number(month) : MONTHS.indexOf(month) + 1;
  const y = Number(year);
  if (!(d >= 1 && d <= 31 && m >= 1 && m <= 12 && y >= 1900 && y <= 2999)) return '';
  return `${y}-${pad(m)}-${pad(d)}`;
}

// Three tokens as a date: day, month (number or name), year; or year, month, day.
function tokenDate(a, b, c) {
  if (b === undefined || c === undefined) return '';
  if (/^\d{1,2}$/u.test(a) && /^\d{4}$/u.test(c)) return dateKey(a, b, c);
  if (/^\d{4}$/u.test(a) && /^\d{1,2}$/u.test(b) && /^\d{1,2}$/u.test(c)) return dateKey(c, b, a);
  return '';
}

/**
 * The calendar dates a text writes, in any of its formats: "1.1.2026", "01.01.2026",
 * "1. Januar 2026", "2026-01-01". Read from its tokens, never from its wording.
 * @param {string} text
 * @returns {Set<string>} the dates as yyyy-mm-dd
 */
function datesIn(text) {
  const tokens =
    String(text ?? '')
      .toLocaleLowerCase('de')
      .match(/[\p{L}\p{N}]+/gu) || [];
  const dates = new Set();
  tokens.forEach((token, index) => {
    const key = tokenDate(token, tokens[index + 1], tokens[index + 2]);
    if (key) dates.add(key);
  });
  return dates;
}

// A cell holding one date range "<date> - <date>": its start and end, or null.
function cellRange(value) {
  const text = String(value ?? '').trim();
  for (const separator of [' - ', ' – ', ' bis ']) {
    const at = text.indexOf(separator);
    if (at <= 0) continue;
    const [from] = [...datesIn(text.slice(0, at))];
    const [to] = [...datesIn(text.slice(at + separator.length))];
    if (from && to && from <= to) return { from, to };
  }
  return null;
}

// The date ranges of a row, for each organisation the row names.
function periodsOfRow(cells, organisations) {
  const named = organisations.filter((name) =>
    cells.some((cell) => lettered(cell) && sameName(cellName(cell).name, name))
  );
  const ranges = named.length ? cells.map(cellRange).filter(Boolean) : [];
  return named.flatMap((name) => ranges.map((range) => ({ name, ...range })));
}

// The date ranges of every row that names an organisation read from the documents.
function rowPeriods(tables, organisations) {
  const periods = new Map();
  for (const table of tables)
    for (const row of table.rows || [])
      for (const period of periodsOfRow(
        columnsOf(table).map((column) => row[column]),
        organisations
      ))
        periods.set(`${period.name}|${period.from}|${period.to}`, period);
  return [...periods.values()];
}

/**
 * Reads the organisations the documents name.
 * @param {Array<{name?: string, text: string}>} documents
 * @param {{ recipient?: string, own?: { identifiers?: string[], names?: string[] },
 *   identifiers?: string[] }} known - recipient, own organisation and identifiers already read
 *   (e.g. EDIFACT addressees)
 * @returns {{ names: string[], ownNames: string[], periods: Array<{name: string, from: string,
 *   to: string}> }} the organisations named, among them those carrying an own identifier, and the
 *   date ranges of the rows naming one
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
  return {
    names: [...names.values()],
    ownNames: [...ownNames.values()],
    periods: rowPeriods(tables, [...names.values(), ...ownNames.values()]),
  };
}

module.exports = { readDocumentNames, cellName, sameName, datesIn };
