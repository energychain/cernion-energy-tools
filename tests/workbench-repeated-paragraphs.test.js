'use strict';

const { withoutRepeatedParagraphs } = require('../src/workbench-chat-presentation');

describe('repeated paragraphs in a reply', () => {
  it('drops a paragraph that repeats the one before it', () => {
    const line = 'Wir prüfen den Vorgang und melden uns mit dem Ergebnis.';
    const reply = [
      'Sehr geehrte Damen und Herren,',
      line,
      line,
      line,
      'Mit freundlichen Grüßen',
    ].join('\n\n');
    expect(withoutRepeatedParagraphs(reply)).toBe(
      ['Sehr geehrte Damen und Herren,', line, 'Mit freundlichen Grüßen'].join('\n\n')
    );
  });

  it('keeps a paragraph that comes back later and leaves the rest unchanged', () => {
    const reply = 'A\n\nB\n\nA\n\n1. Schritt\n2. Schritt';
    expect(withoutRepeatedParagraphs(reply)).toBe(reply);
    expect(withoutRepeatedParagraphs('')).toBe('');
  });
});
