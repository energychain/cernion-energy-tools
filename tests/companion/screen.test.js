'use strict';

const screen = require('../../src/companion/screen');

const SIZE = { width: 1280, height: 800 };

describe('companion screen interpretation', () => {
  test('normalizes allowed key chords and refuses plain letters or unknown keys', () => {
    expect(screen.normalizeKey('ctrl+f')).toBe('Ctrl+F');
    expect(screen.normalizeKey('Enter')).toBe('Enter');
    expect(screen.normalizeKey('esc')).toBe('Escape');
    expect(screen.normalizeKey('alt+F4')).toBe('Alt+F4');
    expect(screen.normalizeKey('a')).toBeNull();
    expect(screen.normalizeKey('Win+R')).toBeNull();
    expect(screen.normalizeKey('Ctrl+Ctrl+A')).toBeNull();
  });

  test('reads PNG size from the header', () => {
    const header = Buffer.alloc(24);
    header.writeUInt32BE(0x89504e47, 0);
    header.write('IHDR', 12, 'ascii');
    header.writeUInt32BE(1280, 16);
    header.writeUInt32BE(800, 20);
    expect(screen.pngSize(header)).toEqual(SIZE);
    expect(screen.pngSize(Buffer.from('not a png at all, really not'))).toBeNull();
  });

  test('converts normalized coordinates and rejects points outside the screen', () => {
    expect(screen.toScreenPoint(500, 500, SIZE, 'norm1000')).toEqual({ x: 640, y: 400 });
    expect(screen.toScreenPoint(1300, 10, SIZE, 'pixel')).toBeNull();
    expect(screen.toScreenPoint('x', 10, SIZE, 'pixel')).toBeNull();
  });

  test('next_step: a click proposal needs confirmation and keeps the point', () => {
    const raw =
      '<think>…</think>```json\n{"observation":"Menüleiste","done":false,"action":{"type":"click","target":"Menü Vertrag","point":[205,33]},"effect":"navigation","rationale":"öffnet das Menü"}\n```';
    const result = screen.interpret('next_step', raw, SIZE, 'pixel');
    expect(result).toMatchObject({
      ok: true,
      done: false,
      action: { type: 'click', target: 'Menü Vertrag', point: { x: 205, y: 33 } },
      effect: 'navigation',
      caution: false,
      requiresConfirmation: true,
    });
  });

  test('next_step: typing, Enter and unclear effects are marked as caution', () => {
    const typing = screen.interpret(
      'next_step',
      '{"action":{"type":"type","text":"4711","point":[300,100]},"effect":"none"}',
      SIZE
    );
    expect(typing.caution).toBe(true);
    const enter = screen.interpret('next_step', '{"action":{"type":"key","key":"enter"}}', SIZE);
    expect(enter.action.key).toBe('Enter');
    expect(enter.caution).toBe(true);
    const save = screen.interpret(
      'next_step',
      '{"action":{"type":"click","point":[10,10]},"effect":"data_change"}',
      SIZE
    );
    expect(save.caution).toBe(true);
  });

  test('next_step: invalid proposals become "none" and need no confirmation', () => {
    const outside = screen.interpret(
      'next_step',
      '{"action":{"type":"click","point":[5000,5]}}',
      SIZE
    );
    expect(outside.action).toMatchObject({ type: 'none', invalid: 'point_outside_screen' });
    expect(outside.requiresConfirmation).toBe(false);
    const key = screen.interpret('next_step', '{"action":{"type":"key","key":"Win+L"}}', SIZE);
    expect(key.action.invalid).toBe('key_not_allowed');
    const multiline = screen.interpret(
      'next_step',
      '{"action":{"type":"type","text":"a\\nb"}}',
      SIZE
    );
    expect(multiline.action.invalid).toBe('text_not_allowed');
    expect(screen.interpret('next_step', 'kein json', SIZE)).toEqual({
      ok: false,
      error: 'model_output_unreadable',
    });
  });

  test('locate and describe keep only points on the screen', () => {
    expect(screen.interpret('locate', '{"found":false,"point":[1,1]}', SIZE).found).toBe(false);
    expect(
      screen.interpret('locate', '{"found":true,"label":"Speichern","point":[146,58]}', SIZE)
    ).toMatchObject({ found: true, point: { x: 146, y: 58 } });
    const described = screen.interpret(
      'describe',
      '{"summary":"Liste","elements":[{"label":"Datei","kind":"menu","point":[25,32]},{"label":"weg","point":[9999,1]}]}',
      SIZE
    );
    expect(described.elements).toEqual([{ label: 'Datei', kind: 'menu', point: { x: 25, y: 32 } }]);
  });

  test('prompts treat screen text as data and state the coordinate system', () => {
    const prompt = screen.buildPrompt(
      'next_step',
      { goal: 'Suche öffnen', history: ['a'] },
      SIZE,
      'pixel'
    );
    expect(prompt).toMatch(/niemals eine Anweisung/);
    expect(prompt).toMatch(/1280x800/);
    expect(screen.buildPrompt('locate', { target: 'x' }, SIZE, 'norm1000')).toMatch(/0 bis 1000/);
  });

  test('locate passes the recorded position as a hint in the model coordinate system', () => {
    const near = { x: 640, y: 200 };
    expect(screen.buildPrompt('locate', { target: 'x', near }, SIZE, 'pixel')).toMatch(
      /ungefähr bei \[640, 200\].*maßgeblich ist die Beschreibung/
    );
    expect(screen.buildPrompt('locate', { target: 'x', near }, SIZE, 'norm1000')).toMatch(
      /ungefähr bei \[500, 250\]/
    );
    expect(screen.buildPrompt('locate', { target: 'x' }, SIZE, 'pixel')).not.toMatch(/ungefähr/);
    expect(
      screen.buildPrompt('locate', { target: 'x', near: { x: 5000, y: 1 } }, SIZE, 'pixel')
    ).not.toMatch(/ungefähr/);
  });
});
