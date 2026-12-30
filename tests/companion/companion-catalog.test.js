'use strict';

const path = require('path');
const os = require('os');
const { ServiceBroker } = require('moleculer');

process.env.COMPANION_DB_PATH = path.join(os.tmpdir(), `cernion-companion-catalog-${Date.now()}`);

const llm = require('../../src/llm-client');
const screen = require('../../src/companion/screen');
const catalog = require('../../src/companion/catalog');
const CompanionService = require('../../services/companion.service');

const SIZE = { width: 1000, height: 700 };
const CONN = 'rds.example.test / ||App';
const authed = (tenantId = 'tenant-a', userId = 'user-1') => ({
  meta: { tenantId, authUser: { userId, tenantId, roles: [] } },
});

describe('companion: reading menus and views while exploring', () => {
  test('a menu answer cut off by the output limit keeps its complete entries', () => {
    const full = JSON.stringify({
      menuOpen: true,
      trigger: null,
      entries: [
        { label: 'Aufgaben {neu}', kind: 'group', point: [20, 40] },
        {
          label: 'Aufgaben verwalten',
          kind: 'entry',
          opens: 'view',
          parent: 'Aufgaben {neu}',
          point: [60, 70],
        },
        { label: 'Abrechnung', kind: 'entry', opens: 'view', point: [20, 100] },
      ],
    });
    const cutAt = full.indexOf('Abrechnung') + 4;
    const result = screen.interpret('menu_entries', full.slice(0, cutAt), SIZE, 'pixel');
    expect(result).toMatchObject({ ok: true, menuOpen: true, cut: true });
    expect(result.entries.map((e) => [e.label, e.parent])).toEqual([
      ['Aufgaben {neu}', null],
      ['Aufgaben verwalten', 'Aufgaben {neu}'],
    ]);
    // Complete answers are not marked; other tasks are not salvaged.
    expect(screen.interpret('menu_entries', full, SIZE, 'pixel').cut).toBeUndefined();
    expect(screen.interpret('describe_mask', full.slice(0, cutAt), SIZE, 'pixel')).toEqual({
      ok: false,
      error: 'model_output_unreadable',
    });
    expect(screen.interpret('menu_entries', '{"menuOpen": true, "entr', SIZE, 'pixel').ok).toBe(
      false
    );
    // A menu read writes less than the minute a proxy waits allows.
    expect(screen.maxTokens('menu_entries')).toBeLessThan(screen.maxTokens('describe_mask'));
    expect(screen.buildPrompt('menu_entries', { path: [] }, SIZE, 'pixel')).toMatch(
      /Nur bei action und unclear begründet "reason"/
    );
  });

  test('menu entries: only an explicit "view" counts as opening a view', () => {
    const raw = JSON.stringify({
      menuOpen: true,
      entries: [
        { label: 'Marktkommunikation', kind: 'group', point: [60, 80], towardTarget: true },
        {
          label: 'Übertragungen',
          kind: 'entry',
          opens: 'view',
          reason: 'Liste',
          parent: 'Marktkommunikation',
          point: [80, 110],
        },
        { label: 'Jetzt senden', kind: 'entry', opens: 'action', point: [80, 140] },
        { label: 'Werkzeuge', kind: 'entry', opens: 'maybe', point: [80, 170] },
        { label: 'Außerhalb', kind: 'entry', opens: 'view', point: [5000, 10] },
      ],
    });
    const result = screen.interpret('menu_entries', raw, SIZE, 'pixel');
    expect(result.menuOpen).toBe(true);
    expect(result.entries.map((e) => [e.label, e.kind, e.opens])).toEqual([
      ['Marktkommunikation', 'group', null],
      ['Übertragungen', 'entry', 'view'],
      ['Jetzt senden', 'entry', 'action'],
      ['Werkzeuge', 'entry', 'unclear'],
    ]);
    expect(result.entries[0].towardTarget).toBe(true);
    // Under which group an entry sits: null on the top level.
    expect(result.entries.map((e) => e.parent)).toEqual([null, 'Marktkommunikation', null, null]);
  });

  test('menu entries: an entry others are placed under is a group', () => {
    const raw = JSON.stringify({
      menuOpen: true,
      entries: [
        { label: 'Netz', kind: 'entry', opens: 'view', expanded: true, point: [60, 80] },
        {
          label: 'Netzverträge suchen',
          kind: 'entry',
          opens: 'view',
          parent: 'netz',
          point: [80, 110],
        },
      ],
    });
    const result = screen.interpret('menu_entries', raw, SIZE, 'pixel');
    expect(result.entries.map((e) => [e.label, e.kind, e.opens])).toEqual([
      ['Netz', 'group', null],
      ['Netzverträge suchen', 'entry', 'view'],
    ]);
  });

  test('menu entries: a collapsed menu names where it unfolds', () => {
    const raw = '{"menuOpen": false, "trigger": [8, 300], "entries": []}';
    expect(screen.interpret('menu_entries', raw, SIZE, 'pixel')).toMatchObject({
      menuOpen: false,
      trigger: { x: 8, y: 300 },
      entries: [],
    });
    const prompt = screen.buildPrompt(
      'menu_entries',
      { path: ['Marktkommunikation'], targets: ['Übertragungen verwalten'] },
      SIZE,
      'pixel'
    );
    expect(prompt).toMatch(/direkt unter „Marktkommunikation“/u);
    expect(prompt).toMatch(/Übertragungen verwalten/u);
    expect(prompt).toMatch(/Darüberfahren|darüber fährt/u);
  });

  test('describe mask: dialog with its cancel button, criteria, columns, the tab close cross', () => {
    const raw = JSON.stringify({
      dialog: { open: true, text: 'Alle als gelesen markieren?', cancel: [520, 400] },
      title: 'Anwendungsfehler',
      kind: 'search',
      criteria: [
        { label: 'Datum', input: 'date' },
        { label: 'Art', input: 'dropdown' },
      ],
      buttons: ['Suchen'],
      columns: ['Fehler', 'Datum'],
      close: [300, 40],
      features: ['Reiter Anwendungsfehler'],
    });
    expect(screen.interpret('describe_mask', raw, SIZE, 'pixel')).toMatchObject({
      dialog: { open: true, cancel: { x: 520, y: 400 } },
      title: 'Anwendungsfehler',
      criteria: [
        { label: 'Datum', input: 'date' },
        { label: 'Art', input: 'other' },
      ],
      columns: ['Fehler', 'Datum'],
      close: { x: 300, y: 40 },
    });
    const prompt = screen.buildPrompt('describe_mask', {}, SIZE, 'pixel');
    expect(prompt).toMatch(/nicht das x eines Browser-Tabs/u);
    expect(prompt).toMatch(/nie die bestätigende/u);
  });

  test('a menu read names one level only, so a long unfolded menu fits the output limit', () => {
    const root = screen.buildPrompt('menu_entries', { path: [] }, SIZE, 'pixel');
    expect(root).toMatch(/Nenne nur die Einträge der obersten Ebene/u);
    expect(root).toMatch(/Eingerückte Einträge aufgeklappter Gruppen lässt du weg/u);
    const below = screen.buildPrompt(
      'menu_entries',
      { path: ['Netz', 'Stammdaten'] },
      SIZE,
      'pixel'
    );
    expect(below).toMatch(/Nenne nur „Stammdaten“ selbst und die Einträge, die direkt unter/u);
    expect(below).toMatch(/Einträge anderer Gruppen und tieferer Ebenen lässt du weg/u);
    for (const prompt of [root, below]) {
      expect(prompt).not.toMatch(/sichtbare Einträge anderer, aufgeklappter Gruppen/u);
    }
  });

  test('a menu read: menuOpen does not depend on the path, a group stays a group next to an unfolded one', () => {
    const below = screen.buildPrompt(
      'menu_entries',
      { path: ['Marktkommunikation'] },
      SIZE,
      'pixel'
    );
    expect(below).toMatch(
      /menuOpen sagt nur, ob das Hauptmenü überhaupt ausgeklappt zu sehen ist – unabhängig vom genannten Pfad/u
    );
    expect(below).toMatch(/anders aufgeklappt als angegeben, bleibt menuOpen=true/u);
    expect(below).toMatch(/bleibt group, auch wenn gerade eine Nachbargruppe aufgeklappt ist/u);
  });

  test('hover is a pointer step without caution', () => {
    const raw = '{"action":{"type":"hover","target":"Menüleiste links","point":[8,300]}}';
    const result = screen.interpret('next_step', raw, SIZE, 'pixel');
    expect(result.action).toMatchObject({ type: 'hover', point: { x: 8, y: 300 } });
    expect(result.caution).toBe(false);
  });

  test('learned searches keep labels only: newest per kind and field, value-like items dropped', () => {
    const first = catalog.mergeSearchBy(
      [],
      [
        {
          idKind: 'MaLo',
          field: 'Marktlokation',
          button: 'Suchen',
          buttonColour: 'blue',
          worked: false,
          at: 't1',
        },
        { idKind: 'MeLo', field: 'Messlokation', button: 'Suchen', worked: true, value: 'DE0001' },
        { idKind: 'MaLo', field: '51238696700' },
        { field: 'ohne Art' },
      ]
    );
    expect(first).toHaveLength(2);
    expect(first[1]).not.toHaveProperty('value');
    const next = catalog.mergeSearchBy(first, [
      {
        idKind: 'malo',
        field: 'Marktlokation',
        button: 'Suchen',
        worked: true,
        at: 't2',
        resultColumns: ['Status'],
      },
    ]);
    expect(next.map((search) => [search.idKind, search.worked, search.at])).toEqual([
      ['MeLo', true, null],
      ['malo', true, 't2'],
    ]);
    const many = Array.from({ length: 14 }, (_, i) => ({ idKind: `Art ${i}`, field: 'Feld' }));
    expect(catalog.mergeSearchBy(next, many)).toHaveLength(10);
  });

  test('an entry once judged to start an action is never opened later', () => {
    expect(catalog.strictestOpens('action', 'view')).toBe('action');
    expect(catalog.strictestOpens('view', 'unclear')).toBe('unclear');
    expect(catalog.strictestOpens(undefined, 'view')).toBe('view');
    expect(catalog.strictestOpens(null, 'whatever')).toBe('unclear');
  });
});

describe('companion catalog service', () => {
  const broker = new ServiceBroker({ logger: false });
  broker.createService(CompanionService);
  const previous = process.env.COMPANION_ENABLED;

  beforeAll(() => broker.start());
  afterAll(async () => {
    await broker.stop();
    process.env.COMPANION_ENABLED = previous;
  });
  beforeEach(() => {
    process.env.COMPANION_ENABLED = 'true';
    jest.restoreAllMocks();
  });

  test('entries, openings and views make up the catalog; actions are left for the person', async () => {
    await broker.call(
      'companion.catalogEntries',
      {
        connectionKey: CONN,
        entries: [
          { path: ['Marktkommunikation'], kind: 'group' },
          { path: ['Marktkommunikation', 'Übertragungen verwalten'], kind: 'entry', opens: 'view' },
          { path: ['Marktkommunikation', 'Jetzt senden'], kind: 'entry', opens: 'action' },
        ],
      },
      authed()
    );
    const opened = await broker.call(
      'companion.catalogOpening',
      {
        connectionKey: CONN,
        path: ['Marktkommunikation', 'Übertragungen verwalten'],
        result: 'opened',
        via: 'menu',
        mask: {
          title: 'Übertragungen verwalten',
          kind: 'search',
          criteria: [{ label: 'Zeitraum von', input: 'date' }],
          columns: ['Übertragung', 'Status'],
        },
      },
      authed()
    );
    expect(opened.entry.status).toBe('opened');
    expect(opened.mask.routes).toEqual([
      { via: 'menu', path: ['Marktkommunikation', 'Übertragungen verwalten'] },
    ]);
    // Reached through the application search as well: a second route, same view.
    await broker.call(
      'companion.catalogOpening',
      {
        connectionKey: CONN,
        result: 'opened',
        via: 'search',
        searchTerm: 'Übertragungen',
        mask: { title: 'Übertragungen verwalten' },
      },
      authed()
    );
    // A later reading calling the action entry a view does not make it openable.
    await broker.call(
      'companion.catalogEntries',
      {
        connectionKey: CONN,
        entries: [{ path: ['Marktkommunikation', 'Jetzt senden'], kind: 'entry', opens: 'view' }],
      },
      authed()
    );
    const view = await broker.call('companion.getCatalog', { connectionKey: CONN }, authed());
    expect(view.entries).toHaveLength(3);
    expect(view.forPerson.map((e) => e.path.at(-1))).toEqual(['Jetzt senden']);
    expect(view.masks).toHaveLength(1);
    expect(view.masks[0]).toMatchObject({
      title: 'Übertragungen verwalten',
      criteria: [{ label: 'Zeitraum von', input: 'date' }],
      opened: 2,
    });
    expect(view.masks[0].routes.map((r) => r.via)).toEqual(['menu', 'search']);
    expect(view.log[0]).toMatchObject({
      path: ['Marktkommunikation', 'Übertragungen verwalten'],
      result: 'opened',
      mask: 'Übertragungen verwalten',
    });

    // Another tenant sees nothing of it.
    const other = await broker.call(
      'companion.getCatalog',
      { connectionKey: CONN },
      authed('tenant-b')
    );
    expect(other.entries).toHaveLength(0);
    expect(other.masks).toHaveLength(0);
  });

  test('the person releases a held-back entry; later readings do not hold it back again', async () => {
    const path = ['Marktkommunikation', 'Jetzt senden'];
    const { entry } = await broker.call(
      'companion.releaseEntry',
      { connectionKey: CONN, path },
      authed()
    );
    expect(entry).toMatchObject({ opens: 'view', released: true });
    await broker.call(
      'companion.catalogEntries',
      { connectionKey: CONN, entries: [{ path, kind: 'entry', opens: 'action' }] },
      authed()
    );
    const view = await broker.call('companion.getCatalog', { connectionKey: CONN }, authed());
    expect(view.forPerson).toHaveLength(0);
    await expect(
      broker.call(
        'companion.releaseEntry',
        { connectionKey: CONN, path: ['Gibt', 'es nicht'] },
        authed()
      )
    ).rejects.toMatchObject({ code: 404 });
  });

  test('a wish is routed to a known view; unclear wishes route nowhere', async () => {
    const spy = jest
      .spyOn(llm, 'generateStructured')
      .mockResolvedValueOnce({
        maskTitle: '„Übertragungen verwalten“',
        reason: 'gemeint sind die Übertragungen',
      })
      .mockResolvedValueOnce({ maskTitle: '' });
    const routed = await broker.call(
      'companion.routeToMask',
      { connectionKey: CONN, goal: 'Öffne die Übertragungen' },
      authed()
    );
    expect(routed.mask.title).toBe('Übertragungen verwalten');
    expect(routed.mask.routes[0].via).toBe('menu');
    expect(spy.mock.calls[0][1]).toMatch(/- „Übertragungen verwalten“/u);
    const none = await broker.call(
      'companion.routeToMask',
      { connectionKey: CONN, goal: 'Mach Kaffee' },
      authed()
    );
    expect(none.mask).toBeNull();
    const empty = await broker.call(
      'companion.routeToMask',
      { connectionKey: 'other-connection', goal: 'Öffne die Übertragungen' },
      authed()
    );
    expect(empty).toEqual({ mask: null, reason: 'no_views_known' });
  });

  test('a view keeps the searches learned on it, never the searched values', async () => {
    const SEARCH_CONN = 'rds.example.test / ||Search';
    const saved = await broker.call(
      'companion.catalogOpening',
      {
        connectionKey: SEARCH_CONN,
        result: 'opened',
        mask: {
          title: 'Zählpunktübersicht',
          searchBy: [
            {
              idKind: 'MeLo',
              field: 'Zählpunkt',
              button: 'Suchen',
              buttonColour: 'blue',
              resultColumns: ['Zählpunkt', 'Status'],
              worked: true,
              at: '2026-01-01T00:00:00.000Z',
              value: 'DE000000000000000000000000000001',
            },
          ],
        },
      },
      authed()
    );
    expect(saved.mask.searchBy).toEqual([
      {
        idKind: 'MeLo',
        field: 'Zählpunkt',
        button: 'Suchen',
        buttonColour: 'blue',
        resultColumns: ['Zählpunkt', 'Status'],
        worked: true,
        at: '2026-01-01T00:00:00.000Z',
      },
    ]);
    // Opened again without a search: the learned search stays.
    await broker.call(
      'companion.catalogOpening',
      { connectionKey: SEARCH_CONN, result: 'opened', mask: { title: 'Zählpunktübersicht' } },
      authed()
    );
    const view = await broker.call(
      'companion.getCatalog',
      { connectionKey: SEARCH_CONN },
      authed()
    );
    const mask = view.masks.find((item) => item.title === 'Zählpunktübersicht');
    expect(mask.searchBy).toHaveLength(1);
    expect(JSON.stringify(mask)).not.toContain('DE000000');
  });

  test('an opening needs a path or a view; the catalog is deletable per connection', async () => {
    await expect(
      broker.call('companion.catalogOpening', { connectionKey: CONN, result: 'failed' }, authed())
    ).rejects.toMatchObject({ code: 422, type: 'OPENING_EMPTY' });
    const forgotten = await broker.call(
      'companion.forgetCatalog',
      { connectionKey: CONN },
      authed()
    );
    expect(forgotten.deleted).toBe(4);
    const view = await broker.call('companion.getCatalog', { connectionKey: CONN }, authed());
    expect(view.entries).toHaveLength(0);
  });
});
