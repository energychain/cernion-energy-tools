'use strict';

/**
 * Generic 5-field cron matching in a time zone, plus the working-day window a recurring routine
 * looks back on. Shared by every scheduler (MaStR watches, routines) instead of each keeping its
 * own matcher.
 */

const DEFAULT_TZ = 'Europe/Berlin';
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Parse a 5-field cron expression into its parts.
 * @param {string} expr  e.g. "0 6 * * 1-5"
 */
function parseCronExpression(expr) {
  const parts = String(expr || '')
    .trim()
    .split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Invalid cron expression (must have 5 fields): "${expr}"`);
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;
  return { minute, hour, dayOfMonth, month, dayOfWeek };
}

/**
 * Whether one cron field matches a value. Supports *, a number, a range (1-5), a list (1,3,5)
 * and a step (star/15, 0-30/10).
 */
function matchField(field, value) {
  const str = String(field);
  if (str === '*') return true;
  if (str.includes(',')) return str.split(',').some((part) => matchField(part.trim(), value));
  if (str.includes('/')) {
    const [range, step] = str.split('/');
    const every = Number(step);
    if (!Number.isInteger(every) || every < 1) return false;
    const [lo, hi] = range === '*' ? [0, Infinity] : range.split('-').map(Number);
    return value >= lo && value <= (hi ?? lo) && (value - lo) % every === 0;
  }
  if (str.includes('-')) {
    const [lo, hi] = str.split('-').map(Number);
    return value >= lo && value <= hi;
  }
  return Number(str) === value;
}

// Calendar parts of an instant in a time zone.
function localParts(now, timeZone = DEFAULT_TZ) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value])
  );
  const weekdays = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    weekday: weekdays[parts.weekday],
    date: `${parts.year}-${parts.month}-${parts.day}`,
  };
}

/** Whether a cron expression matches the minute of `now` in the time zone. */
function cronMatches(expression, now = new Date(), timeZone = DEFAULT_TZ) {
  const fields = parseCronExpression(expression);
  const local = localParts(now, timeZone);
  return (
    matchField(fields.minute, local.minute) &&
    matchField(fields.hour, local.hour) &&
    matchField(fields.dayOfMonth, local.day) &&
    matchField(fields.month, local.month) &&
    matchField(fields.dayOfWeek, local.weekday)
  );
}

/** Whether an expression is a valid 5-field cron expression. */
function validCron(expression) {
  try {
    parseCronExpression(expression);
    return true;
  } catch {
    return false;
  }
}

/** Whether a valid time zone name. */
function validTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Due now: the expression matches this minute and the last run is not within the debounce.
 * An invalid expression is never due.
 */
function isCronDue(
  { expression, timezone = DEFAULT_TZ },
  lastRun,
  now = new Date(),
  debounceMs = 0
) {
  const lastMs = lastRun ? Date.parse(lastRun) : Number.NaN;
  if (!Number.isNaN(lastMs) && now.getTime() - lastMs < debounceMs) return false;
  try {
    return cronMatches(expression, now, timezone);
  } catch {
    return false;
  }
}

/**
 * The working day before `now` in the time zone: Monday looks back on Friday; days in
 * `holidays` (YYYY-MM-DD) are skipped like weekends. Returns { from, to } as calendar dates.
 */
function previousWorkingDay(now = new Date(), timeZone = DEFAULT_TZ, holidays = []) {
  const closed = new Set(holidays);
  const today = localParts(now, timeZone);
  let cursor = Date.UTC(today.year, today.month - 1, today.day);
  for (let i = 0; i < 31; i += 1) {
    cursor -= DAY_MS;
    const day = new Date(cursor);
    const date = day.toISOString().slice(0, 10);
    const weekday = day.getUTCDay();
    if (weekday !== 0 && weekday !== 6 && !closed.has(date)) return { from: date, to: date };
  }
  throw new Error('No working day within the last 31 days');
}

module.exports = {
  DEFAULT_TZ,
  parseCronExpression,
  matchField,
  localParts,
  cronMatches,
  validCron,
  validTimeZone,
  isCronDue,
  previousWorkingDay,
};
