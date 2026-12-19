const { copiesEvidence } = require('../src/workbench-answer-evidence');

// Synthetic document passage (no real data).
const passage =
  'Die Disposition Montage gibt Zählerwechsel im synthetischen Ablauf frei, sobald der Termin mit der Kundschaft bestätigt ist und die Montageplanung den Einsatz eingetragen hat. ' +
  'Offene Punkte gehen an die Teamleitung, die im wöchentlichen Abstimmungstermin SYN-JF-8 über die weitere Bearbeitung entscheidet und das Ergebnis im Protokoll festhält.';
const evidence = [{ evidenceId: 'E1', value: passage }];
const quote = passage.slice(0, passage.indexOf('.') + 1);

test('a quoted sentence with its location inside a worked-out paragraph is own work', () => {
  const paragraph =
    `In SYN-D12 (Absatz 31) steht: „${quote}“ Damit liegt die Freigabe bei der Disposition Montage. ` +
    'Die Prozessbeschreibung SYN-D06 ordnet dieselbe Aufgabe dagegen zwei verschiedenen Rollen zu und nennt keinen eigenen Freigabeschritt; ' +
    'die Zuständigkeitsregelung SYN-D07 verteilt die Planung ebenfalls auf zwei Rollen. Zu klären ist, ob Planung und Freigabe getrennte Schritte sind ' +
    'und welche Rolle den Termin verbindlich bestätigt, bevor die Freigabe wirksam wird.';
  expect(quote.length).toBeGreaterThan(121);
  expect(copiesEvidence(paragraph, evidence)).toBe(false);
});

test('a paragraph that is mostly the passage still copies evidence', () => {
  expect(copiesEvidence(`Laut Unterlage: ${passage} Soweit die Regelung.`, evidence)).toBe(true);
  expect(copiesEvidence(passage, evidence)).toBe(true);
});

test('two copied sentences that together cover most of a paragraph copy evidence', () => {
  const second = passage.slice(passage.indexOf('.') + 2);
  expect(copiesEvidence(`${quote} Außerdem: ${second}`, evidence)).toBe(true);
});

test('short paragraphs keep their rule: only an exact copy counts', () => {
  expect(copiesEvidence('Die Disposition Montage gibt frei.', evidence)).toBe(false);
});
