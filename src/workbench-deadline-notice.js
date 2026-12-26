'use strict';

// Mitdenken 2.2: dates the case already holds are not left to the person's memory. When the
// calendar day of the case deadline (workIntent.deadlineDate) or of an open task's follow-up
// (nextActions[].controlDay), both read by the understanding, is today or tomorrow, or has passed,
// the next answer in this case starts with a notice. Each stage is said once per date. The notices
// stay in the case's own conversation (CTX-01) and are only given for dates known before this
// turn, never as an echo of what the person just said.

const { roleLabel } = require('./role-labels');

const DAY_MS = 86400000;
const ZONE = 'Europe/Berlin';
const MAX_FOLLOW_UPS = 3;
const KEPT_KEYS = 20;

const list = (value) => (Array.isArray(value) ? value : []);

// The calendar day of an instant in the company's time zone, as YYYY-MM-DD.
function calendarDay(now) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function daysUntil(day, now) {
  return Math.round(
    (Date.parse(`${day}T00:00:00Z`) - Date.parse(`${calendarDay(now)}T00:00:00Z`)) / DAY_MS
  );
}

function germanDate(day) {
  const [year, month, date] = day.split('-');
  return `${date}.${month}.${year}`;
}

// Today, tomorrow or passed; later dates give no notice yet.
function stageOf(day, now) {
  const days = daysUntil(day, now);
  if (!Number.isFinite(days) || days > 1) return null;
  return { days, stage: days < 0 ? 'passed' : 'due' };
}

// The deadline's standing on the calendar day of `now`, for every prompt that sees the case (K5:
// an answer must never set a passed deadline as a target still to meet). A date fact, not a reading.
function deadlineStatus(day, now = new Date()) {
  const days = daysUntil(String(day || ''), now);
  if (!day || !Number.isFinite(days)) return null;
  let status = 'offen';
  if (days < 0) status = 'abgelaufen';
  else if (days === 0) status = 'heute fällig';
  else if (days === 1) status = 'morgen fällig';
  return {
    today: calendarDay(now),
    deadlineStatus: status,
    ...(days < 0 ? { daysOverdue: -days } : {}),
  };
}

// The work intent as prompts see it: with today's date and the deadline status when a date is known.
function withDeadlineStatus(intent, now = new Date()) {
  if (!intent || typeof intent !== 'object' || !intent.deadlineDate) return intent;
  const status = deadlineStatus(intent.deadlineDate, now);
  return status ? { ...intent, ...status } : intent;
}

function dueText(day, days, { soon, passed }) {
  if (days < 0) return `${passed} am ${germanDate(day)}`;
  return `${soon} ${days === 0 ? 'heute' : 'morgen'} (${germanDate(day)})`;
}

function deadlineNotice(caseState, { previous = null, now = new Date() } = {}) {
  const intent = caseState?.workIntent;
  const day = intent?.deadlineDate;
  if (!day || previous?.workIntent?.deadlineDate !== day) return null;
  const stage = stageOf(day, now);
  if (!stage) return null;
  const key = `${day}:${stage.stage}`;
  if (caseState.deadlineNoticeFor === key) return null;
  const subject = intent.object || intent.task;
  const what = subject ? `Die Frist für ${subject}` : 'Die Frist in diesem Fall';
  let when = `ist am ${germanDate(day)} abgelaufen`;
  if (stage.days >= 0)
    when = `läuft ${stage.days === 0 ? 'heute' : 'morgen'} ab (${germanDate(day)})`;
  return { text: `Hinweis zur Frist: ${what} ${when}.`, key };
}

// Open tasks whose follow-up day was already set before this turn and is due now.
function followUpNotices(caseState, { previous = null, now = new Date() } = {}) {
  const known = new Map(
    list(previous?.nextActions)
      .filter((row) => row.actionId)
      .map((row) => [row.actionId, row.controlDay])
  );
  const said = new Set(list(caseState?.followUpNoticesFor));
  const notices = [];
  for (const row of list(caseState?.nextActions)) {
    if (!row.actionId || !row.controlDay || known.get(row.actionId) !== row.controlDay) continue;
    const stage = stageOf(row.controlDay, now);
    if (!stage) continue;
    const key = `${row.actionId}:${row.controlDay}:${stage.stage}`;
    if (said.has(key)) continue;
    const who = row.role ? ` (${roleLabel(row.role)})` : '';
    const when = dueText(row.controlDay, stage.days, { soon: 'fällig', passed: 'war fällig' });
    notices.push({ key, text: `Wiedervorlage: ${row.action}${who}, ${when}.` });
  }
  return notices.slice(0, MAX_FOLLOW_UPS);
}

// All notices for the next answer and the case state that remembers them.
function caseNotices(caseState, options = {}) {
  if (!caseState) return null;
  const deadline = deadlineNotice(caseState, options);
  const followUps = followUpNotices(caseState, options);
  if (!deadline && !followUps.length) return null;
  return {
    text: [deadline?.text, ...followUps.map((row) => row.text)].filter(Boolean).join('\n'),
    caseState: {
      ...caseState,
      ...(deadline ? { deadlineNoticeFor: deadline.key } : {}),
      followUpNoticesFor: [
        ...list(caseState.followUpNoticesFor),
        ...followUps.map((row) => row.key),
      ].slice(-KEPT_KEYS),
    },
  };
}

module.exports = {
  deadlineNotice,
  followUpNotices,
  caseNotices,
  calendarDay,
  deadlineStatus,
  withDeadlineStatus,
};
