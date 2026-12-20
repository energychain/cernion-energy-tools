'use strict';

const { command } = require('../src/workbench-document-knowledge');

// COR-004 rerun: "Zeig mir alle Notizen und Originalreferenzen von Fall F-361" was read as a
// catalog read and answered "nicht vorhanden"; the regular turn would have found the case.
const p = { tenantId: 'tenant-syn', roles: ['ROLE_USER'] };
const envelope = { channel: 'open-webui', conversationId: 'conv-syn', userRequest: 'x' };
const row = (fields) => ({
  id: 'doc-syn-1',
  documentId: 'syn-richtlinie',
  title: 'Richtlinie SYN',
  version: 2,
  status: 'active',
  person: { name: 'Person SYN' },
  at: '2026-12-01T00:00:00.000Z',
  ...fields,
});

function setup(rows) {
  const call = jest.fn(async (action) => {
    if (action === 'knowledge-rag.documentList') return rows;
    if (action === 'knowledge-rag.documentGet') return { text: 'Inhalt der Richtlinie SYN.' };
    throw new Error(`unexpected ${action}`);
  });
  const ctx = { call, broker: { getLocalService: () => ({}) } };
  const service = {
    store: { resolveConversation: jest.fn(async () => null) },
  };
  return { ctx, service, call };
}
const situation = (documentKnowledge) => ({ documentKnowledge });

test('a read without reference that the catalog does not know is left to the regular turn', async () => {
  const { ctx, service } = setup([]);
  const result = await command(service, ctx, {
    p,
    envelope,
    situation: situation({ action: 'read', query: 'Originalreferenzen F-361', id: '', version: 0 }),
  });
  expect(result).toBeNull();
});

test('a read naming an unknown reference still says the document is not there', async () => {
  const { ctx, service } = setup([]);
  const result = await command(service, ctx, {
    p,
    envelope,
    situation: situation({ action: 'read', query: '', id: 'doc-syn-404', version: 0 }),
  });
  expect(result.state).toBe('document_selection');
  expect(result.responseText).toMatch(/nicht vorhanden/);
});

test('a read of a known document that has only an obsolete version still says so', async () => {
  const { ctx, service } = setup([row({ status: 'obsolete' })]);
  const result = await command(service, ctx, {
    p,
    envelope,
    situation: situation({ action: 'read', query: 'Richtlinie SYN', id: '', version: 0 }),
  });
  expect(result.state).toBe('document_selection');
});

test('a read of a single active catalog document is still answered from the catalog', async () => {
  const { ctx, service } = setup([row()]);
  const result = await command(service, ctx, {
    p,
    envelope,
    situation: situation({ action: 'read', query: 'Richtlinie SYN', id: '', version: 0 }),
  });
  expect(result.state).toBe('document_read');
  expect(result.responseText).toContain('Inhalt der Richtlinie SYN.');
});

// COR-004 rerun 19.12.: the same request was read as a listing and answered "keine sichtbaren
// Unterlagen".
test('a listing that finds nothing for a case named by its number is left to the regular turn', async () => {
  const { ctx, service } = setup([]);
  const result = await command(service, ctx, {
    p,
    envelope: {
      ...envelope,
      userRequest: 'Zeig mir alle Notizen und Originalreferenzen von Fall F-361.',
    },
    situation: situation({ action: 'list', query: 'Notizen F-361', id: '', version: 0 }),
  });
  expect(result).toBeNull();
});

test('a listing about a document that finds nothing keeps the catalog answer', async () => {
  const { ctx, service } = setup([]);
  const result = await command(service, ctx, {
    p,
    envelope: { ...envelope, userRequest: 'Welche Unterlagen haben wir zu Beschluss SYN?' },
    situation: situation({ action: 'list', query: 'Beschluss SYN', id: '', version: 0 }),
  });
  expect(result.responseText).toBe('Dazu liegen keine sichtbaren Unterlagen vor.');
});

test('a listing with catalog matches is still answered from the catalog', async () => {
  const { ctx, service } = setup([row()]);
  const result = await command(service, ctx, {
    p,
    envelope,
    situation: situation({ action: 'list', query: 'Richtlinie SYN', id: '', version: 0 }),
  });
  expect(result.state).toBe('document_sources');
  expect(result.responseText).toContain('doc-syn-1');
});

test('a listing naming an unknown reference still says nothing is visible', async () => {
  const { ctx, service } = setup([row()]);
  const result = await command(service, ctx, {
    p,
    envelope,
    situation: situation({ action: 'list', query: '', id: 'doc-syn-404', version: 0 }),
  });
  expect(result.responseText).toBe('Dazu liegen keine sichtbaren Unterlagen vor.');
});

// COR-004 rerun after #263: understanding took the case number as the named reference.
test.each(['list', 'read'])(
  'a %s whose reference is the case number named in the message is left to the regular turn',
  async (action) => {
    const { ctx, service } = setup([]);
    const result = await command(service, ctx, {
      p,
      envelope: {
        ...envelope,
        userRequest: 'Zeig mir alle Notizen und Originalreferenzen von Fall F-361.',
      },
      situation: situation({
        action,
        query: 'Notizen Originalreferenzen',
        id: 'F-361',
        version: 0,
      }),
    });
    expect(result).toBeNull();
  }
);

test('a delete naming a case number keeps the reference and finds nothing to delete', async () => {
  const { ctx, service, call } = setup([row()]);
  const result = await command(service, ctx, {
    p,
    envelope: { ...envelope, userRequest: 'Lösche die Unterlage zu Fall F-361.' },
    situation: situation({
      action: 'delete',
      query: 'Richtlinie SYN',
      id: 'F-361',
      version: 0,
      basis: 'Lösche die Unterlage',
    }),
  });
  expect(result.responseText).toMatch(/nicht vorhanden/);
  expect(call).not.toHaveBeenCalledWith('knowledge-rag.documentCorrect', expect.anything());
});

test('a document reference that is no case number still selects from the catalog', async () => {
  const { ctx, service } = setup([]);
  const result = await command(service, ctx, {
    p,
    envelope: { ...envelope, userRequest: 'Zeig mir doc-syn-404 zu Fall F-361.' },
    situation: situation({ action: 'read', query: '', id: 'doc-syn-404', version: 0 }),
  });
  expect(result.state).toBe('document_selection');
});
