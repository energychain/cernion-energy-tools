'use strict';

/**
 * Klärfall-Kern VL-27: a meeting as input to a case.
 *
 * When the person passes on the minutes, notes or a summary of a meeting about the case, the
 * understanding reads it as a meeting (a graded reading of the whole input, no signal words): the
 * decisions go into the case's decisions with the minutes as evidence, the assumptions stay open
 * hypotheses, and the meeting itself is kept with its responsible role and next session. The code
 * keeps a meeting only when it cites the minutes as evidence of the case; the next session becomes
 * the review day and the responsible role the owner of the primary next action where those are
 * still empty. Entries of the same turn are replaced, so the reflection never records one twice.
 */

const MAX_MEETINGS = 10;
const MAX_ITEMS = 6;

const text = (value, max = 300) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
const list = (value) => (Array.isArray(value) ? value : []);
const key = (value) =>
  String(value ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
function calendarDate(value) {
  const day = String(value ?? '').trim();
  if (day.length !== 10) return '';
  const parsed = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day ? '' : day;
}

const str = (max) => ({ type: 'string', maxLength: max });
const arr = (items, max) => ({ type: 'array', maxItems: max, items });
const obj = (properties) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required: Object.keys(properties),
});

/** Addition to the case update schema. */
const UPDATE_PROPERTIES = Object.freeze({
  meeting: obj({
    applicable: { type: 'boolean' },
    title: str(200),
    day: str(10),
    sourceRefs: arr(str(20), 4),
    decisions: arr(str(300), MAX_ITEMS),
    assumptions: arr(str(300), MAX_ITEMS),
    ownerRole: str(200),
    nextSession: obj({ day: str(10), topic: str(300) }),
  }),
});

const UPDATE_INSTRUCTION =
  'meeting: applicable=true nur, wenn die aktuelle Nachricht oder ein Anhang Protokoll, Mitschrift oder Zusammenfassung einer Besprechung, Sitzung oder eines Termins zu diesem Fall wiedergibt (nicht die bloße Ankündigung eines Termins). Dann: die Mitschrift selbst als evidence (kind user_reported) mit ihrem ref in sourceRefs; title das Thema der Besprechung; day ihr Datum als JJJJ-MM-TT nur, wenn genannt; decisions die dort getroffenen Entscheidungen wörtlich, und jede davon auch in decisionUpdates mit status taken und der Mitschrift als evidenceRef (nur, was dort als entschieden festgehalten ist; Vorschläge sind proposed); assumptions die Annahmen, auf denen die Besprechung aufbaut, und jede davon auch als offene Hypothese in hypothesisUpdates; ownerRole die Funktion, die laut Besprechung den Fall weiterführt; nextSession Datum (JJJJ-MM-TT, nur wenn genannt) und Thema der nächsten Befassung. Sonst applicable=false, leere Felder.';

function decisionIdsOf(state, statements) {
  const wanted = new Set(list(statements).map(key).filter(Boolean));
  return list(state.decisions)
    .filter((row) => wanted.has(key(row.statement)))
    .map((row) => row.id)
    .filter(Boolean);
}

// The next session and the responsible role steer the primary next action where it has none.
function steerNextAction(state, meeting) {
  const action = state.core?.primaryNextAction;
  if (!action) {
    if (meeting.nextSession.topic || meeting.ownerRole)
      state.core.primaryNextAction = {
        action:
          meeting.nextSession.topic || `Ergebnisse der Besprechung „${meeting.title}“ umsetzen`,
        ownerRole: meeting.ownerRole,
        reviewDay: meeting.nextSession.day,
        derived: true,
      };
    return;
  }
  if (!action.reviewDay && meeting.nextSession.day) action.reviewDay = meeting.nextSession.day;
  if (!action.ownerRole && meeting.ownerRole) action.ownerRole = meeting.ownerRole;
}

/** Record the meeting of this turn; returns violations. */
function applyMeeting(state, update, { turn, resolve }) {
  if (!update?.applicable) return [];
  const evidenceIds = resolve(update.sourceRefs).slice(0, 4);
  if (!evidenceIds.length) return [{ turn, rule: 'unsourced_meeting', title: text(update.title) }];
  const decisions = list(update.decisions)
    .map((row) => text(row))
    .filter(Boolean);
  const meeting = {
    turn,
    title: text(update.title, 200) || 'Besprechung',
    day: calendarDate(update.day),
    evidenceIds,
    decisions: decisions.slice(0, MAX_ITEMS),
    decisionIds: decisionIdsOf(state, decisions),
    assumptions: list(update.assumptions)
      .map((row) => text(row))
      .filter(Boolean)
      .slice(0, MAX_ITEMS),
    ownerRole: text(update.ownerRole, 200),
    nextSession: {
      day: calendarDate(update.nextSession?.day),
      topic: text(update.nextSession?.topic),
    },
  };
  state.meetings = [...list(state.meetings).filter((row) => row.turn !== turn), meeting].slice(
    -MAX_MEETINGS
  );
  steerNextAction(state, meeting);
  return [];
}

const count = (n, one, many) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

/** The notice of a meeting recorded in this turn, or ''. */
function meetingNotice(state) {
  const meeting = list(state?.meetings).findLast((row) => row.turn === state.turn);
  if (!meeting) return '';
  const parts = [
    count(meeting.decisions.length, 'Entscheidung', 'Entscheidungen'),
    count(meeting.assumptions.length, 'Annahme', 'Annahmen'),
  ];
  if (meeting.ownerRole) parts.push(`weiter bei ${meeting.ownerRole}`);
  if (meeting.nextSession.day) parts.push(`nächste Befassung ${meeting.nextSession.day}`);
  else parts.push('nächste Befassung noch ohne Termin');
  return `Besprechung „${meeting.title}“ im Fall festgehalten: ${parts.join(', ')}.`;
}

const meetingsView = (state) => list(state?.meetings).slice(-5);

module.exports = {
  UPDATE_INSTRUCTION,
  UPDATE_PROPERTIES,
  applyMeeting,
  meetingNotice,
  meetingsView,
};
