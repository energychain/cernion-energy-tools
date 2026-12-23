'use strict';

/**
 * Declarative conditions over case facts, used by the generic case engines.
 *
 * A package describes when a checklist item is done, when a rule applies or when a case is handed
 * over as data, not as code. A condition is `true`, the string `'always'`, or an object with exactly
 * one operator key. Operands that name a value are dotted paths into the scope (`facts`, derived
 * values, `$context.*`, `$params.*`). Numeric operands may also be `{ param: name }` or `{ ref: path }`.
 *
 *   known, isTrue, isFalse, nonEmpty, isDate   path
 *   all, any                                   [condition, …]
 *   not                                        condition
 *   eq, ne                                     [path, literal]
 *   gt, gte, lt, lte                           [path, number | {param} | {ref}]
 *   includes                                   [path, literal]       (array contains)
 *   includesAny                                [path, [literal, …]]
 *   dateGte, dateLte                           [path, 'YYYY-MM-DD']
 *   some                                       [path, condition]     (condition per array element)
 *   finding                                    rule id               (a rule finding exists)
 *
 * The evaluation is deterministic and side-effect free. Unknown operators throw, so a package with
 * a typo fails its contract test instead of silently never matching.
 */

const OPERATORS = Object.freeze([
  'known',
  'isTrue',
  'isFalse',
  'nonEmpty',
  'isDate',
  'all',
  'any',
  'not',
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'includes',
  'includesAny',
  'dateGte',
  'dateLte',
  'some',
  'finding',
]);

const DAY_RE = /^\d{4}-\d{2}-\d{2}/;

function parseDate(value) {
  if (typeof value !== 'string' || !DAY_RE.test(value)) return null;
  const date = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function resolve(scope, path) {
  if (typeof path !== 'string' || !path) return undefined;
  let value = scope;
  for (const part of path.split('.')) {
    if (value === null || value === undefined) return undefined;
    value = value[part];
  }
  return value;
}

function operand(scope, value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (typeof value.param === 'string') return resolve(scope, `$params.${value.param}`);
    if (typeof value.ref === 'string') return resolve(scope, value.ref);
  }
  return value;
}

const known = (value) => value !== null && value !== undefined && value !== '';

function toNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean')
    return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function compare(scope, [path, right], test) {
  const a = toNumber(resolve(scope, path));
  const b = toNumber(operand(scope, right));
  return a !== null && b !== null && test(a, b);
}

function compareDate(scope, [path, right], test) {
  const a = parseDate(resolve(scope, path));
  const b = parseDate(operand(scope, right));
  return Boolean(a && b && test(a.getTime(), b.getTime()));
}

function operatorOf(condition) {
  const keys = Object.keys(condition);
  if (keys.length !== 1 || !OPERATORS.includes(keys[0]))
    throw new Error(`Invalid condition: ${JSON.stringify(condition)}`);
  return keys[0];
}

/**
 * @param {*} condition  The condition (see above).
 * @param {object} scope Facts and derived values; `$context`, `$params`, `$findings` as needed.
 * @returns {boolean}
 */
function evaluateCondition(condition, scope = {}) {
  if (condition === undefined || condition === null || condition === true) return true;
  if (condition === 'always') return true;
  if (condition === false) return false;
  if (typeof condition !== 'object' || Array.isArray(condition))
    throw new Error(`Invalid condition: ${JSON.stringify(condition)}`);
  const op = operatorOf(condition);
  const arg = condition[op];
  switch (op) {
    case 'known':
      return known(resolve(scope, arg));
    case 'isTrue':
      return resolve(scope, arg) === true;
    case 'isFalse':
      return resolve(scope, arg) === false;
    case 'nonEmpty': {
      const value = resolve(scope, arg);
      return Array.isArray(value) ? value.length > 0 : known(value);
    }
    case 'isDate':
      return parseDate(resolve(scope, arg)) !== null;
    case 'all':
      return arg.every((c) => evaluateCondition(c, scope));
    case 'any':
      return arg.some((c) => evaluateCondition(c, scope));
    case 'not':
      return !evaluateCondition(arg, scope);
    case 'eq':
      return resolve(scope, arg[0]) === operand(scope, arg[1]);
    case 'ne':
      return resolve(scope, arg[0]) !== operand(scope, arg[1]);
    case 'gt':
      return compare(scope, arg, (a, b) => a > b);
    case 'gte':
      return compare(scope, arg, (a, b) => a >= b);
    case 'lt':
      return compare(scope, arg, (a, b) => a < b);
    case 'lte':
      return compare(scope, arg, (a, b) => a <= b);
    case 'includes': {
      const list = resolve(scope, arg[0]);
      return Array.isArray(list) && list.includes(operand(scope, arg[1]));
    }
    case 'includesAny': {
      const list = resolve(scope, arg[0]);
      return Array.isArray(list) && arg[1].some((value) => list.includes(value));
    }
    case 'dateGte':
      return compareDate(scope, arg, (a, b) => a >= b);
    case 'dateLte':
      return compareDate(scope, arg, (a, b) => a <= b);
    case 'some': {
      const list = resolve(scope, arg[0]);
      return (
        Array.isArray(list) &&
        list.some((item) => item && typeof item === 'object' && evaluateCondition(arg[1], item))
      );
    }
    case 'finding':
      return (scope.$findings || []).some((f) => f && f.ruleId === arg);
    default:
      throw new Error(`Invalid condition: ${JSON.stringify(condition)}`);
  }
}

/**
 * Derived values, evaluated in order (a later one may use an earlier one):
 *   { id, max: [path, …] }   the largest known number, else null
 *   { id, min: [path, …] }   the smallest known number, else null
 *   { id, when: condition }  a boolean
 */
function deriveValues(definitions = [], scope = {}) {
  const derived = {};
  const local = { ...scope };
  for (const def of definitions) {
    let value = null;
    if (Array.isArray(def.max) || Array.isArray(def.min)) {
      const numbers = (def.max || def.min)
        .map((path) => toNumber(resolve(local, path)))
        .filter((n) => n !== null);
      if (numbers.length) value = def.max ? Math.max(...numbers) : Math.min(...numbers);
    } else if (def.when !== undefined) {
      value = evaluateCondition(def.when, local);
    }
    derived[def.id] = value;
    local[def.id] = value;
  }
  return derived;
}

/** Replace `{{path}}` placeholders with values from the scope; unknown values become ''. */
function renderTemplate(template, scope = {}) {
  if (typeof template !== 'string') return '';
  return template.replace(/\{\{\s*([$\w.]+)\s*\}\}/g, (_m, path) => {
    const value = resolve(scope, path);
    return known(value) ? String(value) : '';
  });
}

const PATH_OPERATORS = Object.freeze([
  'known',
  'isTrue',
  'isFalse',
  'nonEmpty',
  'isDate',
  'finding',
]);

function assertOperands(op, arg, where) {
  if (op === 'all' || op === 'any') {
    if (!Array.isArray(arg)) throw new Error(`${where}: ${op} needs a list`);
    arg.forEach((c, i) => assertCondition(c, `${where}.${op}[${i}]`));
  } else if (op === 'not') {
    assertCondition(arg, `${where}.not`);
  } else if (op === 'some') {
    if (!Array.isArray(arg) || arg.length !== 2)
      throw new Error(`${where}: some needs [path, condition]`);
    assertCondition(arg[1], `${where}.some`);
  } else if (PATH_OPERATORS.includes(op)) {
    if (typeof arg !== 'string') throw new Error(`${where}: ${op} needs a path`);
  } else if (!Array.isArray(arg) || arg.length !== 2 || typeof arg[0] !== 'string') {
    throw new Error(`${where}: ${op} needs [path, value]`);
  } else if (op === 'includesAny' && !Array.isArray(arg[1])) {
    throw new Error(`${where}: includesAny needs a list of values`);
  }
}

/** Throws on the first invalid operator; used by the contract check. */
function assertCondition(condition, where = 'condition') {
  if (condition === undefined || condition === null || condition === true) return;
  if (condition === 'always' || condition === false) return;
  if (typeof condition !== 'object' || Array.isArray(condition))
    throw new Error(`${where}: invalid condition`);
  let op;
  try {
    op = operatorOf(condition);
  } catch {
    throw new Error(`${where}: unknown operator in ${JSON.stringify(condition)}`);
  }
  assertOperands(op, condition[op], where);
}

module.exports = {
  OPERATORS,
  evaluateCondition,
  deriveValues,
  renderTemplate,
  assertCondition,
  parseDate,
  resolve,
};
