'use strict';

const { envelopeCommand } = require('../src/workbench-case-state');
const { createCaseState } = require('../src/case-state');

function memoryDb(doc) {
  const docs = new Map([[doc._id, doc]]);
  return {
    get: async (id) => {
      if (!docs.has(id)) throw Object.assign(new Error('missing'), { status: 404 });
      return structuredClone(docs.get(id));
    },
    put: async (next) => docs.set(next._id, structuredClone(next)),
    docs,
  };
}

const p = { tenantId: 't', actorId: 'a', roles: ['ROLE_TRIAGE'] };
const envelope = { channel: 'open-webui', conversationId: 'c1' };
const key = ['conversation-assistance', 't', 'a', 'open-webui', 'c1']
  .map(encodeURIComponent)
  .join(':');
const action = { envelopeCorrection: { field: 'organisationRole', value: 'Messstellenbetreiber' } };

afterEach(() => {
  delete process.env.CET_ENVELOPE_CORRECTION_ROLES;
});

test('a person sets an envelope field in the chat; it is stored with roles and time', async () => {
  const db = memoryDb({ _id: key, expiresAt: Date.now() + 60000, caseState: createCaseState() });
  const reply = await envelopeCommand({ conversationsDb: db }, p, envelope, action);
  expect(reply.responseText).toContain('Rolle des Unternehmens: Messstellenbetreiber');
  expect(reply.responseText).toContain('Angabe einer Person');
  const [entry] = db.docs.get(key).caseState.envelopeCorrections;
  expect(entry).toMatchObject({
    field: 'organisationRole',
    origin: 'human',
    actorId: 'a',
    roles: ['ROLE_TRIAGE'],
  });
  expect(
    await envelopeCommand({ conversationsDb: db }, p, envelope, { action: 'content' })
  ).toBeNull();
});

test('only the configured roles may correct; nothing changes otherwise', async () => {
  process.env.CET_ENVELOPE_CORRECTION_ROLES = 'ROLE_TENANT_ADMIN';
  const db = memoryDb({ _id: key, expiresAt: Date.now() + 60000, caseState: createCaseState() });
  const reply = await envelopeCommand({ conversationsDb: db }, p, envelope, action);
  expect(reply.responseText).toContain('nichts wurde geändert');
  expect(db.docs.get(key).caseState.envelopeCorrections).toEqual([]);
});

test('a supplement with a further request is stored and lets the turn go on (UAT INT-003)', async () => {
  const db = memoryDb({ _id: key, expiresAt: Date.now() + 60000, caseState: createCaseState() });
  const reply = await envelopeCommand({ conversationsDb: db }, p, envelope, {
    envelopeCorrection: { ...action.envelopeCorrection, alsoContent: true },
  });
  expect(reply).toEqual({ continueContent: true, saved: true });
  const [entry] = db.docs.get(key).caseState.envelopeCorrections;
  expect(entry).toMatchObject({ field: 'organisationRole', value: 'Messstellenbetreiber' });
  expect(entry).not.toHaveProperty('alsoContent');
  expect(entry.at).toBeTruthy();
});
