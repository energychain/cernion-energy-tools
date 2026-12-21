'use strict';

const { reflectionTurns } = require('../src/workbench-content-turn');

describe('the background reflection sees the turns before this one (Mitdenken)', () => {
  const part = (label) => `## ${label}\n\n${'Text. '.repeat(300)}`;
  const delivered = [
    'A Lagebild',
    'B Ursachen',
    'C Maßnahmen',
    'D Risiken',
    'E Kommunikation',
    'F Kennzahlen',
  ]
    .map(part)
    .join('\n\n');

  test('a follow-up keeps the earlier answer with the sections it delivered', () => {
    const turns = reflectionTurns(
      [
        { role: 'user', content: 'Liefere die Teile A bis F.' },
        { role: 'assistant', content: delivered },
        { role: 'user', content: 'Mach bitte weiter.' },
      ],
      'Mach bitte weiter.',
      'Alle Teile liegen vor.'
    );
    expect(turns.map((turn) => turn.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(turns[1].text).toMatch(/D Risiken; E Kommunikation; F Kennzahlen\]$/u);
    expect(turns[2].text).toBe('Mach bitte weiter.');
    expect(turns[3].text).toBe('Alle Teile liegen vor.');
  });

  test('a first turn without history keeps request and answer', () => {
    expect(reflectionTurns(undefined, 'Frage', 'Antwort')).toEqual([
      { role: 'user', text: 'Frage' },
      { role: 'assistant', text: 'Antwort' },
    ]);
  });
});
