'use strict';

const { deadlineNotice, calendarDay } = require('../src/workbench-deadline-notice');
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
