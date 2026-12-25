'use strict';

const { applyOrgRoute, processFamilies } = require('../src/org-routing');
const { applyCaseUpdate, createCaseState, envelopeOf, readinessOf } = require('../src/case-state');

const resolved = {
  version: 3,
  at: '2026-12-04T08:00:00.000Z',
  primary: { function: 'Abrechnung', absent: true },
  acting: { function: 'Kundenservice Backoffice', as: 'deputy' },
  deputies: [{ function: 'Kundenservice Backoffice' }],
  competences: [{ function: 'Messdatenmanagement' }],
  escalation: 'Leitung Kundenservice',
  gaps: [],
};

const billingCase = () =>
  applyCaseUpdate(createCaseState(), {
    workIntent: {
      object: 'Abrechnungsfrage zu Zähler SYN-Z-1',
      task: 'klären',
      processFamily: 'Abrechnung',
      caseType: 'Klärfall',
    },
  });

test('the organisation model names the responsible function and the alternatives (FR-ROU-005)', async () => {
  const call = jest.fn(async (action, params) => {
    if (action === 'org-model.current')
      return {
        model: { assignments: [{ processFamily: 'Abrechnung' }, { processFamily: 'Messwesen' }] },
      };
    expect(params).toMatchObject({ processFamily: 'Abrechnung', caseType: 'Klärfall' });
    return resolved;
  });
  expect(await processFamilies({ call }, {})).toEqual(['Abrechnung', 'Messwesen']);
  const before = billingCase();
  expect(envelopeOf(before).route.ownerGap).toBe(true);
  const state = await applyOrgRoute({ call }, {}, before);
  const route = envelopeOf(state).route;
  expect(route).toMatchObject({
    primary: 'Kundenservice Backoffice',
    alternatives: ['Messdatenmanagement'],
    basis: 'Organisationsmodell v3',
    actingAs: 'deputy',
    escalation: 'Leitung Kundenservice',
    ownerGap: false,
  });
  // With a responsible function the case is no longer held in triage for its owner.
  expect(readinessOf(state).missing).not.toContain('eine benannte zuständige Stelle');
});

test('the model leads, an otherwise named route stays as alternative; no model keeps the gap', async () => {
  const named = applyCaseUpdate(createCaseState(), {
    workIntent: { object: 'x', task: 'y', processFamily: 'Abrechnung', primaryRoute: 'Team Nord' },
  });
  const state = await applyOrgRoute({ call: async () => resolved }, {}, named);
  const route = envelopeOf(state).route;
  expect(route.primary).toBe(resolved.acting.function);
  expect(route.alternatives).toContain('Team Nord');
  expect(route.basis).toMatch(/^Organisationsmodell v/u);
  const empty = await applyOrgRoute({ call: async () => ({ version: 0 }) }, {}, billingCase());
  expect(envelopeOf(empty).route.ownerGap).toBe(true);
  const failing = await applyOrgRoute(
    {
      call: async () => {
        throw new Error('no service');
      },
    },
    {},
    billingCase()
  );
  expect(envelopeOf(failing).route.ownerGap).toBe(true);
  expect(
    await processFamilies(
      {
        call: async () => {
          throw new Error('x');
        },
      },
      {}
    )
  ).toEqual([]);
});

test('the route names the absent function and who holds the decision right (UAT ROU-005)', async () => {
  const withDecision = {
    ...resolved,
    competences: [{ function: 'Teamleitung Abrechnung', rights: ['decide', 'gate'] }],
  };
  const state = await applyOrgRoute({ call: async () => withDecision }, {}, billingCase());
  expect(envelopeOf(state).route).toMatchObject({
    primary: 'Kundenservice Backoffice',
    actingAs: 'deputy',
    absentFunction: 'Abrechnung',
    decisionBy: ['Teamleitung Abrechnung'],
    escalation: 'Leitung Kundenservice',
    ownerGap: false,
  });
});

test('a model in force without a responsible function leaves the case open (UAT AI-004)', async () => {
  const unresolved = {
    version: 2,
    primary: null,
    acting: null,
    deputies: [],
    competences: [],
    escalation: '',
    gaps: ['owner_gap'],
  };
  const guessed = applyCaseUpdate(createCaseState(), {
    workIntent: {
      object: 'Baulärm',
      task: 'weiterleiten',
      processFamily: 'Netzbetrieb',
      primaryRoute: 'Netzbetrieb',
    },
  });
  const state = await applyOrgRoute({ call: async () => unresolved }, {}, guessed);
  expect(envelopeOf(state).route).toMatchObject({
    primary: '',
    ownerGap: true,
    alternatives: ['Netzbetrieb'],
  });
});

// Mitdenken: a colleague names the responsibility once. The answer after it, with the same route,
// does not open with it again; a changed route is named again (BK-USL blind test, synthetic).
test('a route an earlier answer named is marked, a changed one is not', async () => {
  const { recordRouteNamed, caseStateView } = require('../src/case-state');
  const state = await applyOrgRoute({ call: async () => resolved }, {}, billingCase());
  expect(envelopeOf(state).route.alreadyNamed).toBe(false);
  recordRouteNamed(state, '');
  expect(envelopeOf(state).route.alreadyNamed).toBe(false);
  recordRouteNamed(state, 'Antwort mit der Zuständigkeit.');
  expect(envelopeOf(state).route.alreadyNamed).toBe(true);
  expect(caseStateView(state).envelope.route.alreadyNamed).toBe(true);
  const same = await applyOrgRoute({ call: async () => resolved }, {}, state);
  expect(envelopeOf(same).route.alreadyNamed).toBe(true);
  const changed = await applyOrgRoute(
    { call: async () => ({ ...resolved, escalation: 'Teamleitung Abrechnung' }) },
    {},
    state
  );
  expect(envelopeOf(changed).route.alreadyNamed).toBe(false);
  // Without a route from the organisation model nothing is marked.
  const plain = billingCase();
  recordRouteNamed(plain, 'Antwort.');
  expect(envelopeOf(plain).route).not.toHaveProperty('alreadyNamed');
});
