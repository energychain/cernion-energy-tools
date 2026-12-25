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

  test('an attached file of an unhandled type or a header-only e-mail is set aside with its reason (FR-INT-005)', () => {
    const readableMail = {
      id: '3',
      name: 'SYN-Mail-ok.eml',
      text: 'From: a@example.invalid\nSubject: SYN-VG-1\n\nBitte den Zählerstand SYN-1 prüfen.',
    };
    const subjectNamed = { id: '4', name: 'Bericht SYN', text: 'Inhalt SYN' };
    const envelope = {
      documents: [
        { id: '1', name: 'SYN-Anlage.xyz', text: 'ŒCv͍ÁRhb†C±›€Ì6å62X' },
        {
          id: '2',
          name: 'SYN-Mail.eml',
          text: 'From: a@example.invalid\r\nSubject: SYN-VG-2\r\n\r\n  \r\n',
        },
        readableMail,
        subjectNamed,
        { name: 'Gesprächsunterlage.v2', text: 'aus der Nachricht' },
      ],
    };
    setAsideEmptyDocuments(envelope);
    expect(envelope.documents.map((doc) => doc.name)).toEqual([
      'SYN-Mail-ok.eml',
      'Bericht SYN',
      'Gesprächsunterlage.v2',
    ]);
    const [type, mail] = envelope.inputIssues;
    expect(type).toMatchObject({ name: 'SYN-Anlage.xyz', fileId: null, status: 'unreadable' });
    expect(type.reason).toContain('Dateityp „.xyz“ wird nicht verarbeitet');
    expect(mail).toMatchObject({ name: 'SYN-Mail.eml', fileId: null, status: 'unreadable' });
    expect(mail.reason).toContain('keinen Nachrichtentext');
  });
});
