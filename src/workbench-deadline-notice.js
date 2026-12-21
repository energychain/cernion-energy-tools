'use strict';

// Mitdenken 2.2: a deadline the case already holds is not left to the person's memory. When the
// calendar day of the case deadline (workIntent.deadlineDate, read by the understanding) is today
// or tomorrow, or has passed, the next answer in this case starts with one notice. Each stage is
// said once per deadline. The notice stays in the case's own conversation (CTX-01) and is only
// given for a deadline known before this turn, never as an echo of what the person just said.

const DAY_MS = 86400000;
const ZONE = 'Europe/Berlin';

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

function deadlineNotice(caseState, { previous = null, now = new Date() } = {}) {
  const intent = caseState?.workIntent;
  const day = intent?.deadlineDate;
  if (!day || previous?.workIntent?.deadlineDate !== day) return null;
  const days = daysUntil(day, now);
  if (!Number.isFinite(days) || days > 1) return null;
  const key = `${day}:${days < 0 ? 'passed' : 'due'}`;
  if (caseState.deadlineNoticeFor === key) return null;
  const subject = intent.object || intent.task;
  const what = subject ? `Die Frist für ${subject}` : 'Die Frist in diesem Fall';
  let when = `ist am ${germanDate(day)} abgelaufen`;
  if (days === 0) when = `läuft heute ab (${germanDate(day)})`;
  else if (days === 1) when = `läuft morgen ab (${germanDate(day)})`;
  return { text: `Hinweis zur Frist: ${what} ${when}.`, key };
}

module.exports = { deadlineNotice, calendarDay };
