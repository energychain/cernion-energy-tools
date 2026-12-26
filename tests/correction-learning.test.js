'use strict';

jest.mock('../src/llm-client', () => ({
  generateChat: jest.fn(),
  generateStructured: jest.fn(),
  generateText: jest.fn(),
}));

const path = require('node:path');
const llm = require('../src/llm-client');
const Hitl = require('../services/hitl.service');
const learning = require('../src/correction-learning');
const { applyCaseUpdate, createCaseState, updateCaseState } = require('../src/case-state');
const { updateTurnCaseState } = require('../src/workbench-case-state');
const { createCaseBroker } = require('./helpers/case-linking-broker');

const person = (userId, roles = ['ROLE_ALPHA'], tenantId = 'tenant-a', clearance = []) => ({
  tenantId,
  authUser: { userId, tenantId, roles, sensitivityFlags: clearance },
});
const admin = (tenantId = 'tenant-a') => person('admin-1', ['ROLE_TENANT_ADMIN'], tenantId);
const DRAFT = {
  draftable: true,
  appliesWhen: 'Ein Schreiben widerspricht einem bereits erteilten Bescheid.',
  notWhen: 'Es wird nur eine Kopie erbeten.',
};

let app;
let draft;
let replay;
let prompts;

beforeEach(async () => {
  app = await createCaseBroker();
  app.broker.createService({
    ...Hitl,
    settings: { ...Hitl.settings, dbPath: path.join(app.dir, 'hitl') },
  });
  await app.broker.start();
  prompts = [];
  draft = { ...DRAFT };
  // By default the rule applies to every case with a decision document in its evidence.
  replay = (cases) =>
    cases.map(({ ref, situation }) => ({
      ref,
      applies: situation.evidence.some((item) => item.content.includes('Widerspruch')),
    }));
  llm.generateStructured.mockReset().mockImplementation(async (schema, prompt, options) => {
    const input = JSON.parse(prompt);
    prompts.push({ schema, input, options });
    if (input.task === 'case_rule_draft') return draft;
    if (input.task === 'case_rule_replay')
      return { namesSomeone: false, results: replay(input.cases) };
    return {};
  });
});
afterEach(async () => {
  delete process.env.CET_CORRECTION_LEARNING;
  await app.cleanup();
});

const tasks = () => prompts.map(({ input }) => input.task);
const store = () => app.workbench.store;
const rules = (tenantId = 'tenant-a') => store().listCaseRules({ tenantId });
const settled = (tenantId = 'tenant-a') => learning.settled(app.workbench, tenantId);
const approvals = async (tenantId = 'tenant-a') =>
  (await app.call('hitl.list', {}, admin(tenantId))).items.filter(
    (item) => item.kind === 'case-rule-approval'
  );

const byText = (a, b) => a.localeCompare(b);
let counter = 0;
async function newCase({
  caseType = 'Auskunft',
  content = 'Widerspruch gegen den Bescheid',
  tenantId = 'tenant-a',
  flags = [],
  ruleRefs = [],
} = {}) {
  counter += 1;
  const reference = `SYN-REF-${7000 + counter}`;
  const created = await app.create(
    [{ kind: 'reference-a', value: reference }],
    person('creator-1', ['ROLE_ALPHA'], tenantId, flags),
    flags.length ? { sensitivityFlags: flags } : {}
  );
  const state = applyCaseUpdate(
    createCaseState(),
    {
      workIntent: { object: 'Synthetisches Schreiben', task: 'prüfen', caseType },
      evidence: [
        {
          ref: 'd1',
          kind: 'source_observed',
          source: 'Dokument',
          content: `${content} ${reference}`,
        },
      ],
      identifierUpdates: [
        {
          entity: 'Schreiben',
          observedValue: reference,
          provenance: 'Dokument',
          evidenceRefs: ['d1'],
          relationToTarget: 'target',
          valueForm: 'as_seen',
        },
      ],
    },
    { turn: 1 }
  );
  state.ruleRefs = ruleRefs;
  await store().saveCaseState({ tenantId, caseId: created.cetCaseId, caseState: state });
  return { caseId: created.cetCaseId, reference, tenantId };
}

// The real path: one person corrects, another one reviews.
async function correct(row, { value = 'Beschwerde', reasonKind = 'misclassified' } = {}) {
  const { correction } = await app.call(
    'workbench.cases.correct',
    { caseId: row.caseId, field: 'caseType', value, reasonKind, reason: 'Falsch eingeordnet' },
    person('actor-a', ['ROLE_ALPHA'], row.tenantId)
  );
  const reviewed = await app.call(
    'workbench.cases.reviewCorrection',
    { caseId: row.caseId, correctionId: correction.id, decision: 'approved' },
    person('actor-b', ['ROLE_ALPHA'], row.tenantId)
  );
  await settled(row.tenantId);
  return reviewed;
}

async function propose(tenantId) {
  const first = await newCase({ tenantId });
  const second = await newCase({ tenantId });
  await correct(first);
  await correct(second, { value: ' beschwerde ' });
  return [first, second];
}

async function decide(action, meta = admin()) {
  const [item] = (await approvals()).filter((row) => row.status === 'pending');
  await app.call(`hitl.${action}`, { id: item.id, comment: 'Fachlich geprüft' }, meta);
  // The decision reaches the workbench as an event.
  for (let i = 0; i < 50; i++) {
    const rule = (await rules()).find((row) => row.hitlItemId === item.id);
    if (rule.status !== 'awaiting_approval') return rule;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return null;
}

test('a single approved correction raises no proposal', async () => {
  await correct(await newCase());
  expect(await rules()).toEqual([]);
  expect(prompts).toEqual([]);
});

test('approved corrections of two cases lead to a replayed proposal for the administration', async () => {
  const other = await newCase({ caseType: 'Auskunft', content: 'Bitte um eine Kopie' });
  const affected = await newCase({ caseType: 'Mitteilung' });
  const [first, second] = await propose();

  expect(tasks()).toEqual(['case_rule_draft', 'case_rule_replay']);
  expect(prompts.map(({ options }) => options.phase)).toEqual([
    'correction_learning',
    'correction_replay',
  ]);
  // The replay neither sees which cases were corrected nor the value they had.
  const replayed = JSON.stringify(prompts[1].input.cases);
  expect(replayed).not.toMatch(/beschwerde|auskunft|SYN-CASE/iu);
  expect(prompts[1].input.cases).toHaveLength(4);

  const [item, ...rest] = await approvals();
  expect(rest).toEqual([]);
  expect(item).toMatchObject({
    tenantId: 'tenant-a',
    status: 'pending',
    responsibleRole: 'ROLE_TENANT_ADMIN',
    payload: {
      field: 'caseType',
      appliesWhen: DRAFT.appliesWhen,
      replay: { sources: 2, reproduced: 2, others: 2, wouldChange: [affected.caseId] },
    },
  });
  expect(item.payload.sources.map((row) => row.caseId).sort(byText)).toEqual(
    [first.caseId, second.caseId].sort(byText)
  );
  expect(item.payload.replay.wouldChange).not.toContain(other.caseId);
  // Ids only, nothing quoted from a case.
  expect(JSON.stringify(item.payload)).not.toMatch(/SYN-REF|Widerspruch gegen|Falsch eingeordnet/u);
});

test('new information and a changed situation teach nothing', async () => {
  await correct(await newCase(), { reasonKind: 'new_information' });
  await correct(await newCase(), { reasonKind: 'changed_situation' });
  expect(await rules()).toEqual([]);
});

test('nothing takes effect before the approval; an approved rule reaches the case update', async () => {
  await propose();
  expect(await rules()).toEqual([expect.objectContaining({ status: 'awaiting_approval' })]);
  expect(await learning.approvedRules(app.workbench, 'tenant-a')).toEqual([]);

  expect(await decide('approve')).toMatchObject({ status: 'approved', decidedBy: 'admin-1' });
  const learnedRules = await learning.approvedRules(app.workbench, 'tenant-a');
  llm.generateStructured.mockImplementation(async (schema, prompt) => {
    prompts.push({ schema, input: JSON.parse(prompt) });
    return { workIntent: { object: 'Schreiben', caseType: 'Beschwerde' }, appliedRules: ['L1'] };
  });
  const state = await updateTurnCaseState({
    envelope: { userRequest: 'Bitte einordnen' },
    tenantId: 'tenant-a',
    learnedRules,
  });
  const { schema, input } = prompts.at(-1);
  expect(input.learnedRules.rules).toEqual([
    {
      id: 'L1',
      field: 'caseType',
      value: 'beschwerde',
      appliesWhen: DRAFT.appliesWhen,
      notWhen: DRAFT.notWhen,
    },
  ]);
  expect(schema.properties).toHaveProperty('appliedRules');
  expect(state.ruleRefs).toEqual([
    { ruleId: learnedRules[0].ruleId, field: 'caseType', value: 'beschwerde', turn: 1 },
  ]);
  // A person can see the applied rule with the case.
  const row = await newCase({ ruleRefs: state.ruleRefs });
  const read = await app.call('workbench.cases.state', { caseId: row.caseId });
  expect(read.ruleRefs).toEqual(state.ruleRefs);

  process.env.CET_CORRECTION_LEARNING = 'false';
  expect(await learning.approvedRules(app.workbench, 'tenant-a')).toEqual([]);
});

test('a chat turn of the tenant carries the approved rule into its case update', async () => {
  await propose();
  const turn = async (conversationId, meta) => {
    prompts.length = 0;
    await app.call(
      'workbench.chat',
      { channel: 'open-webui', conversationId, message: 'Synthetisch: Bitte ordne das ein.' },
      meta
    );
    return prompts.find(({ options }) => options.phase === 'case_update').input;
  };
  const situation = {
    concern: 'Schreiben einordnen',
    situation: 'Ein Schreiben liegt vor.',
    participants: [],
    identifiers: [],
    deadlines: [],
    hypotheses: [],
    missingInformation: [],
    requestedAction: { description: 'Einordnen', externalEffect: false, draftRequested: false },
    turnKind: 'work',
    retrievalTerms: [],
    dataNeeds: '',
    outputKind: 'analysis',
  };
  llm.generateStructured.mockImplementation(async (_schema, prompt, options = {}) => {
    if (options.phase === 'case_update') prompts.push({ input: JSON.parse(prompt), options });
    return options.phase === 'case_update' ? {} : situation;
  });
  llm.generateText.mockResolvedValue(
    JSON.stringify({ interpretation: [], expectation: [], nextSteps: [], draft: [] })
  );
  expect(await turn('syn-before', person('actor-c'))).not.toHaveProperty('learnedRules');
  await decide('approve');
  expect((await turn('syn-after', person('actor-c'))).learnedRules.rules).toEqual([
    expect.objectContaining({ field: 'caseType', appliesWhen: DRAFT.appliesWhen }),
  ]);
  expect(await turn('syn-other', person('actor-c', ['ROLE_ALPHA'], 'tenant-b'))).not.toHaveProperty(
    'learnedRules'
  );
});

test('a rejected proposal never applies and its corrections raise no other one', async () => {
  await propose();
  expect(await decide('reject')).toMatchObject({ status: 'rejected' });
  expect(await learning.approvedRules(app.workbench, 'tenant-a')).toEqual([]);
  await correct(await newCase());
  expect(await rules()).toHaveLength(1);
  // Two further cases are a new basis.
  await correct(await newCase());
  expect((await rules()).map((rule) => rule.status).sort(byText)).toEqual([
    'awaiting_approval',
    'rejected',
  ]);
});

test('another tenant neither feeds, sees nor retires a rule', async () => {
  await correct(await newCase());
  await correct(await newCase({ tenantId: 'tenant-b' }));
  expect([...(await rules()), ...(await rules('tenant-b'))]).toEqual([]);

  await correct(await newCase());
  await decide('approve');
  const [rule] = await rules();
  expect(await learning.approvedRules(app.workbench, 'tenant-b')).toEqual([]);
  expect(await app.call('workbench.caseRules.list', {}, admin('tenant-b'))).toEqual({ items: [] });
  expect(await approvals('tenant-b')).toEqual([]);
  await expect(
    app.call(
      'workbench.caseRules.retire',
      { ruleId: rule.ruleId, reason: 'fremd' },
      admin('tenant-b')
    )
  ).rejects.toMatchObject({ code: 404 });
});

test('only the approving role decides, on the item CET created, in its own tenant', async () => {
  await propose();
  const [rule] = await rules();
  const event = {
    kind: 'case-rule-approval',
    status: 'approved',
    tenantId: 'tenant-a',
    itemId: rule.hitlItemId,
    resolvedBy: 'admin-1',
    resolverRoles: ['ROLE_TENANT_ADMIN'],
    payload: { ruleId: rule.ruleId },
  };
  for (const forged of [
    { resolverRoles: undefined },
    { resolverRoles: [] },
    { resolverRoles: ['ROLE_ALPHA', 'full-access'] },
    { resolvedBy: null },
    { tenantId: 'tenant-b' },
    { itemId: 'self-made' },
    { itemId: undefined },
    { kind: 'other' },
  ])
    expect(await learning.decideApproval(app.workbench, { ...event, ...forged })).toBeNull();
  expect((await rules())[0].status).toBe('awaiting_approval');

  // An item of the same kind anyone creates and approves through the API has no effect.
  const { item } = await app.call(
    'hitl.create',
    { kind: 'case-rule-approval', payload: { ruleId: rule.ruleId } },
    admin()
  );
  await app.call('hitl.approve', { id: item.id, comment: 'ok' }, admin());
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect((await rules())[0].status).toBe('awaiting_approval');
  await expect(
    app.call('hitl.approve', { id: rule.hitlItemId, comment: 'ok' }, person('actor-b'))
  ).rejects.toMatchObject({ type: 'HITL_RESOLVER_ROLE_REQUIRED' });
});

test('a draft that does not reproduce the corrections is discarded with its reason', async () => {
  replay = (cases) => cases.map(({ ref }, index) => ({ ref, applies: index === 0 }));
  await propose();
  expect(await rules()).toEqual([
    expect.objectContaining({
      status: 'discarded',
      reason: 'corrections_not_reproduced',
      replay: expect.objectContaining({ sources: 2, reproduced: 1 }),
    }),
  ]);
  expect(await approvals()).toEqual([]);
});

test('a draft with an identifier of a source case is refused and its text not kept', async () => {
  const first = await newCase();
  const second = await newCase();
  draft = {
    ...DRAFT,
    appliesWhen: `Schreiben wie ${second.reference.replaceAll('-', '').toLowerCase()}.`,
  };
  await correct(first);
  await correct(second);
  expect(await rules()).toEqual([
    expect.objectContaining({
      status: 'discarded',
      reason: 'identifier_in_draft',
      refusedBy: 'identifier',
      appliesWhen: '',
      notWhen: '',
    }),
  ]);
  expect(tasks()).toEqual(['case_rule_draft']);
  expect(await approvals()).toEqual([]);
});

test('a draft the replay finds to name someone is refused', async () => {
  llm.generateStructured.mockImplementation(async (_schema, prompt) =>
    JSON.parse(prompt).task === 'case_rule_draft'
      ? draft
      : { namesSomeone: true, results: replay(JSON.parse(prompt).cases) }
  );
  await propose();
  expect(await rules()).toEqual([
    expect.objectContaining({
      status: 'discarded',
      reason: 'identifier_in_draft',
      refusedBy: 'replay_judge',
      appliesWhen: '',
    }),
  ]);
});

test('a flagged case is no source and no comparison', async () => {
  const flagged = await newCase({ flags: ['personal'] });
  const cleared = person('actor-a', ['ROLE_ALPHA'], 'tenant-a', ['personal']);
  const input = {
    caseId: flagged.caseId,
    field: 'caseType',
    value: 'Beschwerde',
    reasonKind: 'misclassified',
    reason: 'Falsch eingeordnet',
  };
  await app.call('workbench.cases.correct', input, cleared);
  await app.call(
    'workbench.cases.reviewCorrection',
    { caseId: flagged.caseId, correctionId: 'EC-1', decision: 'approved' },
    person('actor-b', ['ROLE_ALPHA'], 'tenant-a', ['personal'])
  );
  await correct(await newCase());
  expect(await rules()).toEqual([]);
});

test('a later released correction against an applied rule takes it out of use', async () => {
  await propose();
  await decide('approve');
  const [rule] = await rules();
  const ref = { ruleId: rule.ruleId, field: 'caseType', value: rule.value, turn: 1 };

  // The same correction in a case the rule was not applied to says nothing about the rule, nor
  // does a changed situation.
  await correct(await newCase(), { value: 'Anfrage' });
  await correct(await newCase({ ruleRefs: [ref] }), {
    value: 'Anfrage',
    reasonKind: 'changed_situation',
  });
  expect((await rules()).find((row) => row.ruleId === rule.ruleId).status).toBe('approved');

  const contradicting = await newCase({ ruleRefs: [ref] });
  await correct(contradicting, { value: 'Rückfrage' });
  expect((await rules()).find((row) => row.ruleId === rule.ruleId)).toMatchObject({
    status: 'needs_review',
    reason: 'contradicted_by_correction',
    contradictedBy: { caseId: contradicting.caseId, correctionId: 'EC-1' },
  });
  expect(await learning.approvedRules(app.workbench, 'tenant-a')).toEqual([]);
});

test('the administration lists and retires a rule; others may not', async () => {
  await propose();
  await decide('approve');
  const { items } = await app.call('workbench.caseRules.list', {}, admin());
  expect(items).toEqual([expect.objectContaining({ status: 'approved', inUse: true })]);
  const input = { ruleId: items[0].ruleId, reason: 'Nicht mehr zutreffend' };
  await expect(app.call('workbench.caseRules.list', {}, person('actor-b'))).rejects.toMatchObject({
    code: 403,
  });
  await expect(
    app.call('workbench.caseRules.retire', input, person('actor-b'))
  ).rejects.toMatchObject({ code: 403 });
  const { rule } = await app.call('workbench.caseRules.retire', input, admin());
  expect(rule).toMatchObject({ status: 'retired', inUse: false, reason: 'Nicht mehr zutreffend' });
  expect(await learning.approvedRules(app.workbench, 'tenant-a')).toEqual([]);
  await expect(app.call('workbench.caseRules.retire', input, admin())).rejects.toMatchObject({
    code: 409,
  });
});

test('an unanswered approval request expires and frees its corrections', async () => {
  await propose();
  const [rule] = await rules();
  await app.broker.emit('hitl.item.expired', {
    kind: 'case-rule-approval',
    tenantId: 'tenant-a',
    itemId: rule.hitlItemId,
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect((await rules())[0].status).toBe('expired');
  await correct(await newCase());
  expect((await rules()).map((row) => row.status).sort(byText)).toEqual([
    'awaiting_approval',
    'expired',
  ]);
});

test('the review neither waits for the learning nor fails with it', async () => {
  let release;
  llm.generateStructured.mockImplementation(
    () =>
      new Promise((_resolve, reject) => {
        release = () => reject(new Error('model unavailable'));
      })
  );
  await correct(await newCase());
  const second = await newCase();
  await app.call('workbench.cases.correct', {
    caseId: second.caseId,
    field: 'caseType',
    value: 'Beschwerde',
    reasonKind: 'missing_value',
    reason: 'Fehlte',
  });
  const reviewed = await app.call(
    'workbench.cases.reviewCorrection',
    { caseId: second.caseId, correctionId: 'EC-1', decision: 'approved' },
    person('actor-b')
  );
  expect(reviewed.correction.learning).toBe('released');
  while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
  release();
  await settled();
  expect(await rules()).toEqual([]);

  // A failing store does not reach the review either.
  jest.spyOn(store(), 'listCaseStates').mockRejectedValue(new Error('store unavailable'));
  await expect(correct(await newCase())).resolves.toMatchObject({
    correction: { learning: 'released' },
  });
});

test('switched off, corrections raise no proposal', async () => {
  process.env.CET_CORRECTION_LEARNING = 'false';
  await propose();
  expect(await rules()).toEqual([]);
  expect(prompts).toEqual([]);
});

describe('case update', () => {
  const call = async (input, answer = {}) => {
    const calls = [];
    const state = await updateCaseState(createCaseState(), input, {
      llm: {
        generateStructured: async (schema, prompt) => {
          calls.push({ schema, prompt });
          return answer;
        },
      },
    });
    return { state, ...calls[0] };
  };
  const rule = (index, extra = {}) => ({
    ruleId: `rule-${index}`,
    field: 'caseType',
    value: 'Beschwerde',
    appliesWhen: 'Situation '.repeat(100),
    notWhen: '',
    ...extra,
  });

  test('without approved rules prompt and schema are the ones of today', async () => {
    const input = { message: 'Hallo', processFamilies: ['Familie A'] };
    const plain = await call(input);
    // The keys and their order as the update sends them without learned rules (today since K5).
    expect(Object.keys(JSON.parse(plain.prompt))).toEqual([
      'instruction',
      'today',
      'caseState',
      'message',
      'newEvidence',
      'processFamilies',
      'candidates',
    ]);
    expect(plain.prompt).not.toMatch(/learnedRules|appliedRules|ruleRefs/u);
    expect(JSON.stringify(plain.schema)).not.toContain('appliedRules');
    const empty = await call({ ...input, learnedRules: [] });
    expect(empty.prompt).toBe(plain.prompt);
    expect(empty.schema).toEqual(plain.schema);
    // With rules only their block is added.
    const { learnedRules, ...rest } = JSON.parse(
      (await call({ ...input, learnedRules: [rule(1)] })).prompt
    );
    expect(learnedRules.rules).toHaveLength(1);
    expect(JSON.stringify(rest)).toBe(plain.prompt);
  });

  test('number and length of the rules are bounded', async () => {
    const learnedRules = Array.from({ length: 30 }, (_, index) => rule(index));
    const sent = JSON.parse((await call({ message: 'x', learnedRules })).prompt).learnedRules.rules;
    expect(sent).toHaveLength(12);
    expect(sent[0].appliesWhen.length).toBeLessThanOrEqual(400);
  });

  test('a named rule counts only when the classification follows it', async () => {
    const learnedRules = [rule(1), rule(2, { field: 'organisationRole', value: 'Rolle B' })];
    const { state } = await call(
      { message: 'x', learnedRules },
      {
        workIntent: { caseType: 'Anfrage', organisationRole: 'Rolle B' },
        appliedRules: ['L1', 'L2', 'L9'],
      }
    );
    expect(state.ruleRefs.map((row) => row.ruleId)).toEqual(['rule-2']);
    // The approved value grounds the role although no source of the turn names it.
    expect(state.workIntent.organisationRole).toBe('Rolle B');
    const unnamed = await call(
      { message: 'x', learnedRules },
      { workIntent: { organisationRole: 'Rolle B' }, appliedRules: [] }
    );
    expect(unnamed.state.workIntent.organisationRole).toBe('');
    expect(unnamed.state.ruleRefs).toEqual([]);
  });
});

test('a refusal names the kind of check that hit, never the value', () => {
  const source = {
    caseId: 'case-1',
    state: { roles: [{ holder: 'Team Nord' }], identifiers: [], evidence: [], claims: [] },
    record: null,
    correction: { actorId: 'actor-a', reason: { text: '' } },
  };
  const problem = (draftText, value = 'Wert') =>
    learning.identifierProblem([source], value, draftText);
  expect(problem('Das Team Nord prüft solche Fälle.')).toEqual({
    refused: 'identifier_in_draft',
    check: 'role_holder',
  });
  expect(problem('Wie in case-1.')).toEqual({
    refused: 'identifier_in_draft',
    check: 'case_reference',
  });
  expect(problem('Ein allgemeiner Satz.', 'Team Nord')).toEqual({
    refused: 'identifier_in_value',
    check: 'role_holder',
  });
  expect(problem('Ein allgemeiner Satz.')).toBeNull();
});
