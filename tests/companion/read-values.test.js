'use strict';

const screen = require('../../src/companion/screen');

const SIZE = { width: 1000, height: 700 };

const answer = {
  dialog: { open: false },
  title: 'Verträge verwalten',
  message: '2 Treffer',
  fields: [
    { label: 'Kennung', value: '10000000001' },
    { label: 'Gültig ab', value: '01.0', unsure: true },
    { label: '', value: 'ohne Beschriftung' },
  ],
  table: {
    columns: ['Vertrag', 'Kennung', 'Status'],
    rows: [
      { cells: ['V-1', '10000000001', 'aktiv'], point: [400, 300] },
      { cells: ['V-2', '10000000002'], point: [400, 330] },
    ],
    moreBelow: false,
    selected: 0,
  },
  buttons: [
    { label: 'Suchen', colour: 'blue', enabled: true },
    { label: 'Neu', colour: 'green' },
    { label: 'Löschen', colour: 'purple', enabled: false },
  ],
};

describe('companion: reading the values a view shows', () => {
  test('fields, rows with their place, buttons with their colour', () => {
    const result = screen.interpret('read_values', JSON.stringify(answer), SIZE, 'pixel');
    expect(result).toEqual({
      ok: true,
      dialog: { open: false, text: '', cancel: null },
      title: 'Verträge verwalten',
      message: '2 Treffer',
      fields: [
        { label: 'Kennung', value: '10000000001' },
        { label: 'Gültig ab', value: '01.0', unsure: true },
      ],
      table: {
        columns: ['Vertrag', 'Kennung', 'Status'],
        rows: [
          { index: 0, cells: ['V-1', '10000000001', 'aktiv'], point: { x: 400, y: 300 } },
          { index: 1, cells: ['V-2', '10000000002'], misaligned: true, point: { x: 400, y: 330 } },
        ],
        moreBelow: false,
        selected: 0,
      },
      buttons: [
        { label: 'Suchen', colour: 'blue', enabled: true },
        { label: 'Neu', colour: 'green', enabled: true },
        // An unknown colour is no colour: the companion treats the button as unclear.
        { label: 'Löschen', colour: null, enabled: false },
      ],
    });
  });

  test('values stay text exactly as read, never numbers', () => {
    const raw = JSON.stringify({
      title: 'X',
      fields: [
        { label: 'Kennung', value: 10000000001 },
        { label: 'Leer', value: null },
      ],
      table: { columns: ['A'], rows: [[7]] },
    });
    const result = screen.interpret('read_values', raw, SIZE, 'pixel');
    expect(result.fields).toEqual([
      { label: 'Kennung', value: '10000000001' },
      { label: 'Leer', value: '' },
    ]);
    expect(result.table.rows[0]).toEqual({ index: 0, cells: ['7'], point: null });
    expect(result.buttons).toEqual([]);
  });

  test('a view without a list has table null; a selected index outside the rows is dropped', () => {
    const none = screen.interpret('read_values', '{"title":"Details","fields":[]}', SIZE, 'pixel');
    expect(none.table).toBeNull();
    const raw = JSON.stringify({
      table: { columns: ['A'], rows: [{ cells: ['1'] }], selected: 5 },
    });
    expect(screen.interpret('read_values', raw, SIZE, 'pixel').table.selected).toBeNull();
  });

  test('an answer cut off keeps the complete fields and rows, and the list goes on', () => {
    const full = JSON.stringify(answer);
    const cutAt = full.indexOf('V-2') + 5;
    const result = screen.interpret('read_values', full.slice(0, cutAt), SIZE, 'pixel');
    expect(result).toMatchObject({
      ok: true,
      cut: true,
      title: 'Verträge verwalten',
      fields: [{ label: 'Kennung' }, { label: 'Gültig ab', unsure: true }],
      table: {
        columns: ['Vertrag', 'Kennung', 'Status'],
        rows: [{ index: 0, cells: ['V-1', '10000000001', 'aktiv'] }],
        moreBelow: true,
      },
      buttons: [],
    });
  });

  test('an answer cut off before any value is unreadable', () => {
    const result = screen.interpret(
      'read_values',
      '{"dialog":{"open":false},"title":"Ver',
      SIZE,
      'pixel'
    );
    expect(result).toEqual({ ok: false, error: 'model_output_unreadable' });
  });

  test('the prompt asks for exact values, no guessing, and names the wanted fields', () => {
    const prompt = screen.buildPrompt(
      'read_values',
      { target: 'Verträge verwalten', wanted: ['Kennung', 'Gültig ab'] },
      SIZE,
      'pixel'
    );
    expect(prompt).toMatch(/Zeichen für Zeichen/u);
    expect(prompt).toMatch(/rate nie/u);
    expect(prompt).toMatch(/Kennung; Gültig ab/u);
    expect(prompt).toMatch(/nie die bestätigende/u);
    expect(prompt).toMatch(/blue, green, yellow, red, grey/u);
  });

  test('describe_mask and read_values take the view title, never the browser tab title', () => {
    for (const task of ['describe_mask', 'read_values']) {
      const prompt = screen.buildPrompt(task, { target: 'Verträge verwalten' }, SIZE, 'pixel');
      expect(prompt).toMatch(/innerhalb der Anwendung/u);
      expect(prompt).toMatch(/nie der Titel des Browser-Tabs/u);
    }
  });

  test('menu_entries counts a chevron on a deeper level as a subgroup', () => {
    const prompt = screen.buildPrompt('menu_entries', { path: ['Abrechnung'] }, SIZE, 'pixel');
    expect(prompt).toMatch(/auf jeder Ebene/u);
    expect(prompt).toMatch(/Untergruppe \(group\)/u);
  });

  test('locate and describe_point name the colour of a button', () => {
    const located = screen.interpret(
      'locate',
      '{"found":true,"label":"Weiter","kind":"button","colour":"green","point":[10,10]}',
      SIZE,
      'pixel'
    );
    expect(located.colour).toBe('green');
    const described = screen.interpret(
      'describe_point',
      '{"label":"Zeile","kind":"row","colour":null}',
      SIZE,
      'pixel'
    );
    expect(described.colour).toBeNull();
    expect(screen.buildPrompt('locate', { target: 'Suchen' }, SIZE, 'pixel')).toMatch(/"colour"/u);
    expect(screen.COLOURS).toContain('blue');
    expect(screen.TASKS).toContain('read_values');
  });
});

describe('companion: a described view names the colour of its buttons', () => {
  test('buttons stay labels for the catalog, buttonColours adds the colour', () => {
    const raw = JSON.stringify({
      dialog: { open: false },
      title: 'Anwendungsfehler verwalten',
      kind: 'search',
      buttons: [
        { label: 'Suchen', colour: 'blue' },
        { label: 'Akzeptieren', colour: 'green' },
        'Hilfe',
      ],
    });
    const result = screen.interpret('describe_mask', raw, SIZE, 'pixel');
    expect(result.buttons).toEqual(['Suchen', 'Akzeptieren', 'Hilfe']);
    expect(result.buttonColours).toEqual([
      { label: 'Suchen', colour: 'blue' },
      { label: 'Akzeptieren', colour: 'green' },
      { label: 'Hilfe', colour: null },
    ]);
    expect(screen.buildPrompt('describe_mask', {}, SIZE, 'pixel')).toMatch(/"colour"/u);
  });
});
