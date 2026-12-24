'use strict';

// Mitdenken 3.1: a failed question that passes its shadow replay after new tenant facts is
// announced to the person who asked it, only to them, once, without the replay's answer.

jest.mock('../src/llm-client', () => ({
  generateStructured: jest.fn(async () => ({
    level: 'B',
    levelReason: 'Teamgedächtnis ergänzen',
    summary: 'Eine Frage blieb unbeantwortet',
    hypothesis: 'Angabe fehlt',
    expected: 'Antwort mit der Angabe',
  })),
}));
jest.mock('../src/failure-replay', () => ({ shadowReplay: jest.fn() }));
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ServiceBroker } = require('moleculer');
const replay = require('../src/failure-replay');
const { afterTurn } = require('../src/failure-signals');
const { questionExcerpt, replayText } = require('../src/shared-service-notices');
const Notices = require('../services/shared-service-notices.service');

const TENANT = 'synthetic-a';
const QUESTION = 'Wann tagt die Runde Blau beim nächsten Mal und wer lädt dazu ein?';
const SECRET_ANSWER = 'Antworttext-aus-dem-Wiederholungslauf-7731';
const person = (userId, sensitivityFlags = []) => ({
  authUser: { tenantId: TENANT, userId, roles: ['ROLE_SYNTH_USER'], sensitivityFlags },
});
const ASKER = person('person-asker', ['flag-x']);
const SUPPLIER = person('person-supplier', ['flag-x', 'flag-y']);

let broker, dir;
const register = () => broker.getLocalService('failure-signals');
const notices = () => broker.getLocalService('notices');
const settle = async () => {
  await register().idle();
  await notices().settle();
};
const chatTurn = async (meta, message, result, turnRef, conversationId = 'chat-asker') => {
  afterTurn(
    { broker, meta, params: { message, conversationId }, id: turnRef, options: {} },
    result
  );
  await settle();
};
const noticeTurn = (meta, turnRef) =>
  broker.call(
    'notices.completeTurn',
    { tenantId: TENANT, actorId: meta.authUser.userId, turnRef },
    { meta }
  );
const replayQuestions = async () =>
  (await register().db.allDocs({ include_docs: true })).rows
    .map((row) => row.doc)
    .filter((doc) => doc.type === 'failure_replay_question');
const passed = (extra = {}) => ({
  passed: true,
  answered: true,
  answerStatus: 'grounded',
  usedFacts: ['fact-new'],
  timeouts: 0,
  answer: SECRET_ANSWER,
  at: new Date().toISOString(),
  ...extra,
});

// The asker's question, then their rejection: a level-B case keeps the rejected question.
const openCase = async () => {
  await chatTurn(ASKER, QUESTION, { answerStatus: 'grounded' }, 't0');
  await chatTurn(
    ASKER,
    'Nein, das stimmt so nicht.',
    { answerStatus: 'grounded', situation: { answerFeedback: { disagreement: 0.9 } } },
    't1'
  );
  const [stored] = await replayQuestions();
  return stored;
};
// Someone else supplies the facts in their own conversation.
const supplyFacts = () =>
  chatTurn(
    { ...SUPPLIER, tenantMemoryCurrentFacts: ['fact-new'] },
    'Die Runde Blau tagt jeden ersten Montag, Frau Beispiel lädt ein.',
    { answerStatus: 'grounded' },
    't2',
    'chat-supplier'
  );

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'failure-replay-notice-'));
  replay.shadowReplay.mockReset();
  broker = new ServiceBroker({ logger: false, transporter: null });
  const schema = require('../services/failure-signals.service');
  broker.createService({
    ...schema,
    settings: { ...schema.settings, dbPath: path.join(dir, 'signals') },
  });
  broker.createService({
    ...Notices,
    settings: { ...Notices.settings, dbPath: path.join(dir, 'notices') },
  });
  await broker.start();
});
afterEach(async () => {
  jest.restoreAllMocks();
  await broker.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the asker and a principal snapshot are kept with the remembered question', async () => {
  const stored = await openCase();
  expect(stored).toMatchObject({
    tenantId: TENANT,
    question: QUESTION,
    conversationId: 'chat-asker',
    actorId: 'person-asker',
    principal: { roles: ['ROLE_SYNTH_USER'], clearance: ['flag-x'] },
  });
  expect(Date.parse(stored.askedAt)).toBeLessThanOrEqual(Date.parse(stored.at));
});

test('a rejection by another person keeps the question without an asker', async () => {
  await chatTurn(ASKER, QUESTION, { answerStatus: 'grounded' }, 't0', 'chat-shared');
  await chatTurn(
    person('person-other'),
    'Nein, das stimmt so nicht.',
    { answerStatus: 'grounded', situation: { answerFeedback: { disagreement: 0.9 } } },
    't1',
    'chat-shared'
  );
  const [stored] = await replayQuestions();
  expect(stored.question).toBe(QUESTION);
  expect(stored.actorId).toBeUndefined();
});

test('a passed replay tells the asker once and no one else, without the answer', async () => {
  await openCase();
  replay.shadowReplay.mockResolvedValue(passed());
  await supplyFacts();
  expect(replay.shadowReplay).toHaveBeenCalledTimes(1);

  const supplier = await noticeTurn(SUPPLIER, 's1');
  expect(supplier.block).toBe('');

  const first = await noticeTurn(ASKER, 'a1');
  expect(first.items.filter((item) => item.kind === 'replay')).toHaveLength(1);
  expect(first.items[0].ref).toMatch(/^W-\d+$/u);
  expect(first.block).toContain('Deine Frage vom ');
  expect(first.block).toContain(`(„${QUESTION}“) kann ich jetzt beantworten`);
  expect(first.block).toContain('Stell sie gern noch einmal.');
  expect((await noticeTurn(ASKER, 'a2')).block).toBe('');

  const everything = JSON.stringify([
    first,
    (await notices().db.allDocs({ include_docs: true })).rows,
  ]);
  expect(everything).not.toContain(SECRET_ANSWER);
  expect(everything).not.toContain('Frau Beispiel');
  expect(await replayQuestions()).toEqual([]);
});

test('new facts above the asker clearance give no notice', async () => {
  await openCase();
  replay.shadowReplay.mockResolvedValue(passed({ usedFlags: ['flag-y'] }));
  await supplyFacts();
  expect(replay.shadowReplay).toHaveBeenCalledTimes(1);
  expect((await noticeTurn(ASKER, 'a1')).block).toBe('');
  expect(await replayQuestions()).toEqual([]);
});

test('new facts within the asker clearance give the notice', async () => {
  await openCase();
  replay.shadowReplay.mockResolvedValue(passed({ usedFlags: ['flag-x'] }));
  await supplyFacts();
  expect((await noticeTurn(ASKER, 'a1')).block).toContain('kann ich jetzt beantworten');
});

test('a failed replay queues nothing', async () => {
  await openCase();
  replay.shadowReplay.mockResolvedValue(passed({ passed: false, usedFacts: [] }));
  await supplyFacts();
  expect(replay.shadowReplay).toHaveBeenCalledTimes(1);
  expect((await noticeTurn(ASKER, 'a1')).block).toBe('');
  expect(await replayQuestions()).toHaveLength(1);
});

test('a failing notice does not break the replay', async () => {
  await openCase();
  replay.shadowReplay.mockResolvedValue(passed());
  const call = broker.call.bind(broker);
  jest
    .spyOn(broker, 'call')
    .mockImplementation((name, ...rest) =>
      name === 'notices.enqueueReplay'
        ? Promise.reject(new Error('synthetic outage'))
        : call(name, ...rest)
    );
  const warn = jest.spyOn(register().logger, 'warn');
  await supplyFacts();
  expect(warn).toHaveBeenCalledWith('Replay notice not queued', { errorClass: 'Error' });
  const admin = { authUser: { tenantId: TENANT, userId: 'admin', roles: ['ROLE_TENANT_ADMIN'] } };
  const [item] = await broker.call('failure-signals.cases', {}, { meta: admin });
  expect(item).toMatchObject({ status: 'resolved_runtime' });
  expect(await replayQuestions()).toEqual([]);
});

describe('delivery checks', () => {
  const enqueue = (extra = {}) =>
    broker.call('notices.enqueueReplay', {
      tenantId: TENANT,
      actorId: 'person-asker',
      caseId: 'case-1',
      askedAt: '2026-12-12T09:00:00.000Z',
      excerpt: 'Wann tagt die Runde Blau?',
      clearance: ['flag-x'],
      ...extra,
    });

  test('deduplicated per case and asking time', async () => {
    expect(await enqueue()).toEqual({ queued: true });
    expect(await enqueue()).toEqual({ queued: false });
    expect(await enqueue({ askedAt: '2026-12-13T09:00:00.000Z' })).toEqual({ queued: true });
  });

  test('not shown under another actor or another tenant', async () => {
    await enqueue();
    expect((await noticeTurn(person('person-other', ['flag-x']), 'o1')).block).toBe('');
    const item = (await notices().read(TENANT, 'person-asker')).queue[0];
    const p = { tenantId: TENANT, actorId: 'person-asker', roles: [], clearance: ['flag-x'] };
    expect(notices().canSeeReplay({ ...p, actorId: 'person-other' }, { ...item })).toBe(false);
    expect(notices().canSeeReplay({ ...p, tenantId: 'synthetic-b' }, { ...item })).toBe(false);
    expect(notices().canSeeReplay(p, { ...item })).toBe(true);
  });

  test('held back while the clearance is narrower than at asking', async () => {
    await enqueue();
    expect((await noticeTurn(person('person-asker'), 'c1')).block).toBe('');
    const later = await noticeTurn(ASKER, 'c2');
    expect(later.block).toContain('Deine Frage vom 12.12. („Wann tagt die Runde Blau?“)');
  });

  test('the notice preference applies', async () => {
    await enqueue();
    await broker.call(
      'notices.setPreference',
      { tenantId: TENANT, actorId: 'person-asker', preference: 'off' },
      { meta: ASKER }
    );
    expect((await noticeTurn(ASKER, 'p1')).block).toBe('');
  });
});

describe('text', () => {
  test('the excerpt is the start of the question, cut at a word boundary', () => {
    expect(questionExcerpt('  Wann   tagt\ndie Runde?  ')).toBe('Wann tagt die Runde?');
    const long = `${'Wortreihe '.repeat(20)}Ende`;
    const excerpt = questionExcerpt(long);
    expect(excerpt.length).toBeLessThanOrEqual(120);
    expect(excerpt).toMatch(/^(?:Wortreihe )+Wortreihe…$/u);
    expect(questionExcerpt(long)).toBe(excerpt);
  });

  test('a quote that would not read as a notice is left out, the date stays', () => {
    expect(
      replayText({ askedAt: '2026-12-01T23:30:00.000Z', excerpt: 'Können Sie mir helfen?' })
    ).toBe(
      'Deine Frage vom 02.12. kann ich jetzt beantworten – inzwischen liegt neues Wissen dazu vor. Stell sie gern noch einmal.'
    );
    expect(replayText({ askedAt: 'kein Datum', excerpt: 'Wann?' })).toBe('');
  });
});
