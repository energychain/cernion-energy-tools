'use strict';

const {
  deadlineNotice,
  followUpNotices,
  caseNotices,
  calendarDay,
  deadlineStatus,
  withDeadlineStatus,
} = require('../src/workbench-deadline-notice');
const { applyCaseUpdate, createCaseState } = require('../src/case-state');

// 20.12.2026 10:00 in Berlin.
const NOW = new Date('2026-12-20T09:00:00Z');
const stateWith = (deadlineDate, extra = {}) => ({
  ...createCaseState(),
  workIntent: { object: 'Widerspruch Messstelle SYN-7', task: 'Antwort', deadlineDate },
  ...extra,
});

describe('Mitdenken 2.2: notice of a known deadline', () => {
  test('a deadline due tomorrow opens the answer once', () => {
    const state = stateWith('2026-12-21');
    const notice = deadlineNotice(state, { previous: state, now: NOW });
    expect(notice.text).toBe(
      'Hinweis zur Frist: Die Frist für Widerspruch Messstelle SYN-7 läuft morgen ab (21.12.2026).'
    );
    const noticed = { ...state, deadlineNoticeFor: notice.key };
    expect(deadlineNotice(noticed, { previous: noticed, now: NOW })).toBeNull();
  });

  test('today and passed are their own stages, each said once', () => {
    const today = stateWith('2026-12-20', { deadlineNoticeFor: '2026-12-20:due' });
    expect(deadlineNotice(today, { previous: today, now: NOW })).toBeNull();
    const fresh = stateWith('2026-12-20');
    expect(deadlineNotice(fresh, { previous: fresh, now: NOW }).text).toContain(
      'läuft heute ab (20.12.2026)'
    );
    const passed = stateWith('2026-12-18', { deadlineNoticeFor: '2026-12-18:due' });
    const notice = deadlineNotice(passed, { previous: passed, now: NOW });
    expect(notice.text).toContain('ist am 18.12.2026 abgelaufen');
    expect(notice.key).toBe('2026-12-18:passed');
  });

  test('no notice for a later deadline, a deadline named in this very turn or none', () => {
    const later = stateWith('2026-12-23');
    expect(deadlineNotice(later, { previous: later, now: NOW })).toBeNull();
    const named = stateWith('2026-12-21');
    expect(deadlineNotice(named, { previous: createCaseState(), now: NOW })).toBeNull();
    expect(deadlineNotice(stateWith(''), { previous: stateWith(''), now: NOW })).toBeNull();
    expect(deadlineNotice(null, { now: NOW })).toBeNull();
  });

  test('the calendar day follows the company time zone', () => {
    // 23:30 UTC on 20.12. is already 21.12. in Berlin.
    expect(calendarDay(new Date('2026-12-20T23:30:00Z'))).toBe('2026-12-21');
  });

  test('the case keeps only a valid calendar day from the understanding', () => {
    const update = (deadlineDate) =>
      applyCaseUpdate(createCaseState(), {
        workIntent: { object: 'Fall', deadline: 'bis 21.12.2026', deadlineDate },
      }).workIntent.deadlineDate;
    expect(update('2026-12-21')).toBe('2026-12-21');
    expect(update('2026-02-30')).toBe('');
    expect(update('21.12.2026')).toBe('');
    expect(update(undefined)).toBe('');
    expect(createCaseState().deadlineNoticeFor).toBe('');
  });
});

describe('Mitdenken 2.2: follow-ups of open tasks', () => {
  const task = (controlDay, extra = {}) => ({
    actionId: 'A1',
    action: 'Messwerte beim Messstellenbetreiber SYN anfordern',
    role: 'Sachbearbeitung Messwesen',
    controlDay,
    ...extra,
  });
  const withTasks = (rows, extra = {}) => ({ ...createCaseState(), nextActions: rows, ...extra });

  test('a follow-up known before the turn and due tomorrow is noticed once', () => {
    const state = withTasks([task('2026-12-21')]);
    const [notice] = followUpNotices(state, { previous: state, now: NOW });
    expect(notice.text).toBe(
      'Wiedervorlage: Messwerte beim Messstellenbetreiber SYN anfordern (Sachbearbeitung Messwesen), fällig morgen (21.12.2026).'
    );
    const combined = caseNotices(state, { previous: state, now: NOW });
    expect(combined.text).toBe(notice.text);
    expect(combined.caseState.followUpNoticesFor).toEqual(['A1:2026-12-21:due']);
    expect(caseNotices(combined.caseState, { previous: state, now: NOW })).toBeNull();
  });

  test('a passed follow-up says so; a later one, a new one and a changed day stay silent', () => {
    const passed = withTasks([task('2026-12-18')]);
    expect(followUpNotices(passed, { previous: passed, now: NOW })[0].text).toContain(
      'war fällig am 18.12.2026'
    );
    const later = withTasks([task('2026-12-28')]);
    expect(followUpNotices(later, { previous: later, now: NOW })).toEqual([]);
    expect(
      followUpNotices(withTasks([task('2026-12-21')]), { previous: createCaseState(), now: NOW })
    ).toEqual([]);
    const moved = withTasks([task('2026-12-21')]);
    expect(followUpNotices(moved, { previous: withTasks([task('2026-12-27')]), now: NOW })).toEqual(
      []
    );
  });

  test('deadline and follow-ups open the answer together, the deadline first', () => {
    const state = {
      ...stateWith('2026-12-20'),
      nextActions: [task('2026-12-20'), task('2026-12-21', { actionId: 'A2', role: '' })],
    };
    const result = caseNotices(state, { previous: state, now: NOW });
    expect(result.text.split('\n')).toEqual([
      'Hinweis zur Frist: Die Frist für Widerspruch Messstelle SYN-7 läuft heute ab (20.12.2026).',
      'Wiedervorlage: Messwerte beim Messstellenbetreiber SYN anfordern (Sachbearbeitung Messwesen), fällig heute (20.12.2026).',
      'Wiedervorlage: Messwerte beim Messstellenbetreiber SYN anfordern, fällig morgen (21.12.2026).',
    ]);
    expect(result.caseState.deadlineNoticeFor).toBe('2026-12-20:due');
    expect(caseNotices(null)).toBeNull();
  });

  test('the case keeps only a valid follow-up day from the understanding', () => {
    const rows = (controlDay) =>
      applyCaseUpdate(createCaseState(), {
        nextActions: [{ action: 'Messwerte anfordern', controlDate: 'bis 21.12.2026', controlDay }],
      }).nextActions[0].controlDay;
    expect(rows('2026-12-21')).toBe('2026-12-21');
    expect(rows('2026-13-01')).toBe('');
    expect(createCaseState().followUpNoticesFor).toEqual([]);
  });
});

// K5 (practice test): once a deadline has passed, no answer part may set it as a target to meet.
describe('deadline status for every prompt that sees the case', () => {
  test('a passed, due and open deadline on the calendar day of now', () => {
    expect(deadlineStatus('2026-12-18', NOW)).toEqual({
      today: '2026-12-20',
      deadlineStatus: 'abgelaufen',
      daysOverdue: 2,
    });
    expect(deadlineStatus('2026-12-20', NOW).deadlineStatus).toBe('heute fällig');
    expect(deadlineStatus('2026-12-21', NOW).deadlineStatus).toBe('morgen fällig');
    expect(deadlineStatus('2027-01-15', NOW)).toEqual({
      today: '2026-12-20',
      deadlineStatus: 'offen',
    });
    expect(deadlineStatus('', NOW)).toBeNull();
  });

  test('the work intent carries it only when it knows a deadline day', () => {
    const intent = { task: 'Antwort', deadlineDate: '2026-12-18' };
    expect(withDeadlineStatus(intent, NOW)).toMatchObject({
      task: 'Antwort',
      deadlineDate: '2026-12-18',
      deadlineStatus: 'abgelaufen',
    });
    expect(withDeadlineStatus({ task: 'Antwort' }, NOW)).toEqual({ task: 'Antwort' });
    expect(withDeadlineStatus(null, NOW)).toBeNull();
  });

  test('the case view and the case update prompt see today and the status', () => {
    const { caseStateView, CASE_VIEW_RULES } = require('../src/case-state');
    const view = caseStateView(stateWith('2020-01-01'));
    expect(view.workIntent.deadlineStatus).toBe('abgelaufen');
    expect(view.workIntent.today).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
    expect(CASE_VIEW_RULES.join(' ')).toContain('nie als noch einzuhaltendes Ziel');
  });
});

test('the case update knows today, so a deadline named in this turn is read as passed', async () => {
  const { updateCaseState, createCaseState } = require('../src/case-state');
  const llm = { generateStructured: jest.fn().mockResolvedValue({}) };
  await updateCaseState(createCaseState(), { message: 'Frist 18.12.2026' }, { llm, now: NOW });
  const payload = JSON.parse(llm.generateStructured.mock.calls[0][1]);
  expect(payload.today).toBe('2026-12-20');
  expect(payload.instruction).toContain('liegt deadlineDate vor today');
});
