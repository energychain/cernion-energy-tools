'use strict';

/**
 * Configured recurring routines ("heute für gestern"): what a routine is, which ones are due and
 * the values its source flow runs with. Domain-free: a routine names an approved flow, a window
 * and a natural-language evaluation question; nothing here knows what the flow fetches.
 */

const {
  DEFAULT_TZ,
  validCron,
  validTimeZone,
  isCronDue,
  previousWorkingDay,
} = require('./cron-schedule');

const STATUSES = ['pending_approval', 'active', 'paused', 'rejected'];
const WINDOW_KINDS = ['previous_working_day'];
const SOURCE_KINDS = ['companion_flow'];
const OUTCOME_MODES = ['propose'];
// A routine fires at most once per tick minute; the window key keeps it to one run per window.
const DEBOUNCE_MS = 50 * 60 * 1000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function text(value, max) {
  return String(value ?? '')
    .trim()
    .slice(0, max);
}

function scheduleOf(input, errors) {
  const cron = text(input?.cron, 100);
  const timezone = text(input?.timezone, 64) || DEFAULT_TZ;
  if (!validCron(cron)) errors.push('schedule.cron must be a 5-field cron expression');
  if (!validTimeZone(timezone)) errors.push('schedule.timezone is not a time zone');
  return { cron, timezone };
}

function windowOf(input, errors) {
  const kind = input?.kind || 'previous_working_day';
  if (!WINDOW_KINDS.includes(kind)) errors.push(`window.kind must be one of ${WINDOW_KINDS}`);
  const holidays = Array.isArray(input?.holidays) ? input.holidays.slice(0, 60) : [];
  if (holidays.some((day) => !DATE.test(String(day))))
    errors.push('window.holidays must be YYYY-MM-DD dates');
  return { kind, holidays: holidays.map(String) };
}

function sourceOf(input, errors) {
  const kind = input?.kind || 'companion_flow';
  if (!SOURCE_KINDS.includes(kind)) errors.push(`source.kind must be one of ${SOURCE_KINDS}`);
  const flowId = text(input?.flowId, 64);
  if (!flowId) errors.push('source.flowId is required');
  const values = {};
  for (const [name, value] of Object.entries(input?.values || {}).slice(0, 10)) {
    values[text(name, 64)] = text(value, 200);
  }
  return { kind, flowId, values };
}

function deliveryOf(input) {
  const delivery = {};
  for (const key of [
    'channel',
    'conversationId',
    'openWebuiOrgId',
    'openWebuiUserId',
    'openWebuiUserEmail',
  ]) {
    if (input?.[key]) delivery[key] = text(input[key], 200);
  }
  return delivery;
}

/**
 * A routine as stored, from what a person asked for. Returns { routine } or { errors }.
 * New routines wait for approval; nothing runs before a person with the approving role agrees.
 */
function normalizeRoutine(
  input,
  { tenantId, actorId, roles = [], clearance = [], id, now = new Date() }
) {
  const errors = [];
  const title = text(input?.title, 120);
  if (!title) errors.push('title is required');
  const question = text(input?.evaluation?.question, 2000);
  if (!question) errors.push('evaluation.question is required');
  const mode = input?.outcome?.mode || 'propose';
  if (!OUTCOME_MODES.includes(mode)) errors.push(`outcome.mode must be one of ${OUTCOME_MODES}`);
  const routine = {
    _id: id,
    type: 'routine',
    tenantId,
    ownerId: actorId,
    // A run acts in the owner's name with the roles they had when they set it up.
    ownerRoles: roles,
    ownerClearance: clearance,
    title,
    schedule: scheduleOf(input?.schedule, errors),
    window: windowOf(input?.window, errors),
    source: sourceOf(input?.source, errors),
    evaluation: { question },
    outcome: { mode },
    delivery: deliveryOf(input?.delivery),
    status: 'pending_approval',
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    lastRunAt: null,
    lastWindow: null,
  };
  return errors.length ? { errors } : { routine };
}

/** The window a run at `now` covers. */
function runWindow(routine, now = new Date()) {
  return previousWorkingDay(now, routine.schedule.timezone, routine.window.holidays);
}

/** Active routines whose schedule matches now and whose current window has not run yet. */
function dueRoutines(routines, now = new Date()) {
  return routines.filter((routine) => {
    if (routine.status !== 'active') return false;
    const scheduled = { expression: routine.schedule.cron, timezone: routine.schedule.timezone };
    if (!isCronDue(scheduled, routine.lastRunAt, now, DEBOUNCE_MS)) return false;
    return routine.lastWindow !== runWindow(routine, now).from;
  });
}

/** The values the source flow runs with: {date_from} and {date_to} filled from the window. */
function runValues(routine, window) {
  const values = {};
  for (const [name, value] of Object.entries(routine.source.values || {})) {
    values[name] = value.replaceAll('{date_from}', window.from).replaceAll('{date_to}', window.to);
  }
  return values;
}

module.exports = {
  STATUSES,
  normalizeRoutine,
  runWindow,
  dueRoutines,
  runValues,
};
