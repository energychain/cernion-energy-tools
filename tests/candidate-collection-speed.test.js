'use strict';

// Candidate collection tempo (conversation core): case loads no longer page through every
// coverage document of the tenant, and the budgeted step shows which part held the budget.

const { auth, createCaseBroker } = require('./helpers/case-linking-broker');
const { principal, visible } = require('../src/domain-router-policy');

const ids = [{ kind: 'reference-a', value: 'ANON-0001' }];
const restrictedOwner = auth('actor-a', ['ROLE_ALPHA'], 'tenant-a', ['restricted']);
// Owner, same-role colleague, other roles, other actor with clearance, foreign tenant.
const principals = {
  owner: restrictedOwner,
  colleague: auth('actor-b'),
  otherRoles: auth('actor-c', ['ROLE_ALPHA', 'ROLE_BETA']),
  clearedOther: auth('actor-x', ['ROLE_OTHER'], 'tenant-a', ['restricted']),
  foreignTenant: auth('actor-d', ['ROLE_ALPHA'], 'tenant-b', ['restricted']),
};

describe('case visibility with lazy team relation', () => {
  let app;
  let documents;
  beforeEach(async () => {
    app = await createCaseBroker();
    const { getFunctionModel } = require('../src/function-model');
    const { configuration } = require('../src/function-coverage');
    const model = getFunctionModel();
    const functionId = model.functions[0].functionId;
    const now = Date.now();
    // Coverage that would put actors a, c and x into one team.
    documents = jest.fn(async (tenantId) =>
      ['actor-a', 'actor-c', 'actor-x'].map((actorId) => ({
        _id: actorId,
        tenantId,
        actorId,
        functionId,
        at: now,
        expiresAt: now + 60000,
        origin: 'observed',
        weight: 1,
        signalClass: 'completed_turn',
        modelSourceHash: model.sourceHash,
      }))
    );
    app.broker.createService({
      name: 'function-coverage',
      settings: { model, clock: () => now },
      created() {
        this.config = configuration();
      },
      methods: { documents },
    });
    await app.broker.start();
  });
  afterEach(async () => {
    await app.cleanup();
  });

  // Which principal may load which case (content and summary) and which cases each one lists.
  async function decisions(cases) {
    const matrix = {};
    for (const [name, meta] of Object.entries(principals)) {
      const p = principal({ meta });
      const outcome = {};
      for (const [label, cetCaseId] of Object.entries(cases)) {
        // A foreign tenant's key does not exist (404); a missing clearance is a 403.
        outcome[label] = await app.router.loadCase(p, cetCaseId).then(
          () => 'allowed',
          () => 'denied'
        );
        outcome[`${label}Summary`] = await app.router
          .loadCase(principal({ meta }), cetCaseId, { summaryOnly: true })
          .then(
            () => 'allowed',
            () => 'denied'
          );
      }
      outcome.listed = (await app.router.visibleStates(principal({ meta })))
        .map((state) => state.cetCaseId)
        .sort((a, b) => a.localeCompare(b));
      matrix[name] = outcome;
    }
    return matrix;
  }

  test('own, team and tenant policies decide exactly as visible() and the team relation does', async () => {
    const open = (await app.create(ids)).cetCaseId;
    const restricted = (
      await app.create(ids, restrictedOwner, { sensitivityFlags: ['restricted'] })
    ).cetCaseId;
    const cases = { open, restricted };
    // Ground truth: the policy function itself, on the stored states.
    const states = Object.fromEntries(
      await Promise.all(
        Object.entries(cases).map(async ([label, id]) => [
          label,
          await app.router.db.get(`tenant-a:${id}`),
        ])
      )
    );
    const expected = Object.fromEntries(
      Object.entries(principals).map(([name, meta]) => {
        const p = principal({ meta });
        const row = {};
        for (const [label, state] of Object.entries(states)) {
          row[label] = visible(p, state) ? 'allowed' : 'denied';
          row[`${label}Summary`] = row[label];
        }
        row.listed = Object.values(states)
          .filter((state) => visible(p, state))
          .map((state) => state.cetCaseId)
          .sort((a, b) => a.localeCompare(b));
        return [name, row];
      })
    );
    expect(expected.owner.listed).toHaveLength(2);
    expect(expected.colleague.listed).toEqual([open]);
    expect(expected.foreignTenant.listed).toEqual([]);

    const byPolicy = {};
    for (const policy of ['own', 'team', 'tenant']) {
      app.policy(policy);
      byPolicy[policy] = await decisions(cases);
    }
    // No configured policy pages through coverage any more (the registry resolves to tenant).
    expect(documents).not.toHaveBeenCalled();

    // The former behaviour: the team relation computed on every load (forced 'team' policy).
    const casePolicy = app.router.casePolicy;
    app.router.casePolicy = (p) => ({ ...casePolicy(p), caseVisibility: 'team' });
    const teamP = principal({ meta: principals.owner });
    await app.router.resolveCaseTeam(teamP);
    expect(teamP.teamActorIds.sort((a, b) => a.localeCompare(b))).toEqual([
      'actor-a',
      'actor-c',
      'actor-x',
    ]);
    byPolicy.computedTeam = await decisions(cases);
    expect(documents).toHaveBeenCalled();

    for (const matrix of Object.values(byPolicy)) expect(matrix).toEqual(expected);
  });

  test('a tenant case load reads no coverage and leaves no team relation', async () => {
    const open = (await app.create(ids)).cetCaseId;
    const p = principal({ meta: principals.colleague });
    await app.router.loadCase(p, open);
    expect(p).toMatchObject({ caseVisibility: 'tenant', teamActorIds: [] });
    expect(documents).not.toHaveBeenCalled();
  });
});

describe('laps of the budgeted stored-material step', () => {
  const { budgetLaps } = require('../src/workbench-conversation-core');
  const recorder = () => {
    const times = {};
    const laps = () => (name) => {
      times[name] = (times[name] || 0) + 1;
    };
    return { times, laps };
  };

  test('a named step still running at the budget end is written once; later laps are dropped', () => {
    const { times, laps } = recorder();
    const bounded = budgetLaps(laps);
    const done = bounded(0, 'scopeCoreProjectSourceMs');
    const hanging = bounded(0, 'scopeCoreCaseSourceMs');
    const unnamed = bounded(0);
    done('scopeCoreProjectSourceMs');
    bounded.expire();
    bounded.expire();
    hanging('scopeCoreCaseSourceMs');
    unnamed('scopeCoreReadMs');
    expect(times).toEqual({ scopeCoreProjectSourceMs: 1, scopeCoreCaseSourceMs: 1 });
  });

  test('a hanging candidate source shows in phaseTimes when the budget ends', async () => {
    jest.resetModules();
    const sources = require('../src/tenant-evidence-sources');
    const { storedEvidence } = require('../src/workbench-conversation-core');
    const never = new Promise(() => {});
    const ctx = {
      broker: {
        getLocalService: (name) =>
          ({
            'project-manifest': { schema: { actions: {} }, settings: {} },
            dataset: { schema: { actions: { evidenceCandidates: {} } } },
          })[name] || null,
      },
      call: jest.fn(async (name) => (name === 'dataset.evidenceCandidates' ? never : [])),
    };
    expect(sources.stepLapName('case', 'Rows')).toBe('scopeCoreCaseRowsMs');
    const { times, laps } = recorder();
    const trace = [];
    await storedEvidence({ settings: { conversationCore: { budgetMs: 30 } } }, ctx, {
      envelope: { userRequest: 'Was liegt zu Fall F-7 vor?', conversationId: 'c' },
      pending: {},
      meta: {},
      situation: { caseSearch: { requested: true } },
      laps,
      trace,
    });
    expect(trace).toEqual([expect.objectContaining({ status: 'timeout' })]);
    expect(times).toEqual({
      scopeCoreProjectSourceMs: 1,
      scopeCoreDatasetSourceMs: 1,
      scopeCoreCandidatesMs: 1,
    });
  });
});
