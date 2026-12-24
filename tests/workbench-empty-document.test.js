'use strict';

const { setAsideEmptyDocuments } = require('../src/workbench-document-knowledge');
const { inputNote } = require('../src/input-clarification');

describe('a file without text does not fail the turn', () => {
  test('an empty file becomes an intake issue; readable files stay', () => {
    const readable = { name: 'Notiz SYN.txt', text: 'Zählerstand SYN-1: 120 kWh' };
    const envelope = {
      documents: [readable, { name: 'Scan SYN.pdf', text: '  \n', original: { fileId: 'f-1' } }],
    };
    setAsideEmptyDocuments(envelope);
    expect(envelope.documents).toEqual([readable]);
    expect(envelope.inputIssues).toEqual([
      expect.objectContaining({ name: 'Scan SYN.pdf', fileId: 'f-1', status: 'unreadable' }),
    ]);
    const note = inputNote(envelope.inputIssues);
    expect(note).toContain('„Scan SYN.pdf“ konnte nicht verarbeitet werden');
    expect(note).toContain('Texterkennung noch nicht abgeschlossen');
  });

  test('earlier issues are kept and a turn without empty files is untouched', () => {
    const earlier = { name: 'alt.pdf', status: 'unreadable', reason: 'x' };
    const envelope = { documents: [{ name: 'leer', text: '' }], inputIssues: [earlier] };
    setAsideEmptyDocuments(envelope);
    expect(envelope.documents).toEqual([]);
    expect(envelope.inputIssues).toHaveLength(2);
    const clean = { documents: [{ name: 'a', text: 'b' }] };
    setAsideEmptyDocuments(clean);
    expect(clean).toEqual({ documents: [{ name: 'a', text: 'b' }] });
  });
});
