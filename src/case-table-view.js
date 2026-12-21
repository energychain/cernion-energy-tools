'use strict';

/**
 * An attached table as evidence with its rows. The digest of a large table names totals and a few
 * quotes; an order that reconciles another document with the table needs the rows themselves (T5
 * validation 2026-12-21: a risk list could not be checked against a deployment plan of 260 rows).
 *
 * The view is made by format only, without a model and without choosing rows by wording: repeated
 * values are written once as groups, every row keeps its number and its remaining cells. A table
 * that does not fit even so is given as counts and sums per value, and says so.
 */

const { parseDatasetText } = require('./dataset-input');

// Below the per-document cap of the answer evidence (WHOLE_CHARS), with room for the heading.
const VIEW_CHARS = 10500;
// The overview of a larger table stands next to the document's digest within the same cap.
const OVERVIEW_CHARS = 6000;
// More rows than this cannot fit VIEW_CHARS in any form.
const MAX_LISTED_ROWS = 2000;
const MAX_OVERVIEW_VALUES = 40;
const MAX_GROUP_COLUMNS = 2;

const cell = (value) => {
  if (value == null) return '–';
  if (typeof value === 'number') return String(value).replace('.', ',');
  return String(value).replace(/\s+/gu, ' ').trim();
};
const rounded = (value) => cell(Math.round(value * 100) / 100);

function groupBy(entries, column) {
  const groups = new Map();
  for (const entry of entries) {
    const key = cell(entry.row[column]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  return groups;
}

// What each column holds: one value throughout, a running key (whole numbers that never fall, such
// as a week or a position: a sum of them says nothing), measured numbers, or text.
function describeColumns(entries) {
  return Object.keys(entries[0].row).map((name) => {
    const values = entries.map((entry) => entry.row[name]);
    const numeric = values.every((value) => value == null || typeof value === 'number');
    const running =
      numeric &&
      values.every(
        (value, index) => Number.isInteger(value) && (index === 0 || value >= values[index - 1])
      );
    return { name, numeric, running, distinct: new Set(values.map(cell)).size };
  });
}

function figures(entries, columns) {
  const parts = [`${entries.length} Zeile(n)`];
  for (const { name, running } of columns.filter((column) => column.numeric)) {
    const values = entries.map((entry) => entry.row[name]).filter((value) => value != null);
    if (!values.length) continue;
    const low = values.reduce((a, b) => Math.min(a, b));
    const high = values.reduce((a, b) => Math.max(a, b));
    const range = low === high ? cell(low) : `${cell(low)} bis ${cell(high)}`;
    const sum = running ? '' : `, Summe ${rounded(values.reduce((a, b) => a + b, 0))}`;
    parts.push(`${name} ${range}${sum}`);
  }
  return parts.join('; ');
}

function renderRows(entries, columns) {
  return entries
    .map(({ row, number }) => {
      const cells = columns.map(({ name }) => cell(row[name])).join(' | ');
      return `Z${number}: ${cells}`;
    })
    .join('; ');
}

// All rows, nested by the given columns; the figures stand at the outermost group.
function renderGroups(entries, groupColumns, columns, depth = 0) {
  if (!groupColumns.length) return [renderRows(entries, columns)];
  const [column, ...rest] = groupColumns;
  const lines = [];
  for (const [value, members] of groupBy(entries, column.name)) {
    const indent = '  '.repeat(depth);
    const total = depth === 0 ? ` (${figures(members, columns)})` : '';
    const inner = renderGroups(members, rest, columns, depth + 1);
    if (rest.length) lines.push(`${indent}- ${column.name} = ${value}${total}:`, ...inner);
    else lines.push(`${indent}- ${column.name} = ${value}${total}: ${inner[0]}`);
  }
  return lines;
}

// Every row, grouped in the way that needs the fewest characters.
function renderAllRows(entries, columns) {
  const repeated = columns
    .filter((column) => !column.numeric && column.distinct <= entries.length / 2)
    .sort((a, b) => a.distinct - b.distinct)
    .slice(0, MAX_GROUP_COLUMNS);
  let best = null;
  for (let depth = 0; depth <= repeated.length; depth += 1) {
    const groups = repeated.slice(0, depth);
    const rest = columns.filter((column) => !groups.includes(column));
    const legend = `Je Eintrag: Zeilennummer (Z, ohne Kopfzeile): ${rest.map(({ name }) => name).join(' | ')}`;
    const text = [legend, ...renderGroups(entries, groups, rest)].join('\n');
    if (!best || text.length < best.length) best = text;
  }
  return best;
}

// Counts and figures per value of every column whose values repeat, as far as they fit.
function renderOverview(entries, columns, limit) {
  const lines = [];
  let used = 0;
  const repeated = columns.filter(
    (column) => !column.numeric && column.distinct <= MAX_OVERVIEW_VALUES
  );
  for (const column of repeated) {
    const block = [`Nach ${column.name}:`];
    for (const [value, members] of groupBy(entries, column.name))
      block.push(`- ${value}: ${figures(members, columns)}`);
    const text = block.join('\n');
    if (used + text.length > limit) continue;
    used += text.length + 1;
    lines.push(text);
  }
  return lines.join('\n');
}

function tableParts(table) {
  // Total rows of the file are kept apart; the other rows keep their number in the file.
  const controls = table.controls || [];
  const excluded = new Set(controls.map((control) => control.index));
  const entries = [];
  let index = 0;
  for (const row of table.rows) {
    while (excluded.has(index)) index += 1;
    index += 1;
    entries.push({ row, number: index });
  }
  const described = describeColumns(entries);
  const constant = described.filter((column) => column.distinct === 1);
  const columns = described.filter((column) => column.distinct > 1);
  const sheet = table.explicitSheet ? `Blatt ${table.sheet}: ` : '';
  const heading = [
    `${sheet}${entries.length} Datenzeilen, Spalten: ${described.map(({ name }) => name).join(', ')}.`,
    `Gesamt: ${figures(entries, columns)}.`,
  ];
  if (constant.length)
    heading.push(`In allen Zeilen gleich: ${namedCells(constant, entries[0].row)}.`);
  for (const control of controls)
    heading.push(`Summenzeile Z${control.index + 1}: ${namedCells(described, control.row)}.`);
  return { entries, columns, heading: heading.join('\n') };
}

function namedCells(columns, row) {
  return columns.map(({ name }) => `${name} = ${cell(row[name])}`).join('; ');
}

// Lines of the file with a word the view does not carry: text around the table, an unread sheet,
// or a value whose written form was lost (leading zeros, very long numbers).
function linesNotCarried(text, view) {
  const tokens = (value) => String(value).match(/[\p{L}\p{N}]+/gu) || [];
  const carried = new Set(tokens(view));
  const kept = (token) => carried.has(token) || (/^\d{1,15}$/u.test(token) && !/^0\d/u.test(token));
  return String(text)
    .split(/\r?\n/u)
    .filter((line) => !tokens(line).every(kept));
}

// Every row and all other text of the file, or null when that does not fit.
function wholeView(document, parts, rows) {
  if (rows > MAX_LISTED_ROWS) return null;
  const listed = parts
    .map((part) => `${part.heading}\n${renderAllRows(part.entries, part.columns)}`)
    .join('\n\n');
  if (listed.length > VIEW_CHARS) return null;
  const others = linesNotCarried(document.text, listed);
  if (!others.length) return listed;
  const whole = `${listed}\n\nWeiterer Text der Datei:\n${others.join('\n')}`;
  return whole.length <= VIEW_CHARS ? whole : null;
}

function parseTables(document) {
  try {
    return parseDatasetText(document.text, document.name).filter((table) => table.rows?.length);
  } catch {
    // A damaged or oversized table keeps the ordinary document path.
    return [];
  }
}

/**
 * The view of a document that is a table, or null. `allRows`: every row and all other text of the
 * file is in the view, so no digest is needed beside it; otherwise it is the overview.
 */
function caseTableView(document) {
  const tables = parseTables(document);
  if (!tables.length) return null;
  const parts = tables.map(tableParts);
  const rows = parts.reduce((sum, part) => sum + part.entries.length, 0);
  const whole = wholeView(document, parts, rows);
  if (whole) return { rows, allRows: true, text: whole };
  const share = Math.floor(OVERVIEW_CHARS / parts.length);
  const overview = parts
    .map((part) =>
      [part.heading, renderOverview(part.entries, part.columns, share - part.heading.length)]
        .filter(Boolean)
        .join('\n')
    )
    .join('\n\n');
  return { rows, allRows: false, text: overview.slice(0, OVERVIEW_CHARS) };
}

module.exports = { caseTableView, VIEW_CHARS, OVERVIEW_CHARS };
