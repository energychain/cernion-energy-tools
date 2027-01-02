'use strict';
jest.mock('../src/workbench-case-state', () => require('./helpers/workbench-case-state-stub'));

jest.mock('../src/llm-client', () => ({ generateStructured: jest.fn(), generateText: jest.fn() }));
const llm = require('../src/llm-client');
const { auth, createCaseBroker } = require('./helpers/case-linking-broker');
const { strongIdentifiers, sameStrongSubject, statusLabel } = require('../src/case-continuation');
const { principal } = require('../src/domain-router-policy');
const ids = [
  { kind: 'reference-a', value: 'ANON-764' },
  { kind: 'reference-b', value: 'ANON-LOC-764' },
];

describe('Case continuation #764 with persisted router and workbench', () => {
  let app;
  const chat = (
    conversationId,
    userRequest = 'Bitte bearbeite ANON-764 und ANON-LOC-764.',
    meta = auth()
  ) =>
    app.call(
      'workbench.chat',
      { channel: 'api', conversationId, userRequest, asyncDelivery: { mode: 'none' } },
      meta
    );
  const candidates = (identifiers = ids, meta = auth()) =>
    app.call('domain-router.cases.continuationCandidates', { identifiers }, meta);
  beforeEach(async () => {
    app = await createCaseBroker();
    llm.generateStructured.mockResolvedValue({
      concern: 'Synthetischen Vorgang bearbeiten.',
      situation: 'Neue synthetische Angaben zum Vorgang.',
      participants: [],
      identifiers: ids,
      deadlines: [],
      hypotheses: [],
      missingInformation: [],
      requestedAction: {
        description: 'Unterlagen prüfen.',
        externalEffect: false,
        draftRequested: false,
      },
      turnKind: 'work',
      retrievalTerms: [],
    });
    llm.generateText.mockResolvedValue(
      JSON.stringify({
        expectation: [],
        interpretation: [
          {
            text: 'Prüfe die neuen Angaben.',
            supported: 'model',
            evidenceIds: [],
            completedAction: false,
            specific: false,
          },
        ],
        nextSteps: [],
        draft: [],
      })
    );
    await app.broker.start();
  });
  afterEach(async () => {
    await app.cleanup();
  });

  // Gate G1: a greeting that only announced a case opened one (with follow-up date and routing) in
  // some runs. A turn without case content opens no case; the next turn with content opens it.
  test('a turn without case content opens no case, the next turn with content does', async () => {
    const situation = await llm.generateStructured();
    const empty = { ...situation, identifiers: [], concern: 'Einen Fall bearbeiten.' };
    let current = empty;
    llm.generateStructured.mockImplementation(async (schema, prompt, options) =>
      options?.phase === 'case_assignment' ? { newCase: false, subject: false, basis: '' } : current
    );
    const greeting = await chat('announce', 'Ich möchte mit Dir einen Fall bearbeiten. Bereit?');
    expect(greeting.cetCaseId).toBeFalsy();
    current = situation;
    const content = await chat('announce');
    expect(content.cetCaseId).toBeTruthy();
  });

  // Gate G1 T1 after #447: the understanding listed the person in the chat as a participant of a
  // mere announcement, and the announcement opened a case.
  test('a participant alone opens no case when the message names no subject', async () => {
    const situation = await llm.generateStructured();
    llm.generateStructured.mockImplementation(async (schema, prompt, options) =>
      options?.phase === 'case_assignment'
        ? { newCase: false, subject: false, basis: '' }
        : { ...situation, identifiers: [], participants: ['Nutzer'], concern: 'Einen Fall.' }
    );
    const greeting = await chat(
      'announce-participant',
      'Ich möchte einen Fall bearbeiten. Bereit?'
    );
    expect(greeting.cetCaseId).toBeFalsy();
  });

  // Gate G1 T1 on #457: the announcement opened no case, but a review day proposed in that turn
  // still followed the answer as "Zum Fall:" notes. Notes about a case need a case.
  test('a turn without a case shows no case notes', async () => {
    const situation = await llm.generateStructured();
    llm.generateStructured.mockImplementation(async (schema, prompt, options) =>
      options?.phase === 'case_assignment'
        ? { newCase: false, subject: false, basis: '' }
        : { ...situation, identifiers: [], concern: 'Einen Fall bearbeiten.' }
    );
    const caseStateStub = require('../src/workbench-case-state');
    const original = caseStateStub.reviewTurnReply;
    caseStateStub.reviewTurnReply = async (reply, state, options = {}) => {
      options.deferred?.push('Wiedervorlage vorgeschlagen: 05.01.2027 für „Angaben erfragen“.');
      return reply;
    };
    try {
      const greeting = await chat('announce-notes', 'Ich möchte mit Dir einen Fall bearbeiten.');
      expect(greeting.cetCaseId).toBeFalsy();
      expect(greeting.responseText).not.toContain('Zum Fall:');
      expect(greeting.responseText).not.toContain('Wiedervorlage');
    } finally {
      caseStateStub.reviewTurnReply = original;
    }
  });

  test('a participant with a named subject still opens a case', async () => {
    const situation = await llm.generateStructured();
    llm.generateStructured.mockImplementation(async (schema, prompt, options) =>
      options?.phase === 'case_assignment'
        ? { newCase: false, subject: true, basis: 'Beschwerde des Lieferanten' }
        : { ...situation, identifiers: [], participants: ['Lieferant'] }
    );
    const opened = await chat('participant-subject', 'Es geht um die Beschwerde des Lieferanten.');
    expect(opened.cetCaseId).toBeTruthy();
  });

  test('an explicit request for a new case without content still gets one', async () => {
    const situation = await llm.generateStructured();
    llm.generateStructured.mockImplementation(async (schema, prompt, options) =>
      options?.phase === 'case_assignment'
        ? { newCase: true, subject: false, basis: 'Leg einen Fall an' }
        : { ...situation, identifiers: [] }
    );
    const opened = await chat('explicit-empty', 'Leg einen Fall an.');
    expect(opened.cetCaseId).toBeTruthy();
  });

  test('an explicit request for a new case gets one and names the own case with the same references', async () => {
    const first = await chat('first');
    const situation = await llm.generateStructured();
    llm.generateStructured.mockImplementation(async (schema, prompt, options) =>
      options?.phase === 'case_assignment'
        ? { requested: true, basis: 'Leg bitte einen neuen Fall' }
        : situation
    );
    const second = await chat(
      'second',
      'Leg bitte einen neuen Fall zu ANON-764 und ANON-LOC-764 an.'
    );
    expect(second.cetCaseId).toBeTruthy();
    expect(second.cetCaseId).not.toBe(first.cetCaseId);
    expect(second.responseText).not.toMatch(/Das gehört zu/u);
    expect(second.responseText).toMatch(
      /Mit denselben Kennungen läuft schon F-\d+ \(.*soll ich das stattdessen dort weiterführen\?/u
    );
    expect(second.responseText.match(/läuft schon/gu)).toHaveLength(1);
  });

  describe('the answer to the suggestion to continue in the existing case', () => {
    const previousCore = process.env.WORKBENCH_CONVERSATION_CORE;
    afterEach(() => {
      if (previousCore === undefined) delete process.env.WORKBENCH_CONVERSATION_CORE;
      else process.env.WORKBENCH_CONVERSATION_CORE = previousCore;
    });
    const offered = async () => {
      process.env.WORKBENCH_CONVERSATION_CORE = 'tenant-a';
      const first = await chat('first');
      const situation = await llm.generateStructured();
      // What the turn action reads in the person's next message.
      let action = 'content';
      llm.generateStructured.mockImplementation(async (schema, prompt, options) => {
        if (options?.phase === 'case_assignment')
          return { requested: true, basis: 'Leg bitte einen neuen Fall' };
        if (options?.phase === 'turn_action') return { action };
        return situation;
      });
      const created = await chat(
        'second',
        'Leg bitte einen neuen Fall zu ANON-764 und ANON-LOC-764 an.'
      );
      expect(created.cetCaseId).not.toBe(first.cetCaseId);
      // A file that reached the new case (e.g. a companion result).
      await require('../src/workbench-document').attachDocuments(
        app.workbench.store,
        { tenantId: 'tenant-a', actorId: 'actor-a', caseId: created.cetCaseId, clearance: [] },
        [{ name: 'Unterlage.csv', text: 'Spalte;Wert\nA;1' }]
      );
      return { first, created, answer: (value) => (action = value) };
    };
    const binding = () =>
      app.workbench.store.resolveConversation(
        { tenantId: 'tenant-a', client: 'api', conversationId: 'second' },
        { optional: true }
      );
    const documents = async (caseId) =>
      (await app.workbench.store.listEvidence({ tenantId: 'tenant-a', caseId }))
        .map((entry) => entry.extracts?.document?.name)
        .filter(Boolean);

    test('case-new-explicit-yes: a yes moves this chat and its files into the existing case', async () => {
      const { first, created, answer } = await offered();
      answer('confirm');
      const reply = await chat('second', 'Ja, mach das.');
      expect(reply.responseText).toMatch(
        /^Ich führe das in F-\d+ weiter; F-\d+ ist geschlossen\.$/u
      );
      expect((await binding()).cetCaseId).toBe(first.cetCaseId);
      const p = principal({ meta: auth() });
      expect((await app.router.loadCase(p, created.cetCaseId)).mergedInto).toBe(first.cetCaseId);
      expect(await documents(first.cetCaseId)).toContain('Unterlage.csv');
      // The new case keeps its own documents and journal: the merge stays reversible.
      expect(await documents(created.cetCaseId)).toContain('Unterlage.csv');
    });

    test('a no, or any other answer, leaves both cases as they are and asks no more', async () => {
      const { first, created, answer } = await offered();
      answer('cancel');
      await chat('second', 'Nein, lass beide.');
      expect((await binding()).cetCaseId).toBe(created.cetCaseId);
      const p = principal({ meta: auth() });
      expect((await app.router.loadCase(p, created.cetCaseId)).mergedInto).toBeUndefined();
      expect(await documents(first.cetCaseId)).not.toContain('Unterlage.csv');
      // The suggestion was asked once: a later confirmation merges nothing.
      answer('confirm');
      await chat('second', 'Ja.');
      expect((await binding()).cetCaseId).toBe(created.cetCaseId);
    });
  });

  test('an explicit new case does not name a case of another person', async () => {
    await chat('first-b', undefined, auth('actor-b'));
    const situation = await llm.generateStructured();
    llm.generateStructured.mockImplementation(async (schema, prompt, options) =>
      options?.phase === 'case_assignment'
        ? { requested: true, basis: 'Leg bitte einen neuen Fall' }
        : situation
    );
    const mine = await chat('mine', 'Leg bitte einen neuen Fall zu ANON-764 und ANON-LOC-764 an.');
    expect(mine.cetCaseId).toBeTruthy();
    expect(mine.responseText).not.toMatch(/läuft schon|Das sieht nach|Das gehört zu/u);
  });

  test('AC01/03/04: fresh chat continues own case, contributes material, binds chat and names case once over three turns', async () => {
    const first = await chat('first');
    const second = await chat('second');
    expect(second.cetCaseId).toBe(first.cetCaseId);
    expect(second.responseText).toMatch(/^Das gehört zu F-\d+ \(/u);
    expect(second.responseText.match(/F-\d+/gu)).toHaveLength(1);
    const third = await chat('second', 'Bitte prüfe auch die neuen Unterlagen.');
    const fourth = await chat('second', 'Was fehlt noch?');
    for (const turn of [second, third, fourth])
      expect(turn.responseText).not.toMatch(/evidence_required|human_review_required/u);
    for (const turn of [third, fourth])
      expect(turn.responseText).not.toMatch(/Das gehört zu|Zu diesen Kennungen|zusammenführen/u);
    const conversation = await app.workbench.store.resolveConversation({
      tenantId: 'tenant-a',
      client: 'api',
      conversationId: 'second',
    });
    expect(conversation.cetCaseId).toBe(first.cetCaseId);
    expect((await candidates()).items).toHaveLength(1);
    const events = (await app.router.eventsDb.allDocs({ include_docs: true })).rows.map(
      ({ doc }) => doc
    );
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'contributed',
          cetCaseId: first.cetCaseId,
          conversationId: 'second',
          material: 'Bitte bearbeite ANON-764 und ANON-LOC-764.',
        }),
      ])
    );
    const state = await app.router.loadCase(principal({ meta: auth() }), first.cetCaseId);
    expect(state.knownContext.situation.identifiers).toEqual(ids);
  });

  // UAT COR-004 on e5fbb8a8: a case named by its case number in a fresh conversation was not
  // continued; the turn opened a new case.
  const otherIds = [{ kind: 'reference-a', value: 'ANON-OTHER-COR4' }];

  test('a case named by its number in a fresh chat is continued without shared identifiers', async () => {
    const first = await chat('named-first');
    const ref = await app.workbench.store.caseDisplayRef({
      tenantId: 'tenant-a',
      caseId: first.cetCaseId,
    });
    const value = await llm.generateStructured();
    llm.generateStructured.mockResolvedValue({ ...value, identifiers: otherIds });
    const next = await chat(
      'named-second',
      `Ergänze in ${ref} die Aufgabe: Lieferschein anfordern.`
    );
    expect(next.cetCaseId).toBe(first.cetCaseId);
    expect(next.responseText).toMatch(new RegExp(`^Das gehört zu ${ref} \\(`, 'u'));
    const unknown = await chat(
      'named-unknown',
      'Ergänze in F-9999 die Aufgabe: Lieferschein anfordern.'
    );
    expect(unknown.cetCaseId).not.toBe(first.cetCaseId);
  });

  test('a named case without clearance is neither continued nor disclosed', async () => {
    const cleared = auth('actor-a', ['ROLE_ALPHA'], 'tenant-a', ['restricted']);
    const existing = await app.create(ids, cleared, { sensitivityFlags: ['restricted'] });
    const ref = await app.workbench.store.caseDisplayRef({
      tenantId: 'tenant-a',
      caseId: existing.cetCaseId,
    });
    const value = await llm.generateStructured();
    llm.generateStructured.mockResolvedValue({ ...value, identifiers: otherIds });
    const next = await chat(
      'named-hidden',
      `Ergänze in ${ref} die Aufgabe: Lieferschein anfordern.`,
      auth('actor-b', ['ROLE_OTHER'])
    );
    expect(next.cetCaseId).not.toBe(existing.cetCaseId);
    expect(next.responseText).not.toMatch(/Das gehört zu|keine Freigabe/u);
  });

  test('AC06: identical duplicates continue newest, propose once and merge only on explicit confirmation', async () => {
    const first = await app.create(ids);
    const second = await app.create(ids);
    const p = principal({ meta: auth() });
    const older = await app.router.loadCase(p, first.cetCaseId);
    older.updatedAt = '2026-01-01T00:00:00.000Z';
    await app.router.saveState(p, older);
    const selected = await chat('duplicates');
    expect(selected.cetCaseId).toBe(second.cetCaseId);
    expect(selected.responseText).toContain('Prüfe die neuen Angaben.');
    expect(selected.responseText).toContain('Weitere offene Fälle');
    expect(selected.responseText).not.toContain('Welchen Fall');
    expect((await candidates()).items).toHaveLength(2);
    const follow = await chat('duplicates', 'Bitte weiter prüfen.');
    expect(follow.responseText).not.toContain('Weitere offene Fälle');
    const merged = await chat('duplicates', 'Fälle zusammenführen');
    expect(merged.merged).toEqual([first.cetCaseId]);
    const state = await app.router.loadCase(p, second.cetCaseId);
    expect(state.mergedCases[0].snapshot.initialRequest).toContain('RAW-CONTENT-PRIVATE');
    expect((await candidates()).items.map((item) => item.cetCaseId)).toEqual([second.cetCaseId]);
    const events = (await app.router.eventsDb.allDocs({ include_docs: true })).rows.map(
      ({ doc }) => doc
    );
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'corrected',
          correction: {
            decision: 'merge_confirmed',
            reason:
              'Vorschlag wegen gleicher starker Kennungen, von der Person ausdrücklich bestätigt',
          },
        }),
      ])
    );
    await expect(
      app.call('domain-router.cases.mergeConfirmed', {
        cetCaseId: second.cetCaseId,
        sourceCaseIds: [first.cetCaseId],
        confirmed: false,
        reason: 'Synthetischer Testgrund',
      })
    ).rejects.toMatchObject({ code: 403 });
  });

  // RFP FR-COR-003: a refused merge names its reason and is audited; nothing is merged.
  test('refused merges name conflict, missing proof and closed cases, and are audited', async () => {
    const target = await app.create(ids);
    const conflict = await app.create([ids[0], { kind: 'reference-b', value: 'ANON-LOC-999' }]);
    const partial = await app.create([ids[0]]);
    const merge = (source) =>
      app.call('domain-router.cases.mergeConfirmed', {
        cetCaseId: target.cetCaseId,
        sourceCaseIds: [source],
        confirmed: true,
        reason: 'Synthetischer Testgrund',
      });
    await expect(merge(conflict.cetCaseId)).rejects.toMatchObject({
      code: 403,
      type: 'IDENTIFIER_CONFLICT',
    });
    await expect(merge(partial.cetCaseId)).rejects.toMatchObject({
      type: 'IDENTIFIER_INSUFFICIENT',
    });
    await expect(merge(target.cetCaseId)).rejects.toMatchObject({ type: 'SAME_CASE' });
    const p = principal({ meta: auth() });
    expect((await app.router.loadCase(p, conflict.cetCaseId)).mergedInto).toBeUndefined();
    const refused = (await app.router.eventsDb.allDocs({ include_docs: true })).rows
      .map(({ doc }) => doc.correction)
      .filter((row) => row?.decision === 'merge_refused')
      .map((row) => row.reason);
    expect(refused).toEqual(
      expect.arrayContaining(['IDENTIFIER_CONFLICT', 'IDENTIFIER_INSUFFICIENT', 'SAME_CASE'])
    );
  });

  // RFP FR-COR-004: merge and separation need a reason, which the audit and the case keep.
  test('merge and separation need a reason, kept in the audit and the merge entry', async () => {
    const first = await app.create(ids);
    const second = await app.create(ids);
    const p = principal({ meta: auth() });
    const params = {
      cetCaseId: second.cetCaseId,
      sourceCaseIds: [first.cetCaseId],
      confirmed: true,
    };
    await expect(app.call('domain-router.cases.mergeConfirmed', params)).rejects.toMatchObject({
      name: 'ValidationError',
    });
    expect((await app.router.loadCase(p, first.cetCaseId)).mergedInto).toBeUndefined();
    await app.call('domain-router.cases.mergeConfirmed', { ...params, reason: 'Gleiche Anfrage' });
    const merged = (await app.router.loadCase(p, second.cetCaseId)).mergedCases[0];
    expect(merged).toMatchObject({ cetCaseId: first.cetCaseId, reason: 'Gleiche Anfrage' });
    await expect(
      app.call('domain-router.cases.unmergeConfirmed', {
        cetCaseId: second.cetCaseId,
        confirmed: true,
      })
    ).rejects.toMatchObject({ name: 'ValidationError' });
    await app.call('domain-router.cases.unmergeConfirmed', {
      cetCaseId: second.cetCaseId,
      confirmed: true,
      reason: 'Verschiedene Lieferstellen',
    });
    const reasons = (await app.router.eventsDb.allDocs({ include_docs: true })).rows
      .map(({ doc }) => doc.correction)
      .filter(Boolean)
      .map((row) => [row.decision, row.reason]);
    expect(reasons).toEqual(
      expect.arrayContaining([
        ['merge_confirmed', 'Gleiche Anfrage'],
        ['unmerge_confirmed', 'Verschiedene Lieferstellen'],
      ])
    );
  });

  // RFP FR-COR-004: a confirmed merge is reversible; the separation is audited.
  test('a confirmed merge can be reversed: the source case is open and independent again', async () => {
    const first = await app.create(ids);
    const second = await app.create(ids);
    const p = principal({ meta: auth() });
    await app.call('domain-router.cases.mergeConfirmed', {
      cetCaseId: second.cetCaseId,
      sourceCaseIds: [first.cetCaseId],
      confirmed: true,
      reason: 'Synthetischer Testgrund',
    });
    expect((await candidates()).items).toHaveLength(1);
    await expect(
      app.call('domain-router.cases.unmergeConfirmed', {
        cetCaseId: second.cetCaseId,
        confirmed: false,
        reason: 'Synthetischer Testgrund',
      })
    ).rejects.toMatchObject({ code: 403 });
    const result = await app.call('domain-router.cases.unmergeConfirmed', {
      cetCaseId: second.cetCaseId,
      confirmed: true,
      reason: 'Synthetischer Testgrund',
    });
    expect(result.restored).toBe(first.cetCaseId);
    expect((await app.router.loadCase(p, first.cetCaseId)).mergedInto).toBeUndefined();
    expect((await app.router.loadCase(p, second.cetCaseId)).mergedCases).toEqual([]);
    expect((await candidates()).items).toHaveLength(2);
    const events = (await app.router.eventsDb.allDocs({ include_docs: true })).rows.map(
      ({ doc }) => doc
    );
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'corrected',
          correction: expect.objectContaining({ decision: 'unmerge_confirmed' }),
        }),
      ])
    );
    // Nothing merged any more: no second reversal.
    await expect(
      app.call('domain-router.cases.unmergeConfirmed', {
        cetCaseId: second.cetCaseId,
        confirmed: true,
        reason: 'Synthetischer Testgrund',
      })
    ).rejects.toMatchObject({ code: 403 });
  });

  test('open choice answers content normally, lasts two turns and expires silently without creating a case', async () => {
    await app.create(ids);
    await app.create([...ids, { kind: 'reference-a', value: 'ANON-OTHER' }]);
    const first = await chat('open');
    expect(first.cetCaseId).toBeUndefined();
    expect(first.responseText).toContain('Prüfe die neuen Angaben.');
    expect(first.responseText).toMatch(/Prüfe[\s\S]*Welchen Fall/u);
    const p = principal({ meta: auth() });
    const read = () =>
      require('../src/workbench-conversation').readTurn(app.workbench.conversationsDb, p, {
        channel: 'api',
        conversationId: 'open',
      });
    const next = await chat('open', 'Welche Unterlagen sollte ich prüfen?');
    expect(next.responseText).toContain('Prüfe die neuen Angaben.');
    expect(next.responseText).not.toMatch(/Welchen Fall|Bitte antworte mit/u);
    expect((await read()).caseSelection.remainingTurns).toBe(1);
    const last = await chat('open', 'Bitte erkläre die nächsten Schritte.');
    expect(last.cetCaseId).toBeUndefined();
    expect((await read()).caseSelection).toBeNull();
    const later = await chat('open', 'Bitte weiter bearbeiten.');
    expect(later.cetCaseId).toBeUndefined();
    expect(later.responseText).not.toContain('Welchen Fall');
    expect((await candidates()).items).toHaveLength(2);
  });

  test('choice includes distinct processes once even when duplicates are newest', async () => {
    const different = await app.create([...ids, { kind: 'reference-a', value: 'ANON-DISTINCT' }]);
    await app.create(ids);
    await app.create(ids);
    await app.create(ids);
    const response = await chat('groups');
    expect(response.cetCaseId).toBeUndefined();
    const turn = await require('../src/workbench-conversation').readTurn(
      app.workbench.conversationsDb,
      principal({ meta: auth() }),
      { channel: 'api', conversationId: 'groups' }
    );
    expect(turn.caseSelection.items).toHaveLength(2);
    expect(turn.caseSelection.items.some((item) => item.cetCaseId === different.cetCaseId)).toBe(
      true
    );
    const continued = await chat('groups', '1');
    expect(continued.responseText).toContain('Weitere offene Fälle');
  });

  test('knowledge followup retains original material and allows explicit selection on the second turn', async () => {
    const first = await app.create(ids);
    await app.create([...ids, { kind: 'reference-a', value: 'ANON-OTHER-KNOWLEDGE' }]);
    await chat('knowledge-choice');
    const original = llm.generateStructured.getMockImplementation();
    llm.generateStructured.mockResolvedValue({
      ...(await original()),
      turnKind: 'knowledge',
      concern: 'Der Nutzer fragt nach Prüfschritten.',
      identifiers: [],
    });
    const answer = await chat('knowledge-choice', 'Was bedeutet diese Prüfung?');
    expect(answer.cetCaseId).toBeUndefined();
    expect(answer.responseText).toContain('Prüfe die neuen Angaben.');
    const ref = await app.workbench.store.caseDisplayRef({
      tenantId: 'tenant-a',
      caseId: first.cetCaseId,
    });
    const chosen = await chat('knowledge-choice', ref);
    expect(chosen.cetCaseId).toBe(first.cetCaseId);
    const events = (await app.router.eventsDb.allDocs({ include_docs: true })).rows.map(
      ({ doc }) => doc
    );
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'contributed',
          material: 'Bitte bearbeite ANON-764 und ANON-LOC-764.',
        }),
      ])
    );
  });

  test('legacy descriptions reject conversation metatext without inventing an editor', () => {
    const summary = require('../src/case-linking').caseSummary({
      actorId: 'actor-a',
      updatedAt: '2026-01-01T00:00:00.000Z',
      typedIdentifiers: ids,
      knownContext: {
        situation: {
          concern: 'Der Nutzer fragt nach dem Stand.',
          situation: 'Der Nutzer fragt nach Unterlagen.',
        },
      },
    });
    expect(summary.summary).not.toContain('Der Nutzer fragt');
    expect(summary.summary).toContain('ANON-764');
    expect(summary.lastEditedBy).toBeUndefined();
  });

  test('description remains from the first understanding across later concern changes', async () => {
    const first = await chat('stable');
    const before = (await candidates()).items[0].summary;
    const original = llm.generateStructured.getMockImplementation();
    llm.generateStructured.mockResolvedValue({
      ...(await original()),
      concern: 'Der Nutzer fragt nach dem Stand.',
      situation: 'Der Nutzer fragt nach weiteren Unterlagen.',
    });
    await chat('stable', 'Bitte prüfe weiter.');
    const item = (await candidates()).items.find((item) => item.cetCaseId === first.cetCaseId);
    expect(item.summary).toBe(before);
    expect(item.summary).not.toContain('Der Nutzer fragt');
    const detail = await app.call('workbench.cases.get', { caseId: first.cetCaseId });
    const list = await app.call('workbench.cases.list', {});
    expect(detail.title).toBe(before);
    expect(list.items.find((entry) => entry.caseId === first.cetCaseId).title).toBe(before);
    const resumed = await chat('stable-resume');
    expect(resumed.responseText).not.toMatch(/Der Nutzer fragt|Belege fehlen/u);
  });

  test('AC02: explicit new creates exactly one independent case from the offered material', async () => {
    const first = await app.create(ids);
    await app.create([...ids, { kind: 'reference-a', value: 'ANON-OTHER' }]);
    await chat('new');
    const result = await chat('new', 'neu');
    expect(result.cetCaseId).not.toBe(first.cetCaseId);
    expect((await candidates()).items).toHaveLength(3);
    expect(result.responseText).not.toContain('Das gehört zu');
    expect(
      (await app.router.loadCase(principal({ meta: auth() }), result.cetCaseId)).knownContext
        .situation.identifiers
    ).toEqual(ids);
  });

  test('AC05: weak features, generic snippets and response codes never create subject links or candidates', async () => {
    const weak = [
      { kind: 'ort', value: 'Exampleville' },
      { kind: 'plz', value: '00000' },
      { kind: 'name', value: 'Person Example' },
      { kind: 'rejection_reason', value: 'X00' },
      { kind: 'reference', value: '12' },
      { kind: 'status', value: 'active' },
      { kind: 'date', value: '2030-01-01' },
      { kind: 'capacity', value: '100' },
    ];
    expect(strongIdentifiers(weak)).toEqual([]);
    await app.create(weak);
    const second = await app.create(weak);
    expect(second.relatedCases).toEqual([]);
    expect((await candidates(weak)).items).toEqual([]);
    expect(
      strongIdentifiers(ids, {
        'reference-a': { strength: 'weak' },
        'reference-b': { strength: 'strong' },
      })
    ).toEqual([ids[1]]);
    const knownReferences = [
      { kind: 'process_reference', value: 'ANON-PROC' },
      { kind: 'Lokations-ID', value: 'ANON-LOC' },
    ];
    expect(strongIdentifiers(knownReferences)).toEqual(knownReferences);
    expect(strongIdentifiers([{ kind: 'custom-reference', value: 'ANON' }])).toEqual([]);
    expect(strongIdentifiers(ids, { 'reference-a': { strength: 'strong' } })).toEqual([ids[0]]);
    expect(
      sameStrongSubject(ids, [{ ...ids[0], value: 'OTHER' }, ids[1]], {
        'reference-a': { strength: 'strong' },
        'reference-b': { strength: 'strong' },
      })
    ).toBe(false);
    expect(statusLabel('internal_unknown_enum')).toBe('Bearbeitungsstand noch offen');
  });

  test('AC07: foreign tenant is invisible; teams and legacy settings do not divide tenant cases; clearance still applies', async () => {
    app.policy('team');
    await app.create(ids);
    expect((await candidates(ids, auth('actor-b'))).items).toHaveLength(1);
    expect(
      (await candidates(ids, auth('actor-b', ['ROLE_ALPHA', 'ROLE_BETA']))).items
    ).toHaveLength(1);
    expect((await candidates(ids, auth('actor-b', ['ROLE_ALPHA'], 'tenant-b'))).items).toEqual([]);
    app.policy('own');
    expect((await candidates(ids, auth('actor-b'))).items).toHaveLength(1);
    app.policy('team');
    const privateCase = await app.create(
      [{ kind: 'reference-a', value: 'SECRET-764' }],
      auth('actor-a', ['ROLE_ALPHA'], 'tenant-a', ['sensitive']),
      { sensitivityFlags: ['sensitive'] }
    );
    expect(privateCase.cetCaseId).toBeTruthy();
    expect(
      (await candidates([{ kind: 'reference-a', value: 'SECRET-764' }], auth('actor-b'))).items
    ).toHaveLength(0);
    expect(
      (
        await candidates(
          [{ kind: 'reference-a', value: 'SECRET-764' }],
          auth('actor-b', ['ROLE_OTHER'], 'tenant-a', ['sensitive'])
        )
      ).items
    ).toHaveLength(1);
  });

  test('AC07: missing any case clearance prevents visibility, hints and continuation in the same tenant', async () => {
    const cleared = auth('actor-a', ['ROLE_ALPHA'], 'tenant-a', ['restricted', 'confidential']);
    const existing = await app.create(ids, cleared, {
      sensitivityFlags: ['restricted', 'confidential'],
    });
    for (const flags of [[], ['restricted'], ['confidential']]) {
      const colleague = auth('actor-b', ['ROLE_OTHER'], 'tenant-a', flags);
      expect((await candidates(ids, colleague)).items).toEqual([]);
      expect(
        (await app.call('domain-router.cases.searchIdentifiers', { query: 'ANON-764' }, colleague))
          .items
      ).toEqual([]);
      await expect(
        app.call('workbench.cases.get', { caseId: existing.cetCaseId }, colleague)
      ).rejects.toMatchObject({ code: 403 });
    }
    const next = await chat('no-clearance', undefined, auth('actor-b', ['ROLE_OTHER']));
    expect(next.cetCaseId).not.toBe(existing.cetCaseId);
    expect(next.responseText).not.toMatch(/Das gehört zu|Zu diesen Kennungen|zusammenführen/u);
    const events = (await app.router.eventsDb.allDocs({ include_docs: true })).rows.map(
      ({ doc }) => doc
    );
    expect(
      events.filter(
        (event) => event.kind === 'contributed' && event.cetCaseId === existing.cetCaseId
      )
    ).toEqual([]);
    const state = await app.router.loadCase(principal({ meta: cleared }), existing.cetCaseId);
    expect(state.actorId).toBe('actor-a');
    expect(
      (
        await candidates(
          ids,
          auth('actor-c', ['ROLE_OTHER'], 'tenant-a', ['restricted', 'confidential'])
        )
      ).items
    ).toEqual(expect.arrayContaining([expect.objectContaining({ cetCaseId: existing.cetCaseId })]));
  });

  test('closed cases cannot be continued; concurrent fresh chats from different tenant actors create one case', async () => {
    const old = await app.create(ids);
    const state = await app.router.loadCase(principal({ meta: auth() }), old.cetCaseId);
    state.disposition = 'closed';
    await app.router.saveState(principal({ meta: auth() }), state);
    expect((await candidates()).items).toEqual([]);
    const metas = [auth(), auth('actor-b', ['ROLE_OTHER'])];
    const turns = await Promise.all([
      chat('parallel-a', undefined, metas[0]),
      chat('parallel-b', undefined, metas[1]),
    ]);
    const opened = turns.findIndex((turn) => turn.cetCaseId);
    const asked = 1 - opened;
    expect(turns[opened].cetCaseId).not.toBe(old.cetCaseId);
    // The colleague who comes second is asked before joining the case the first one opened.
    expect(turns[asked].cetCaseId).toBeUndefined();
    expect(turns[asked].responseText).toContain('Soll ich dort weitermachen');
    const joined = await chat(['parallel-a', 'parallel-b'][asked], '1', metas[asked]);
    expect(joined.cetCaseId).toBe(turns[opened].cetCaseId);
    expect((await candidates()).items).toHaveLength(1);
  });

  test('unknown generic attributes do not auto-continue unrelated cases', async () => {
    const situation = await llm.generateStructured.getMockImplementation()();
    llm.generateStructured.mockResolvedValue({
      ...situation,
      identifiers: [
        { kind: 'status', value: 'active' },
        { kind: 'capacity', value: '100' },
      ],
    });
    const first = await chat('attributes-a', 'Bitte bearbeite die Angaben active und 100.');
    const second = await chat('attributes-b', 'Bitte bearbeite die Angaben active und 100.');
    expect(first.cetCaseId).toBeTruthy();
    expect(second.cetCaseId).toBeTruthy();
    expect(second.cetCaseId).not.toBe(first.cetCaseId);
    expect(second.responseText).not.toMatch(/Das gehört zu|zusammenführen/iu);
  });

  test('one slow answer does not block a different tenant colleague chat or create duplicate cases', async () => {
    const answer = llm.generateText.getMockImplementation();
    const situation = await llm.generateStructured.getMockImplementation()();
    const otherIds = ids.map((id) => ({ ...id, value: `${id.value}-OTHER` }));
    llm.generateStructured
      .mockResolvedValueOnce(situation)
      .mockResolvedValueOnce({ ...situation, identifiers: otherIds });
    let release, entered;
    const blocked = new Promise((resolve) => {
      release = resolve;
    });
    const answering = new Promise((resolve) => {
      entered = resolve;
    });
    llm.generateText.mockImplementationOnce(async (...args) => {
      entered();
      await blocked;
      return answer(...args);
    });
    const slow = chat('slow-answer');
    await answering;
    let timeout;
    try {
      const fast = await Promise.race([
        chat(
          'fast-answer',
          'Bitte bearbeite ANON-764-OTHER und ANON-LOC-764-OTHER.',
          auth('actor-b')
        ),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Independent chat blocked by answer')), 2500);
        }),
      ]);
      expect(fast.cetCaseId).toBeTruthy();
      expect((await candidates()).items).toHaveLength(1);
    } finally {
      clearTimeout(timeout);
      release();
      await slow;
    }
    expect((await candidates(otherIds)).items).toHaveLength(1);
  });

  test('AC02: selection shows at most three candidates newest first and does not ask again on invalid input', async () => {
    const records = [];
    for (let i = 0; i < 4; i++)
      records.push(await app.create([...ids, { kind: 'reference-a', value: `ANON-PROCESS-${i}` }]));
    for (const [index, record] of records.entries()) {
      const state = await app.router.loadCase(principal({ meta: auth() }), record.cetCaseId);
      state.updatedAt = `2026-01-0${index + 1}T00:00:00.000Z`;
      await app.router.saveState(principal({ meta: auth() }), state);
    }
    const prompt = await chat('limited');
    const turn = await require('../src/workbench-conversation').readTurn(
      app.workbench.conversationsDb,
      principal({ meta: auth() }),
      { channel: 'api', conversationId: 'limited' }
    );
    expect(turn.caseSelection.items.map((item) => item.cetCaseId)).toEqual(
      records
        .slice(1)
        .reverse()
        .map((item) => item.cetCaseId)
    );
    expect(prompt.responseText.match(/F-\d+/gu)).toHaveLength(3);
    const invalid = await chat('limited', '4');
    expect(invalid.responseText).not.toContain('?');
    const result = await chat('limited', '1');
    expect(result.cetCaseId).toBe(records[3].cetCaseId);
  });

  test('tenant-wide continuation preserves the creator and material author across people, roles and legacy flags', async () => {
    const first = await app.create(ids);
    const p = principal({ meta: auth() });
    const legacy = await app.router.loadCase(p, first.cetCaseId);
    delete legacy.caseVisibility;
    await app.router.db.put(legacy);
    const other = auth('actor-b', ['ROLE_OTHER']);
    const question = await chat('colleague', undefined, other);
    expect(question.cetCaseId).toBeUndefined();
    expect(question.responseText).toContain('angelegt von actor-a');
    expect(question.responseText).toContain('Soll ich dort weitermachen');
    const result = await chat('colleague', '1', other);
    expect(result.cetCaseId).toBe(first.cetCaseId);
    expect(result.responseText).toContain('angelegt von actor-a');
    expect((await app.router.loadCase(principal({ meta: other }), first.cetCaseId)).actorId).toBe(
      'actor-a'
    );
    const events = (await app.router.eventsDb.allDocs({ include_docs: true })).rows.map(
      ({ doc }) => doc
    );
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'contributed',
          actorId: 'actor-b',
          cetCaseId: first.cetCaseId,
        }),
      ])
    );
  });

  test('AC03: expiring turn memory does not repeat an assignment notice', async () => {
    await chat('ttl-first');
    const assigned = await chat('ttl-second');
    const assistance = require('../src/workbench-conversation');
    const p = principal({ meta: auth() });
    const envelope = { channel: 'api', conversationId: 'ttl-second' };
    const pending = await assistance.readTurn(app.workbench.conversationsDb, p, envelope);
    await app.workbench.conversationsDb.put({ ...pending, expiresAt: 1 });
    const follow = await chat('ttl-second');
    expect(follow.cetCaseId).toBe(assigned.cetCaseId);
    expect(follow.responseText).not.toContain('Das gehört zu');
  });

  test('failed audit prevents foreign candidate disclosure and failed merge audit prevents mutation', async () => {
    app.policy('team');
    const first = await app.create(ids);
    const second = await app.create(ids);
    const audit = jest
      .spyOn(app.router, 'auditCaseAccess')
      .mockRejectedValue(new Error('Synthetic audit unavailable'));
    await expect(candidates(ids, auth('actor-b'))).rejects.toThrow('Synthetic audit unavailable');
    await expect(
      app.call('domain-router.cases.mergeConfirmed', {
        cetCaseId: first.cetCaseId,
        sourceCaseIds: [second.cetCaseId],
        confirmed: true,
        reason: 'Synthetischer Testgrund',
      })
    ).rejects.toThrow('Synthetic audit unavailable');
    audit.mockRestore();
    expect((await candidates()).items).toHaveLength(2);
    expect(
      (await app.router.loadCase(principal({ meta: auth() }), first.cetCaseId)).mergedCases
    ).toBeUndefined();
  });

  test('one shared strong identifier is insufficient when the process reference differs', async () => {
    await app.create(ids);
    expect((await candidates([{ ...ids[0], value: 'OTHER-PROCESS' }, ids[1]])).items).toEqual([]);
    expect((await candidates([{ kind: 'other-type', value: ids[0].value }])).items).toEqual([]);
  });

  test('continuation preserves the case delivery client across a fresh conversation', async () => {
    const first = await app.create(ids, auth(), {
      asyncDelivery: { mode: 'poll', clientId: 'original-client', supportedEventTypes: [] },
    });
    const result = await chat('delivery');
    expect(result.cetCaseId).toBe(first.cetCaseId);
    expect(
      (await app.router.loadCase(principal({ meta: auth() }), first.cetCaseId)).asyncDelivery
        .clientId
    ).toBe('original-client');
  });

  test('tenant colleagues can explicitly merge duplicates created by different people; closed cases remain excluded', async () => {
    const first = await app.create(ids);
    const second = await app.create(ids, auth('actor-b', ['ROLE_OTHER']));
    const result = await app.call(
      'domain-router.cases.mergeConfirmed',
      {
        cetCaseId: first.cetCaseId,
        sourceCaseIds: [second.cetCaseId],
        confirmed: true,
        reason: 'Synthetischer Testgrund',
      },
      auth('actor-c', ['ROLE_ANOTHER'])
    );
    expect(result.merged).toEqual([second.cetCaseId]);
    const p = principal({ meta: auth() });
    const state = await app.router.loadCase(p, first.cetCaseId);
    state.lastClassification.readinessState = 'completed';
    await app.router.saveState(p, state);
    expect((await candidates()).items).toEqual([]);
    await expect(
      app.call(
        'domain-router.cases.mergeConfirmed',
        { cetCaseId: first.cetCaseId, sourceCaseIds: [second.cetCaseId], confirmed: true },
        auth('actor-d', ['ROLE_ALPHA'], 'tenant-b')
      )
    ).rejects.toBeDefined();
  });

  test('AC04: enum text in generated answer or case descriptions uses the central readable mapping', async () => {
    llm.generateText.mockResolvedValue(
      JSON.stringify({
        expectation: [],
        interpretation: [
          {
            text: 'Der Stand ist evidence_required und human_review_required.',
            supported: 'model',
            evidenceIds: [],
            completedAction: false,
            specific: false,
          },
        ],
        nextSteps: [],
        draft: [],
      })
    );
    const first = await chat('enums-a');
    const p = principal({ meta: auth() });
    const state = await app.router.loadCase(p, first.cetCaseId);
    state.knownContext.situation.situation = 'Status evidence_required';
    await app.router.saveState(p, state);
    const second = await chat('enums-b');
    expect(second.responseText).not.toMatch(/evidence_required|human_review_required/u);
    expect(second.responseText).toContain('Belege fehlen');
  });

  test('case evidence requires sensitivity clearance as well as the authenticated tenant', async () => {
    const { canViewEvidence, safeEvidenceRef } = require('../src/workbench-evidence');
    const evidence = {
      tenantId: 'tenant-a',
      evidenceId: 'synthetic-evidence',
      caseId: 'synthetic-case',
      sensitivityLevel: 'restricted',
      label: 'Synthetischer Beleg',
      status: 'attached',
    };
    expect(canViewEvidence(evidence, [], 'tenant-a')).toBe(false);
    expect(canViewEvidence(evidence, ['restricted'], 'tenant-a')).toBe(true);
    expect(canViewEvidence(evidence, ['restricted'], 'tenant-b')).toBe(false);
    expect(safeEvidenceRef(evidence, { tenantId: 'tenant-a' }).redacted).toBe(true);
    expect(
      safeEvidenceRef(evidence, { tenantId: 'tenant-a', clearance: ['restricted'] }).label
    ).toBe('Synthetischer Beleg');
    expect(
      safeEvidenceRef(evidence, { tenantId: 'tenant-b', clearance: ['restricted'] }).redacted
    ).toBe(true);
  });
});

describe('stored case identifiers (UAT COR-003/004 on d616b630)', () => {
  test('an empty identifier list from the client does not wipe the understood identifiers', async () => {
    const app = await createCaseBroker();
    await app.broker.start();
    try {
      const created = await app.call('domain-router.classify', {
        userRequest: 'Synthetischer Vorgang',
        disableKnowledgeRouting: true,
        knownContext: {
          identifiers: [],
          situation: { situation: 'Synthetisch.', identifiers: ids },
        },
      });
      const state = await app.router.loadCase(principal({ meta: auth() }), created.cetCaseId);
      expect(state.typedIdentifiers.map((row) => row.kind)).toEqual(['reference-a', 'reference-b']);
    } finally {
      await app.cleanup();
    }
  });
});

describe('explicit request for a new case', () => {
  const { explicitNewCase } = require('../src/workbench-case-continuation');
  const p = { tenantId: 'tenant-a' };
  const client = (result) => ({ generateStructured: jest.fn().mockResolvedValue(result) });

  test('counts only a request the model backs with a verbatim part of the message', async () => {
    const message = 'Leg bitte einen neuen Fall zu ANON-764 an.';
    expect(
      await explicitNewCase(
        p,
        message,
        client({ requested: true, basis: 'Leg bitte einen neuen Fall' })
      )
    ).toBe(true);
    expect(
      await explicitNewCase(
        p,
        message,
        client({ requested: true, basis: 'Neuer Vorgang gewünscht' })
      )
    ).toBe(false);
    expect(await explicitNewCase(p, message, client({ requested: false, basis: '' }))).toBe(false);
    const failing = { generateStructured: jest.fn().mockRejectedValue(new Error('400')) };
    expect(await explicitNewCase(p, message, failing)).toBe(false);
    expect(failing.generateStructured.mock.calls[0][2]).toMatchObject({
      phase: 'case_assignment',
      tenantId: 'tenant-a',
    });
  });
});

describe('case content of a turn', () => {
  const { caseContent } = require('../src/workbench-case-continuation');

  test('structured fields decide, not the wording', () => {
    const none = {
      identifiers: [],
      participants: [],
      deadlines: [],
      risks: [],
      requestedAction: { description: 'Einen Fall beginnen', externalEffect: false },
      caseReference: '',
    };
    expect(caseContent(none, {})).toBe(false);
    // Participants alone are left to the semantic subject check: the person in the chat is
    // listed among them as well.
    expect(caseContent({ ...none, participants: ['Nutzer'] }, {})).toBe(false);
    expect(
      caseContent(
        { ...none, participants: ['Lieferant'], identifiers: [{ kind: 'MaLo', value: 'x' }] },
        {}
      )
    ).toBe(true);
    expect(caseContent({ ...none, identifiers: [{ kind: 'MaLo', value: 'x' }] }, {})).toBe(true);
    expect(caseContent({ ...none, risks: ['Frist läuft ab'] }, {})).toBe(true);
    expect(caseContent({ ...none, caseReference: 'F-1' }, {})).toBe(true);
    expect(caseContent({ ...none, requestedOutput: { requested: true } }, {})).toBe(true);
    expect(caseContent(none, { documents: [{ name: 'a.pdf' }] })).toBe(true);
  });
});

describe('subject of a turn without case content', () => {
  const { caseSubject } = require('../src/workbench-case-continuation');
  const p = { tenantId: 'tenant-a' };
  const client = (result) => ({ generateStructured: jest.fn().mockResolvedValue(result) });

  test('a named subject or an explicit request counts only with a verbatim basis', async () => {
    const message = 'Ordne die Temperatur im Depot West ein.';
    const basis = 'Temperatur im Depot West';
    expect(await caseSubject(p, message, client({ newCase: false, subject: true, basis }))).toBe(
      true
    );
    expect(
      await caseSubject(p, message, client({ newCase: false, subject: true, basis: 'Lager' }))
    ).toBe(false);
    expect(
      await caseSubject(p, 'Guten Morgen!', client({ newCase: false, subject: false, basis: '' }))
    ).toBe(false);
    // On a failure the turn keeps the earlier behaviour.
    const failing = { generateStructured: jest.fn().mockRejectedValue(new Error('400')) };
    expect(await caseSubject(p, message, failing)).toBe(true);
    expect(failing.generateStructured.mock.calls[0][2]).toMatchObject({
      phase: 'case_assignment',
      tenantId: 'tenant-a',
    });
  });
});
