'use strict';

/**
 * Klärfall-Kern (VL-24, VL-25): the steering core every case carries, and its lifecycle.
 *
 * - core.lastSecuredStep: the last process step that is secured by evidence (with evidence ids).
 *   A step without evidence is not taken: it stays the earlier one and a violation is recorded.
 * - core.targetState: the state the case is to reach.
 * - core.blockerClass: why the case does not move (platform classes, BLOCKER_CLASSES).
 * - core.primaryNextAction: exactly one next action with owner role and review day. Without one
 *   from the update it is the first active next action of the case. Without a review day from a
 *   named or documented date, an open case gets a proposed one (reviewDayProposed), so every open
 *   case comes up again; the proposal is never presented as a deadline.
 * - closureEvidence: evidence ids per closure criterion.
 * - lifecycle: open, closed or reopened, with the history of state changes. A case closes only on
 *   a closure request whose every closure criterion has evidence (closure gate); otherwise it stays
 *   open and closureBlocked names the criteria without evidence. A closed case reopens only with a
 *   reason. Sending something or opening a ticket is no evidence that the target state is reached;
 *   the understanding is told so, the gate checks the evidence references.
 */

const BLOCKER_CLASSES = Object.freeze([
  'keiner',
  'angabe_fehlt',
  'rueckmeldung_extern',
  'rueckmeldung_intern',
  'entscheidung_offen',
  'datenfehler',
  'systemfehler',
  'kapazitaet',
]);
const LIFECYCLE_STATES = Object.freeze(['open', 'closed', 'reopened']);
const LIFECYCLE_REQUESTS = Object.freeze(['none', 'close', 'reopen']);
const MAX_REFS = 6;
const MAX_HISTORY = 30;
const MAX_CRITERIA = 4;
// Days until the proposed review, by why the case does not move: waiting for someone outside takes
// longer than an internal answer; a system or data fault is looked at again soon.
const PROPOSED_REVIEW_DAYS = Object.freeze({
  keiner: 3,
  angabe_fehlt: 3,
  rueckmeldung_extern: 7,
  rueckmeldung_intern: 3,
  entscheidung_offen: 3,
  datenfehler: 2,
  systemfehler: 1,
  kapazitaet: 5,
});
const meetings = require('./case-meeting');

const text = (value, max = 300) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
const list = (value) => (Array.isArray(value) ? value : []);
const oneOf = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);
function calendarDate(value) {
  const day = String(value ?? '').trim();
  if (day.length !== 10) return '';
  const parsed = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day ? '' : day;
}
const key = (value) =>
  String(value ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

function emptyCore() {
  return {
    lastSecuredStep: null,
    targetState: '',
    blockerClass: 'keiner',
    primaryNextAction: null,
  };
}
function emptyLifecycle() {
  return { state: 'open', closedTurn: null, closureBlocked: null, history: [] };
}

const str = (max) => ({ type: 'string', maxLength: max });
const arr = (items, max) => ({ type: 'array', maxItems: max, items });
const obj = (properties) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required: Object.keys(properties),
});

/** Additions to the case update schema. */
const UPDATE_PROPERTIES = Object.freeze({
  caseCore: obj({
    lastSecuredStep: str(300),
    lastSecuredStepRefs: arr(str(20), MAX_REFS),
    targetState: str(300),
    blockerClass: { type: 'string', enum: BLOCKER_CLASSES },
    primaryNextAction: obj({ action: str(300), ownerRole: str(200), reviewDay: str(10) }),
  }),
  closureEvidence: arr(
    obj({ criterion: str(300), evidenceRefs: arr(str(20), MAX_REFS) }),
    MAX_CRITERIA
  ),
  lifecycleRequest: obj({
    kind: { type: 'string', enum: LIFECYCLE_REQUESTS },
    basis: str(300),
    reason: str(300),
  }),
  ...meetings.UPDATE_PROPERTIES,
});

const UPDATE_INSTRUCTION = [
  'caseCore: der Steuerungskern des Falls. lastSecuredStep ist der letzte Prozessschritt, der durch Evidenz gesichert ist (etwa eine bestätigte Verarbeitung oder ein vorliegender Beleg), mit seinen evidenceRefs in lastSecuredStepRefs; ein nur angekündigter, beauftragter oder versandter Schritt ist nicht gesichert; ohne neue gesicherte Angabe lastSecuredStep leer, der bisherige bleibt.',
  'targetState: der Zustand, den der Fall erreichen soll, wie Person oder Quellen ihn nennen; sonst leer.',
  'blockerClass: worauf der Fall gerade wartet, nicht wer als Nächstes handelt: angabe_fehlt, rueckmeldung_extern, rueckmeldung_intern, entscheidung_offen, datenfehler, systemfehler, kapazitaet. Wartet der Fall nach einem eigenen Schritt (etwa einem Versand oder einer Anfrage) auf eine Antwort, Zahlung oder Leistung eines Dritten, ist das rueckmeldung_extern, auch wenn die nächste Aktion das Nachhalten ist; keiner nur, wenn nichts aussteht und die nächste Aktion sofort ausführbar ist; meldet die Person den Fall als erledigt oder verlangt den Abschluss, ohne dass jedes Abschlusskriterium belegt ist, wartet der Fall weiter, dann nie keiner, sondern worauf er wartet.',
  'primaryNextAction: genau eine nächste Aktion, die den Fall am weitesten bringt (action), die Funktion, die sie ausführt (ownerRole, nach den Regeln für role in nextActions), und reviewDay (Prüftermin als JJJJ-MM-TT nur aus einer genannten oder belegten Frist, sonst leer); ist die bisherige primaryNextAction aus caseState erledigt oder überholt, die neue nennen; ohne Änderung leere Felder, die bisherige bleibt.',
  'closureEvidence: für jedes Abschlusskriterium aus closureCriteria die evidenceRefs (neue refs oder bestehende E-ids), die belegen, dass genau dieses Kriterium erreicht ist; ein Versand, eine Ticketanlage oder eine Zusage belegt nicht, dass der Sollzustand erreicht ist; ohne Beleg leere evidenceRefs.',
  'lifecycleRequest: kind=close, wenn die Person ausdrücklich meldet, dass der Fall erledigt ist, oder den Abschluss verlangt, auch wenn dieselbe Nachricht zugleich einen Zwischenschritt wie einen Versand meldet; ob der Abschluss zulässig ist, prüft das System anhand von closureEvidence, nicht diese Angabe; basis ist ihr wörtliches Belegstück; kind=reopen nur bei einem abgeschlossenen Fall (lifecycle.state closed), wenn neue Evidenz oder die Person ihn wieder öffnet, Grund in reason; sonst kind=none und leere Felder.',
  meetings.UPDATE_INSTRUCTION,
].join(' ');

function recordHistory(state, entry) {
  state.lifecycle.history = [...list(state.lifecycle.history), entry].slice(-MAX_HISTORY);
}

function derivedNextAction(state) {
  const first = list(state.nextActions).find((row) => text(row.action));
  if (!first) return null;
  return {
    action: text(first.action),
    ownerRole: text(first.role, 200),
    reviewDay: calendarDate(first.controlDay),
    derived: true,
  };
}

// A new last secured step is taken only with evidence of the case.
function keepSecuredStep(state, core, update, { turn, resolve, violations }) {
  const step = text(update.lastSecuredStep);
  if (!step || key(step) === key(core.lastSecuredStep?.step)) return;
  const evidenceIds = resolve(update.lastSecuredStepRefs).slice(0, MAX_REFS);
  if (!evidenceIds.length) {
    violations.push({ turn, rule: 'unsecured_step', step });
    return;
  }
  recordHistory(state, {
    turn,
    kind: 'last_secured_step',
    from: core.lastSecuredStep?.step || '',
    to: step,
  });
  core.lastSecuredStep = { step, evidenceIds, turn };
}

function keepCore(state, update, { turn, resolve, violations }) {
  const core = { ...emptyCore(), ...state.core };
  if (update && typeof update === 'object') {
    keepSecuredStep(state, core, update, { turn, resolve, violations });
    const target = text(update.targetState);
    if (target) core.targetState = target;
    const blocker = oneOf(update.blockerClass, BLOCKER_CLASSES, core.blockerClass);
    if (blocker !== core.blockerClass)
      recordHistory(state, { turn, kind: 'blocker', from: core.blockerClass, to: blocker });
    core.blockerClass = blocker;
    const action = text(update.primaryNextAction?.action);
    // A primary next action set earlier stays until a new one replaces it (VL-28 proof: an update
    // without one dropped the action and its review day); a derived one is derived again.
    if (action)
      core.primaryNextAction = {
        action,
        ownerRole: text(update.primaryNextAction.ownerRole, 200),
        reviewDay: calendarDate(update.primaryNextAction.reviewDay),
        derived: false,
      };
    else if (core.primaryNextAction?.derived !== false) core.primaryNextAction = null;
  }
  if (!core.primaryNextAction?.action) core.primaryNextAction = derivedNextAction(state);
  state.core = core;
}

function addDays(day, days) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

// An open case whose next action has no review day gets a proposed one (UAT KF-INV-01 on
// 9670dca2: no turn set a review day, so the case never came up as due). A proposal stays until
// the action changes or a date is named; a closed case gets none.
function proposeReviewDay(state, today, turn) {
  const action = state.core?.primaryNextAction;
  if (!action?.action || state.lifecycle?.state === 'closed') return;
  if (action.reviewDay) return;
  const day = calendarDate(today);
  if (!day) return;
  const days = PROPOSED_REVIEW_DAYS[state.core.blockerClass] || PROPOSED_REVIEW_DAYS.keiner;
  action.reviewDay = addDays(day, days);
  action.reviewDayProposed = true;
  action.reviewDayProposedTurn = turn;
}

function keepClosureEvidence(state, rows, resolve) {
  const criteria = list(state.closureCriteria);
  const previous = new Map(list(state.closureEvidence).map((row) => [key(row.criterion), row]));
  const incoming = new Map(
    list(rows).map((row) => [key(row.criterion), resolve(row.evidenceRefs).slice(0, MAX_REFS)])
  );
  state.closureEvidence = criteria.map((criterion) => {
    const ids = [
      ...new Set([
        ...list(previous.get(key(criterion))?.evidenceIds),
        ...list(incoming.get(key(criterion))),
      ]),
    ].slice(0, MAX_REFS);
    return { criterion, evidenceIds: ids };
  });
}

/** The closure criteria still without evidence; all of them when there are none. */
function missingClosureEvidence(state) {
  const criteria = list(state.closureCriteria);
  if (!criteria.length) return null;
  return list(state.closureEvidence)
    .filter((row) => !list(row.evidenceIds).length)
    .map((row) => row.criterion);
}

// A closure refused for missing evidence means the case still waits on that evidence, so its
// blocker class is never keiner (UAT 2026-12-24-e/2026-12-25-f: "the invoice is out, so the case
// is done" left keiner in 2 of 6 runs). The class it had before stays; without one the missing
// evidence is a missing statement.
function keepWaitingAfterRefusedClosure(state, blockerBefore, turn) {
  if (state.lifecycle?.closureBlocked?.turn !== turn || state.core?.blockerClass !== 'keiner')
    return;
  const restored = blockerBefore && blockerBefore !== 'keiner' ? blockerBefore : 'angabe_fehlt';
  recordHistory(state, { turn, kind: 'blocker', from: 'keiner', to: restored });
  state.core.blockerClass = restored;
}

function keepLifecycle(state, request, turn) {
  state.lifecycle = { ...emptyLifecycle(), ...state.lifecycle };
  const kind = oneOf(request?.kind, LIFECYCLE_REQUESTS, 'none');
  // A blocked closure is the notice of its own turn; a later turn clears it.
  if (kind !== 'none' || state.lifecycle.closureBlocked?.turn !== turn)
    state.lifecycle.closureBlocked = null;
  if (kind === 'close' && state.lifecycle.state !== 'closed') {
    const missing = missingClosureEvidence(state);
    if (missing === null || missing.length) {
      state.lifecycle.closureBlocked = {
        turn,
        reason: missing === null ? 'no_criteria' : 'missing_evidence',
        criteria: missing || [],
      };
      return;
    }
    recordHistory(state, {
      turn,
      kind: 'lifecycle',
      from: state.lifecycle.state,
      to: 'closed',
      basis: text(request.basis),
    });
    state.lifecycle.state = 'closed';
    state.lifecycle.closedTurn = turn;
    return;
  }
  if (kind === 'reopen' && state.lifecycle.state === 'closed' && text(request.reason)) {
    recordHistory(state, {
      turn,
      kind: 'lifecycle',
      from: 'closed',
      to: 'reopened',
      reason: text(request.reason),
    });
    state.lifecycle.state = 'reopened';
    state.lifecycle.closedTurn = null;
  }
}

/**
 * Apply the core part of a case update. `resolve` turns evidence refs of the update into existing
 * evidence ids (refs of the same update included).
 */
function applyCoreUpdate(
  state,
  delta,
  { turn, resolve, today = new Date().toISOString().slice(0, 10) }
) {
  const violations = [];
  const blockerBefore = state.core?.blockerClass;
  keepCore(state, delta?.caseCore, { turn, resolve, violations });
  violations.push(...meetings.applyMeeting(state, delta?.meeting, { turn, resolve }));
  keepClosureEvidence(state, delta?.closureEvidence, resolve);
  keepLifecycle(state, delta?.lifecycleRequest, turn);
  keepWaitingAfterRefusedClosure(state, blockerBefore, turn);
  proposeReviewDay(state, today, turn);
  return violations;
}

/** What the answer and the API see of the core. */
function coreView(state) {
  const core = { ...emptyCore(), ...state?.core };
  const lifecycle = { ...emptyLifecycle(), ...state?.lifecycle };
  return {
    lastSecuredStep: core.lastSecuredStep,
    targetState: core.targetState,
    blockerClass: core.blockerClass,
    primaryNextAction: core.primaryNextAction,
    closureEvidence: list(state?.closureEvidence),
    lifecycle: {
      state: lifecycle.state,
      closedTurn: lifecycle.closedTurn,
      closureBlocked: lifecycle.closureBlocked,
      history: lifecycle.history.slice(-10),
    },
    meetings: meetings.meetingsView(state),
  };
}

const CLOSING_STOPS = new Set(['.', '!', '?', '…']);
function withoutClosingStop(value) {
  let end = value.length;
  while (end > 0 && CLOSING_STOPS.has(value[end - 1])) end -= 1;
  return value.slice(0, end);
}

/** The notice of this turn's lifecycle change (closed, closure blocked, reopened), or ''. */
function lifecycleNotice(state) {
  const lifecycle = { ...emptyLifecycle(), ...state?.lifecycle };
  const blocked = lifecycle.closureBlocked;
  if (blocked && blocked.turn === state.turn) {
    if (blocked.reason === 'no_criteria')
      return 'Abschluss noch nicht möglich: Für diesen Fall ist noch kein Abschlusskriterium festgelegt. Woran soll erkennbar sein, dass er erledigt ist?';
    const criteria = blocked.criteria.map((c) => '„' + c + '“').join(', ');
    return `Abschluss noch nicht möglich: Es fehlt der Nachweis für ${criteria}. Ein Versand oder eine Ticketanlage genügt dafür nicht.`;
  }
  const change = lifecycle.history.findLast(
    (entry) => entry.kind === 'lifecycle' && entry.turn === state.turn
  );
  if (change?.to === 'closed')
    return 'Der Fall ist abgeschlossen: Für jedes Abschlusskriterium liegt ein Nachweis vor.';
  if (change?.to === 'reopened') {
    // The reason is the model's own sentence and may already end in a full stop (UAT run d: "..").
    const reason = withoutClosingStop(text(change.reason));
    return reason ? `Der Fall ist wieder geöffnet: ${reason}.` : 'Der Fall ist wieder geöffnet.';
  }
  return '';
}

const germanDay = (day) => day.split('-').reverse().join('.');

/**
 * The notice of a review day proposed in this turn, or ''. The answer did not name the proposal in
 * the second UAT run on e19384b0 (and once said a review day was still to be set), so it is
 * appended like the lifecycle notices. In the third run on c86ff9b6 the answer text still announced
 * a review day "still to be set" above this notice, so the view rule leaves the review day to it.
 */
function reviewNotice(state) {
  const action = state?.core?.primaryNextAction;
  if (!action?.reviewDayProposed || action.reviewDayProposedTurn !== state.turn) return '';
  if (state.lifecycle?.state === 'closed') return '';
  const role = action.ownerRole ? ` (${action.ownerRole})` : '';
  return `Wiedervorlage vorgeschlagen: ${germanDay(action.reviewDay)} für „${action.action}“${role}. Nenne einen anderen Termin, wenn er nicht passt.`;
}

const VIEW_RULE =
  'core: lastSecuredStep ist der letzte belegte Prozessschritt, targetState der Sollzustand, blockerClass der Grund, warum der Fall steht. primaryNextAction ist die eine nächste Aktion: schließe mit ihr (Aktion, ausführende Funktion). Den Prüftermin nennt eine angefügte Notiz (vorgeschlagene Wiedervorlage) oder ein von der Person genannter Termin: im Antworttext keinen Prüftermin als offen, noch festzulegen oder fehlend bezeichnen und keine Wiedervorlage ankündigen; ein genannter Termin wird als solcher wiedergegeben, ein vorgeschlagener nie als Frist. Ein abgeschlossener Fall (lifecycle.state closed) bekommt keine neuen Aufträge, außer die Person öffnet ihn wieder. Eine Abschlussmeldung, Wiederöffnung oder festgehaltene Besprechung wird der Antwort angefügt: nicht selbst formulieren.';

module.exports = {
  BLOCKER_CLASSES,
  PROPOSED_REVIEW_DAYS,
  LIFECYCLE_STATES,
  UPDATE_INSTRUCTION,
  UPDATE_PROPERTIES,
  VIEW_RULE,
  applyCoreUpdate,
  coreView,
  emptyCore,
  emptyLifecycle,
  lifecycleNotice,
  meetingNotice: meetings.meetingNotice,
  reviewNotice,
  missingClosureEvidence,
};
