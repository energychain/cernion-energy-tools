const { renderArtifact } = require('../src/workbench-artifact');

const claim = (text) => ({ text, supported: 'model', evidenceIds: [], origin: 'model' });
// Zweitprüfer replay 19.12. (synthetic): the sections of an ordered part were written as "##".
const parts = [
  {
    title: 'RPA-Prüfgate',
    content: [
      claim('## Entscheidungspunkt\n\nDie Fachfreigabe entscheidet über die Wiederaufnahme.'),
    ],
  },
  {
    title: 'Zusätzliche Erkenntniswert-Bewertung',
    content: [
      claim('## Bestätigung'),
      claim('Die Grunddiagnose wird bestätigt.'),
      claim('### Einordnung\n\nDie Einordnung bleibt eine Unterstufe.'),
    ],
  },
  {
    title: 'Verbleibende blinde Flecken',
    content: [claim('## Blinde Flecken\n\n* Der tatsächliche Bestand ist nicht belegt.')],
  },
];

test('sections of a titled part sit below its title and keep their relative levels', () => {
  const text = renderArtifact(parts, { kind: 'internal', parts: [] });
  expect(text).toContain('## RPA-Prüfgate\n\n### Entscheidungspunkt\n\nDie Fachfreigabe');
  expect(text).toContain('### Bestätigung');
  expect(text).toContain('#### Einordnung');
  const headings = text.match(/^## .+$/gmu);
  expect(headings).toEqual([
    '## RPA-Prüfgate',
    '## Zusätzliche Erkenntniswert-Bewertung',
    '## Verbleibende blinde Flecken',
  ]);
});

test('a heading line repeating the title goes, its body stays', () => {
  const text = renderArtifact(parts, { kind: 'internal', parts: [] });
  expect(text).not.toMatch(/#+ Blinde Flecken/u);
  expect(text).toContain('## Verbleibende blinde Flecken\n\n* Der tatsächliche Bestand');
});

test('sections already below the title and untitled single parts stay unchanged', () => {
  const nested = [
    { title: 'Teil A', content: [claim('### Unterpunkt\n\nText A.')] },
    { title: 'Teil B', content: [claim('Text B.')] },
  ];
  expect(renderArtifact(nested, { kind: 'internal', parts: [] })).toBe(
    '## Teil A\n\n### Unterpunkt\n\nText A.\n\n## Teil B\n\nText B.'
  );
  const single = [{ title: 'Bericht', content: [claim('## Lage\n\nText.')] }];
  expect(renderArtifact(single, { kind: 'internal', parts: [] })).toBe('## Lage\n\nText.');
});
