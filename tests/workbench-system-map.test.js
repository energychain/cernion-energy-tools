'use strict';

// The answer learns the person's applications from what the tenant taught its companion.
const { mapFrom, systemMap, _cache } = require('../src/workbench-system-map');

const states = [
  { _id: 'cs:s1', connectionKey: 'k1', name: 'App: Hauptseite' },
  { _id: 'cs:s2', connectionKey: 'k1', name: 'App: Verträge Suche' },
];
const blocks = [
  {
    connectionKey: 'k1',
    name: 'Verträge öffnen',
    description: 'Öffnet die Suchmaske',
    startStateId: 's1',
    endStateId: 's2',
  },
  {
    connectionKey: 'k1',
    name: 'Alte Version',
    active: false,
    startStateId: 's1',
    endStateId: 's2',
  },
];
const flows = [
  {
    connectionKey: 'k1',
    name: 'Akte',
    description: 'Lädt Verträge und Meldungen',
    inputs: ['Kennung'],
    automatable: false,
    missing: [],
  },
];

beforeEach(() => _cache.clear());

test('names screens, active steps with their screens and flows per application', () => {
  expect(mapFrom(states, blocks, flows)).toEqual({
    systems: [
      {
        screens: ['App: Hauptseite', 'App: Verträge Suche'],
        steps: [
          {
            name: 'Verträge öffnen',
            description: 'Öffnet die Suchmaske',
            from: 'App: Hauptseite',
            to: 'App: Verträge Suche',
          },
        ],
        flows: [
          {
            name: 'Akte',
            description: 'Lädt Verträge und Meldungen',
            inputs: ['Kennung'],
            runsByItself: false,
          },
        ],
      },
    ],
  });
  expect(mapFrom([], [], [])).toBeNull();
});

test('reads the local companion once a minute and stays out without a companion', async () => {
  const companion = {
    findDocs: jest.fn(
      async (tenantId, type) => ({ state: states, block: blocks, flow: [{}] })[type]
    ),
    flowView: jest.fn(async () => flows[0]),
  };
  const ctx = { broker: { getLocalService: () => companion } };
  const env = { COMPANION_ENABLED: 'true' };
  const first = await systemMap(ctx, 't1', { env, now: 1000 });
  expect(first.systems[0].flows[0].name).toBe('Akte');
  await systemMap(ctx, 't1', { env, now: 30_000 });
  expect(companion.findDocs).toHaveBeenCalledTimes(3);
  await systemMap(ctx, 't1', { env, now: 70_000 });
  expect(companion.findDocs).toHaveBeenCalledTimes(6);

  expect(await systemMap(ctx, 't1', { env: {} })).toBeNull();
  expect(await systemMap({ broker: { getLocalService: () => null } }, 't2', { env })).toBeNull();
  const warn = jest.fn();
  const failing = { findDocs: jest.fn().mockRejectedValue(new Error('db')), flowView: jest.fn() };
  expect(
    await systemMap({ broker: { getLocalService: () => failing } }, 't3', {
      env,
      logger: { warn },
    })
  ).toBeNull();
  expect(warn.mock.calls[0][0]).toContain('db');
});

test('the free answer carries the system map rule in its instruction only with a map', () => {
  const { freeAnswerPrompt } = require('../src/workbench-free-answer');
  const { SYSTEM_MAP_RULE } = require('../src/workbench-system-map');
  const withMap = JSON.parse(
    freeAnswerPrompt({ systemMap: { systems: [] }, systemMapRule: SYSTEM_MAP_RULE })
  );
  expect(withMap.instruction).toContain('An einen Fall übergeben');
  expect(withMap.instruction).toContain('nur dann Quelle');
  expect(JSON.parse(freeAnswerPrompt({})).instruction).not.toContain('systemMap');
});
