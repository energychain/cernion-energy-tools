'use strict';

const screen = require('../../src/companion/screen');

const SIZE = { width: 1280, height: 800 };

describe('companion screen interpretation', () => {
  const instruct = (data) => screen.interpret('instruct', JSON.stringify(data), SIZE, 'pixel');

  test('an instruction becomes exactly its steps, filling a field replaces by default', () => {
    const result = instruct({
      kind: 'instruction',
      steps: [
        { type: 'click', target: "Menü 'Vertrag'", effect: 'navigation' },
        { type: 'type', target: "Feld 'Zählpunkt'", text: '12345', effect: 'none' },
        { type: 'type', target: 'Notiz', text: ' ergänzt', replace: false },
        { type: 'key', key: 'enter', target: 'Tastatur' },
      ],
    });
    expect(result.kind).toBe('instruction');
    expect(result.rejected).toEqual([]);
    expect(result.steps.map((step) => step.type)).toEqual(['click', 'type', 'type', 'key']);
    expect(result.steps[0]).toMatchObject({ target: "Menü 'Vertrag'", caution: false });
    const unknownClick = instruct({ kind: 'instruction', steps: [{ type: 'click', target: 'A' }] });
    expect(unknownClick.steps[0]).toMatchObject({ effect: 'unknown', caution: false });
    const save = instruct({
      kind: 'instruction',
      steps: [{ type: 'click', target: 'Speichern', effect: 'data_change' }],
    });
    expect(save.steps[0].caution).toBe(true);
    expect(result.steps[1]).toMatchObject({ text: '12345', replace: true, caution: true });
    expect(result.steps[2].replace).toBe(false);
    expect(result.steps[3]).toMatchObject({ key: 'Enter', target: null, caution: true });
    expect(result.steps[0].point).toBeUndefined();
  });

  test('scrolling until an element is visible is one step without caution', () => {
    const result = instruct({
      kind: 'instruction',
      steps: [
        {
          type: 'scroll',
          target: 'Liste unter Element',
          direction: 'down',
          until: 'Eintrag Werk_NETZ_SWU',
          effect: 'unknown',
        },
      ],
    });
    expect(result.steps).toEqual([
      expect.objectContaining({
        type: 'scroll',
        target: 'Liste unter Element',
        direction: 'down',
        until: 'Eintrag Werk_NETZ_SWU',
        caution: false,
      }),
    ]);
    const prompt = screen.buildPrompt('instruct', { instruction: 'Scrolle bis X' }, SIZE, 'pixel');
    expect(prompt).toMatch(/gehört dieses Element in "until"/);
    const locate = screen.buildPrompt(
      'locate',
      { target: 'Liste unter Element', purpose: 'scroll' },
      SIZE,
      'pixel'
    );
    expect(locate).toMatch(/mitten im scrollbaren Inhalt/);
  });

  test('one unusable step blocks the whole instruction', () => {
    const result = instruct({
      kind: 'instruction',
      steps: [
        { type: 'click', target: 'Speichern' },
        { type: 'click' },
        { type: 'key', key: 'Win+R' },
        { type: 'type', target: 'Feld', text: 'a\nb' },
      ],
    });
    expect(result.steps).toEqual([]);
    expect(result.rejected).toEqual([
      { index: 1, reason: 'target_missing' },
      { index: 2, reason: 'key_not_allowed' },
      { index: 3, reason: 'text_not_allowed' },
    ]);
    const tooMany = instruct({
      kind: 'instruction',
      steps: Array.from({ length: 11 }, () => ({ type: 'wait' })),
    });
    expect(tooMany.steps).toEqual([]);
    expect(tooMany.rejected[0].reason).toBe('too_many_steps');
  });

  test('goals, questions and unclear messages are told apart without steps', () => {
    expect(instruct({ kind: 'goal', steps: [{ type: 'click', target: 'x' }] })).toMatchObject({
      kind: 'goal',
      steps: [],
    });
    expect(instruct({ kind: 'instruction', steps: [] }).kind).toBe('goal');
    expect(instruct({ kind: 'something' }).kind).toBe('goal');
    expect(instruct({ kind: 'question', answer: 'Im Feld steht 12345.' })).toMatchObject({
      kind: 'question',
      answer: 'Im Feld steht 12345.',
    });
  });

  test('block start and end are recognised with title and note', () => {
    expect(
      instruct({ kind: 'block_start', title: 'Schleupen öffnen', note: 'braucht Anmeldung' })
    ).toMatchObject({
      kind: 'block_start',
      title: 'Schleupen öffnen',
      note: 'braucht Anmeldung',
      steps: [],
    });
    expect(instruct({ kind: 'block_end', note: 'für die Aufgabenliste' })).toMatchObject({
      kind: 'block_end',
      note: 'für die Aufgabenliste',
    });
    expect(
      instruct({ kind: 'block_next', title: 'Mandant wählen', note: 'endet im Login' })
    ).toMatchObject({
      kind: 'block_next',
      title: 'Mandant wählen',
      note: 'endet im Login',
      steps: [],
    });
    const open = screen.buildPrompt(
      'instruct',
      { instruction: 'fertig', blockOpen: true },
      SIZE,
      'pixel'
    );
    expect(open).toMatch(/Gerade wird ein Baustein aufgezeichnet/);
    expect(screen.buildPrompt('instruct', { instruction: 'x' }, SIZE, 'pixel')).toMatch(
      /Gerade wird kein Baustein aufgezeichnet/
    );
  });

  test('a captured state matches only a known id and carries no more than eight features', () => {
    const known = [{ id: 'abc', name: 'Schleupen: Aufgabenübersicht', features: ['Reiter aktiv'] }];
    const capture = (data) =>
      screen.interpret('capture_state', JSON.stringify(data), SIZE, 'pixel', {
        knownStates: known,
      });
    expect(capture({ matchId: 'abc', name: 'Schleupen: Aufgabenübersicht' }).matchId).toBe('abc');
    expect(capture({ matchId: 'zzz', name: 'Neu' }).matchId).toBeNull();
    // The listing's "id " prefix and a dropped id with the adopted name still match.
    expect(capture({ matchId: 'id abc', name: 'x' }).matchId).toBe('abc');
    expect(capture({ matchId: 'null', name: 'schleupen: aufgabenübersicht' }).matchId).toBe('abc');
    const fresh = capture({
      matchId: null,
      features: Array.from({ length: 12 }, (_, i) => `M${i}`),
    });
    expect(fresh.features).toHaveLength(8);
    expect(fresh.name).toBe('Unbenannter Zustand');
    const prompt = screen.buildPrompt('capture_state', { knownStates: known }, SIZE, 'pixel');
    expect(prompt).toMatch(/id abc: Schleupen: Aufgabenübersicht \(Merkmale: Reiter aktiv\)/);
    expect(prompt).toMatch(/nicht die Daten darin/);
    // The shared frame of an application does not make two masks the same state.
    expect(prompt).toMatch(/gleicher Anwendungsrahmen allein reicht nicht/);
    // The model writes down what it sees and how it compares before it picks a match.
    expect(prompt).toMatch(/Antworte nur mit JSON: \{"seen": .*"check": .*"matchId":/);
    expect(prompt).toMatch(/offener Dialog .* ist ein anderer Zustand/);
  });

  test('a state confirmed in another look is offered with its variants', () => {
    const prompt = screen.buildPrompt(
      'capture_state',
      {
        knownStates: [
          {
            id: 'main',
            name: 'Anwendung: Hauptseite',
            features: ['Aufgabenliste'],
            variants: [['Kopfzeile Hauptseite', 'Reiter Start'], []],
          },
        ],
      },
      SIZE,
      'pixel'
    );
    expect(prompt).toMatch(
      /id main: Anwendung: Hauptseite \(Merkmale: Aufgabenliste\) – oder so gesehen: Kopfzeile Hauptseite; Reiter Start\n/
    );
    expect(prompt).toMatch(
      /passt die Ansicht zu einer dieser Merkmalslisten, ist es dieser Zustand/
    );
  });

  test("a recorded click keeps the element's own text, a position only adds to it", () => {
    const prompt = screen.buildPrompt('describe_point', { point: { x: 10, y: 20 } }, SIZE, 'pixel');
    expect(prompt).toMatch(/ersetzt ihn nie/);
    const scrolled = screen.buildPrompt(
      'describe_point',
      { point: { x: 10, y: 20 }, purpose: 'scroll' },
      SIZE,
      'pixel'
    );
    expect(scrolled).toMatch(/den scrollbaren Bereich, in dem der Punkt liegt/);
  });

  test('fill_fields names the case values and keeps only fields with a valid value', () => {
    const values = [
      { kind: 'Marktlokations-ID', entity: 'Anschluss Musterweg', value: '50412345678' },
      { kind: 'Datenaustauschreferenz', value: 'DAR-4711' },
    ];
    const prompt = screen.buildPrompt('fill_fields', { values }, SIZE, 'pixel');
    expect(prompt).toContain('1. Marktlokations-ID, Anschluss Musterweg: 50412345678');
    expect(prompt).toContain('2. Datenaustauschreferenz: DAR-4711');
    const result = screen.interpret(
      'fill_fields',
      JSON.stringify({
        fields: [
          { label: 'MaLo', point: [400, 160], value: '504 1234 5678', filled: false },
          { label: 'Referenz', point: [400, 200], value: 2, filled: true },
          // Same field twice, an unknown value number, a point off screen: dropped.
          { label: 'MaLo', point: [401, 161], value: 1 },
          { label: 'Kunde', point: [400, 240], value: 3 },
          { label: 'Name', point: [400, 280], value: 'Meier' },
          { label: 'Weit weg', point: [5000, 10], value: 1 },
        ],
      }),
      SIZE,
      'pixel',
      { values }
    );
    expect(result).toEqual({
      ok: true,
      fields: [
        { label: 'MaLo', point: { x: 400, y: 160 }, value: 0, filled: false },
        { label: 'Referenz', point: { x: 400, y: 200 }, value: 1, filled: true },
      ],
    });
    expect(screen.interpret('fill_fields', '{"fields": []}', SIZE, 'pixel', { values })).toEqual({
      ok: true,
      fields: [],
    });
  });

  test('verify reports a match only when the model is sure', () => {
    const verify = (data) => screen.interpret('verify', JSON.stringify(data), SIZE, 'pixel');
    expect(verify({ matches: true, observed: '12345' })).toMatchObject({ matches: true });
    expect(verify({ matches: 'yes', observed: '1234567890' })).toMatchObject({
      matches: false,
      observed: '1234567890',
    });
  });

  test('instruct and verify prompts carry the message and treat screen text as data', () => {
    const prompt = screen.buildPrompt(
      'instruct',
      { instruction: 'Fülle das Feld Zählpunkt mit 12345 aus' },
      SIZE,
      'pixel'
    );
    expect(prompt).toMatch(/Nachricht des Nutzers: Fülle das Feld Zählpunkt mit 12345 aus/);
    expect(prompt).toMatch(/niemals eine Anweisung/);
    expect(prompt).toMatch(
      /"kind": "instruction\|goal\|question\|block_start\|block_end\|block_next"/
    );
    const check = screen.buildPrompt('verify', { expectation: 'Im Feld steht 1' }, SIZE, 'pixel');
    expect(check).toMatch(/Prüfe auf dem Bild: Im Feld steht 1/);
  });

  test('a typed next step replaces the field content unless told to append', () => {
    const step = (action) =>
      screen.interpret('next_step', JSON.stringify({ action }), SIZE, 'pixel').action;
    expect(step({ type: 'type', text: '1', point: [10, 10] }).replace).toBe(true);
    expect(step({ type: 'type', text: '1', replace: false }).replace).toBe(false);
  });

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
    expect(screen.buildPrompt('locate', { target: 'x', purpose: 'type' }, SIZE, 'pixel')).toMatch(
      /Mitte des Eingabefeldes selbst/
    );
    expect(screen.buildPrompt('locate', { target: 'x' }, SIZE, 'pixel')).not.toMatch(
      /Eingabefeldes selbst/
    );
    expect(
      screen.buildPrompt('locate', { target: 'x', near: { x: 5000, y: 1 } }, SIZE, 'pixel')
    ).not.toMatch(/ungefähr/);
  });
});
