'use strict';

/**
 * MaStR Monitor — Scheduler (cron matching lives in ./cron-schedule)
 * Determines whether a watch is due to run based on its schedule config
 * and optional last-run timestamp.
 */

const {
  DEFAULT_TZ,
  parseCronExpression,
  matchField,
  validCron,
  isCronDue,
} = require('./cron-schedule');

const PRESETS = {
  daily_morning: '0 6 * * *',
  weekday_morning: '0 6 * * 1-5',
  weekly_monday: '0 6 * * 1',
  monthly_first: '0 6 1 * *',
};

/** Debounce: skip if last run was within the same hour */
const DEBOUNCE_MS = 60 * 60 * 1000;

/**
 * Resolve a preset name to its cron expression.
 * Throws if preset is unknown.
 * @param {string} preset
 * @returns {string}
 */
function resolvePreset(preset) {
  const expr = PRESETS[preset];
  if (!expr) {
    throw new Error(`Unknown schedule preset: "${preset}"`);
  }
  return expr;
}

/**
 * Determine whether a watch schedule is due to fire right now.
 *
 * @param {object} schedule   Watch schedule config { type, expression?, preset?, timezone? }
 * @param {string|null} lastRun  ISO timestamp of last execution (or null)
 * @param {Date}   [now]      Injection point for testing (default: new Date())
 * @returns {boolean}
 */
function isDue(schedule, lastRun, now = new Date()) {
  if (!schedule) return false;
  let expression;
  try {
    expression = schedule.type === 'preset' ? resolvePreset(schedule.preset) : schedule.expression;
  } catch (err) {
    process.stderr.write(`[mastr-monitor-scheduler] unknown preset: ${err && err.message}\n`);
    return false;
  }
  if (!validCron(expression)) {
    process.stderr.write(`[mastr-monitor-scheduler] invalid cron expression: "${expression}"\n`);
    return false;
  }
  return isCronDue(
    { expression, timezone: schedule.timezone || DEFAULT_TZ },
    lastRun,
    now,
    DEBOUNCE_MS
  );
}

module.exports = {
  PRESETS,
  DEBOUNCE_MS,
  resolvePreset,
  parseCronExpression,
  matchField,
  isDue,
};
