'use strict';

const path = require('path');
const os = require('os');
const { ServiceBroker } = require('moleculer');

process.env.COMPANION_DB_PATH = path.join(os.tmpdir(), `cernion-companion-knowledge-${Date.now()}`);

const llm = require('../../src/llm-client');
const screen = require('../../src/companion/screen');
const knowledge = require('../../src/companion/knowledge');
const CompanionService = require('../../services/companion.service');

const SIZE = { width: 1000, height: 700 };
const CONN = 'rds.example.test / ||App';
const authed = (tenantId = 'tenant-a', userId = 'user-1') => ({
  meta: { tenantId, authUser: { userId, tenantId, roles: [] } },
});

function png(width, height) {
  const header = Buffer.alloc(32);
  header.writeUInt32BE(0x89504e47, 0);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header.toString('base64');
}

describe('companion application knowledge: hints of the person', () => {
  test('a hint needs a text and a scope that names what it is about', () => {
    expect(knowledge.cleanItem({ text: ' ', scope: { kind: 'app' } }).error).toBe('TEXT_REQUIRED');
    expect(knowledge.cleanItem({ text: 'x', scope: { kind: 'menu' } }).error).toBe('SCOPE_KIND');
    expect(knowledge.cleanItem({ text: 'x', scope: { kind: 'path' } }).error).toBe(
      'SCOPE_PATH_REQUIRED'
    );
    expect(knowledge.cleanItem({ text: 'x', scope: { kind: 'view' } }).error).toBe(
      'SCOPE_VIEW_REQUIRED'
    );
    expect(
      knowledge.cleanItem({ text: 'x', scope: { kind: 'field', view: 'Aufgaben' } }).error
    ).toBe('SCOPE_FIELD_REQUIRED');
    // Only what the kind needs is kept.
    expect(
      knowledge.cleanItem({
        text: '  Suche   über das Freitextfeld ',
        scope: { kind: 'view', view: 'Aufgaben', field: 'Suchtext' },
      })
    ).toEqual({
      item: {
        text: 'Suche über das Freitextfeld',
        scope: { kind: 'view', view: 'Aufgaben' },
        rule: null,
      },
    });
  });

  test('rules: search_field, no_search and siblings, each complete', () => {
    const scope = { kind: 'view', view: 'Marktmeldungen' };
    expect(
      knowledge.cleanItem({
        text: 'Lokation oder Ressource nimmt MaLo und MeLo',
        scope,
        rule: {
          type: 'search_field',
          view: 'Marktmeldungen',
          field: 'Lokation oder Ressource',
          idKinds: ['MaLo', 'MeLo'],
          labels: ['ignored'],
        },
      }).item.rule
    ).toEqual({
      type: 'search_field',
      view: 'Marktmeldungen',
      field: 'Lokation oder Ressource',
      idKinds: ['MaLo', 'MeLo'],
    });
    expect(
      knowledge.cleanItem({
        text: 'Netzverträge nicht nach MaLo suchen',
        scope,
        rule: { type: 'no_search', view: 'Netzverträge', field: 'x', idKinds: ['MaLo'] },
      }).item.rule
    ).toEqual({ type: 'no_search', view: 'Netzverträge', idKinds: ['MaLo'] });
    expect(
      knowledge.cleanItem({
        text: 'Aufgaben und Kundenserviceprozesse sind Geschwister',
        scope: { kind: 'app' },
        rule: { type: 'siblings', labels: ['Aufgaben', 'Kundenserviceprozesse'] },
      }).item.rule
    ).toEqual({ type: 'siblings', labels: ['Aufgaben', 'Kundenserviceprozesse'] });
    for (const rule of [
      { type: 'search_field', view: 'A', idKinds: ['MaLo'] },
      { type: 'no_search', view: 'A' },
      { type: 'siblings', labels: ['A'] },
    ]) {
      expect(knowledge.cleanItem({ text: 'x', scope, rule }).error).toBe('RULE_INCOMPLETE');
    }
    expect(knowledge.cleanItem({ text: 'x', scope, rule: { type: 'open' } }).error).toBe(
      'RULE_TYPE'
    );
  });

  test('a hint never carries a value: six digits in a row are refused anywhere', () => {
    const scope = { kind: 'view', view: 'Aufgaben' };
    expect(knowledge.cleanItem({ text: 'Suche 50860904637 hier', scope }).error).toBe(
      'KNOWLEDGE_HAS_VALUE'
    );
    expect(
      knowledge.cleanItem({ text: 'x', scope: { kind: 'field', view: 'A', field: 'Feld 123456' } })
        .error
    ).toBe('KNOWLEDGE_HAS_VALUE');
    expect(
      knowledge.cleanItem({
        text: 'x',
        scope,
        rule: { type: 'search_field', view: 'A', field: 'B', idKinds: ['DE0001234567'] },
      }).error
    ).toBe('KNOWLEDGE_HAS_VALUE');
    // Short numbers (a year, a version) are fine.
    expect(knowledge.cleanItem({ text: 'Seit 2026 ab Version 3.0', scope }).item).toBeTruthy();
  });

  test('notes go into every task’s prompt after its first line, and never without notes', () => {
    const notes = ['In „Aufgaben“ sucht man eine Marktlokation im Freitextfeld.'];
    for (const task of screen.TASKS) {
      const plain = screen.buildPrompt(
        task,
        { target: 'x', goal: 'y', point: { x: 1, y: 1 } },
        SIZE,
        'pixel'
      );
      const withNotes = screen.buildPrompt(
        task,
        { target: 'x', goal: 'y', point: { x: 1, y: 1 }, notes },
        SIZE,
        'pixel'
      );
      expect(plain).not.toMatch(/Hinweise der Person/u);
      const lines = withNotes.split('\n');
      expect(lines[0]).toBe(plain.split('\n')[0]);
      expect(lines[1]).toMatch(
        /^Hinweise der Person zu dieser Anwendung .*sofern das Bild nicht widerspricht/u
      );
      expect(lines[2]).toBe(`- ${notes[0]}`);
      expect(withNotes.endsWith(plain.split('\n').at(-1))).toBe(true);
    }
    // Empty notes and too many: none, or at most eight.
    expect(knowledge.notesBlock([' ', ''])).toBe('');
    const many = Array.from({ length: 12 }, (_, i) => `Hinweis ${i}`);
    expect(knowledge.notesBlock(many).split('\n')).toHaveLength(1 + knowledge.MAX_NOTES);
  });
});

describe('companion application knowledge service', () => {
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

  test('hints are stored per tenant and connection, once, newest first, and can be deleted', async () => {
    const first = await broker.call(
      'companion.addKnowledge',
      {
        connectionKey: CONN,
        text: 'Lokation oder Ressource nimmt MaLo und MeLo',
        scope: { kind: 'field', view: 'Marktmeldungen', field: 'Lokation oder Ressource' },
        rule: {
          type: 'search_field',
          view: 'Marktmeldungen',
          field: 'Lokation oder Ressource',
          idKinds: ['MaLo', 'MeLo'],
        },
      },
      authed()
    );
    expect(first).toMatchObject({
      stored: true,
      item: { by: 'user-1', rule: { type: 'search_field' } },
    });
    const again = await broker.call(
      'companion.addKnowledge',
      {
        connectionKey: CONN,
        text: 'lokation oder ressource nimmt MaLo und MeLo ',
        scope: { kind: 'field', view: 'Marktmeldungen', field: 'Lokation oder Ressource' },
      },
      authed()
    );
    expect(again).toMatchObject({ stored: false, item: { id: first.item.id } });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await broker.call(
      'companion.addKnowledge',
      { connectionKey: CONN, text: 'Menüs öffnen mit einem Klick', scope: { kind: 'app' } },
      authed()
    );
    const { items } = await broker.call(
      'companion.listKnowledge',
      { connectionKey: CONN },
      authed()
    );
    expect(items.map((item) => item.text)).toEqual([
      'Menüs öffnen mit einem Klick',
      'Lokation oder Ressource nimmt MaLo und MeLo',
    ]);
    // Another tenant neither sees nor deletes them.
    const other = await broker.call(
      'companion.listKnowledge',
      { connectionKey: CONN },
      authed('tenant-b')
    );
    expect(other.items).toEqual([]);
    await expect(
      broker.call('companion.deleteKnowledge', { id: first.item.id }, authed('tenant-b'))
    ).rejects.toMatchObject({ code: 404 });
    await broker.call('companion.deleteKnowledge', { id: first.item.id }, authed());
    const after = await broker.call('companion.listKnowledge', { connectionKey: CONN }, authed());
    expect(after.items.map((item) => item.text)).toEqual(['Menüs öffnen mit einem Klick']);
  });

  test('a hint with a value or an incomplete rule is refused', async () => {
    await expect(
      broker.call(
        'companion.addKnowledge',
        { connectionKey: CONN, text: 'MaLo 50860904637 steht hier', scope: { kind: 'app' } },
        authed()
      )
    ).rejects.toMatchObject({ code: 422, type: 'KNOWLEDGE_HAS_VALUE' });
    await expect(
      broker.call(
        'companion.addKnowledge',
        {
          connectionKey: CONN,
          text: 'x',
          scope: { kind: 'app' },
          rule: { type: 'no_search', view: 'Netzverträge' },
        },
        authed()
      )
    ).rejects.toMatchObject({ code: 422, type: 'RULE_INCOMPLETE' });
  });

  test('analyze passes the notes to the screen reading', async () => {
    const spy = jest
      .spyOn(llm, 'describeImage')
      .mockResolvedValue(
        '{"dialog":{"open":false},"title":"Aufgaben","kind":"search","criteria":[],"buttons":[],"columns":[],"close":null,"features":["Aufgaben"],"summary":"s"}'
      );
    await broker.call(
      'companion.analyze',
      {
        task: 'describe_mask',
        image: png(1280, 800),
        mimeType: 'image/png',
        screen: { width: 1280, height: 800 },
        notes: ['Das Freitextfeld oben nimmt eine Marktlokation.'],
      },
      authed()
    );
    expect(spy.mock.calls[0][1]).toMatch(/- Das Freitextfeld oben nimmt eine Marktlokation\./u);
    await expect(
      broker.call(
        'companion.analyze',
        {
          task: 'describe_mask',
          image: png(1280, 800),
          mimeType: 'image/png',
          screen: { width: 1280, height: 800 },
          notes: Array.from({ length: 9 }, () => 'x'),
        },
        authed()
      )
    ).rejects.toMatchObject({ code: 422 });
  });
});
