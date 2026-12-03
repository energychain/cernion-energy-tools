'use strict';

const { Errors } = require('moleculer');
const inputs = require('../src/input-clarification');
const { prepareFileTurn } = require('../src/file-channel-turn');
const { createCaseState, caseStateView } = require('../src/case-state');

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);
const contentError = (message) =>
  new Errors.MoleculerClientError(message, 422, 'FILE_CHANNEL_INVALID');

function fakeCall(files) {
  return {
    call: async (name, { fileId }) => {
      const entry = files[fileId];
      if (entry instanceof Error) throw entry;
      return entry;
    },
  };
}

describe('input clarification (FR-INT-005)', () => {
  it('keeps the turn going and names unreadable and partly read files', async () => {
    const envelope = {
      userRequest: 'Bitte prüfen.',
      fileRefs: [
        { fileId: A, name: 'scan.pdf' },
        { fileId: B, name: 'teil.pdf' },
        { fileId: C, name: 'ok.txt' },
      ],
    };
    const ctx = fakeCall({
      [A]: contentError('Die Originaldatei enthält keinen lesbaren Text.'),
      [B]: {
        name: 'teil.pdf',
        text: 'Seite 1\nText\n\nSeite 2: gescannte Seite, Inhalt nicht gelesen.',
        reference: { fileId: B, name: 'teil.pdf', processingStatus: 'partially_readable' },
      },
      [C]: { name: 'ok.txt', text: 'Inhalt', reference: { fileId: C, name: 'ok.txt' } },
    });
    await expect(prepareFileTurn({}, ctx, { tenantId: 't' }, envelope, {})).resolves.toBeNull();
    expect(envelope.documents.map((doc) => doc.name)).toEqual(['teil.pdf', 'ok.txt']);
    expect(envelope.inputIssues).toEqual([
      expect.objectContaining({ name: 'scan.pdf', status: 'unreadable' }),
      expect.objectContaining({ name: 'teil.pdf', status: 'partially_readable' }),
    ]);
    const note = inputs.inputNote(envelope.inputIssues);
    expect(note).toContain('„scan.pdf“ konnte nicht verarbeitet werden');
    expect(note).toContain('lesbare Fassung');
    expect(note).toContain('„teil.pdf“ ist nur teilweise gelesen');
  });

  it('still fails the turn on access errors', async () => {
    const envelope = { userRequest: 'x', fileRefs: [{ fileId: A, name: 'a.pdf' }] };
    const denied = new Errors.MoleculerClientError('Kein Zugriff.', 403, 'FILE_CHANNEL_FORBIDDEN');
    await expect(
      prepareFileTurn({}, fakeCall({ [A]: denied }), { tenantId: 't' }, envelope, {})
    ).rejects.toMatchObject({ code: 403 });
  });

  it('keeps the issue open in the case until a readable version arrives', () => {
    let state = { ...createCaseState(), turn: 2 };
    state = inputs.recordInputs(state, {
      issues: [inputs.unreadableIssue({ name: 'scan.pdf' }, new Error('beschädigt'))],
    });
    expect(caseStateView(state).eingangsklaerung).toEqual([
      expect.objectContaining({ name: 'scan.pdf', status: 'unreadable', atTurn: 2 }),
    ]);
    state = inputs.recordInputs(
      { ...state, turn: 3 },
      { documents: [{ name: 'scan.pdf', reference: { processingStatus: 'extracted' } }] }
    );
    expect(caseStateView(state).eingangsklaerung).toEqual([]);
    expect(state.inputIssues[0]).toMatchObject({ status: 'resolved', resolvedAtTurn: 3 });
  });

  it('adds nothing without issues', () => {
    const state = createCaseState();
    expect(inputs.recordInputs(state, {})).toBe(state);
    expect(inputs.inputNote([])).toBe('');
  });
});
