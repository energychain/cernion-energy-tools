'use strict';

// T5 re-consultation (synthetic reconstruction): case files whose access check could not run are
// not dropped silently (D3), the conversation's own case is no case-search hit (D4), and a person
// who forbids case identifiers gets no case reference under the answer (D7).
const { loadCaseDocuments, loadDocuments } = require('../src/workbench-document');
const { documentFollowup } = require('../src/workbench-document-flow');
const { searchKnowledge } = require('../src/workbench-self-knowledge');
const { caseReferenceLine } = require('../src/workbench-chat-presentation');
const {
  mergePreferences,
  hasConversationPreferences,
  PREFERENCES,
} = require('../src/workbench-communication');

const p = {
  tenantId: 'synthetic-tenant',
  actorId: 'person-a',
  roles: ['ROLE_ALPHA'],
  clearance: [],
};

function evidence(id, name, knowledgeDocumentId) {
  return {
    evidenceId: id,
    tenantId: p.tenantId,
    fileHash: `hash-${id}`,
    sensitivityLevel: 'tenant_internal',
    extracts: { document: { name, text: `Inhalt ${name}`, knowledgeDocumentId } },
  };
}

function store(entries) {
  return { listEvidence: jest.fn(async () => entries) };
}

function brokerError(code) {
  const error = new Error(`failure ${code}`);
  error.code = code;
  return error;
}

const identity = { ...p, caseId: 'case-a' };

describe('D3 checked case documents', () => {
  test('a failed check is retried once and then reported as unavailable, not dropped', async () => {
    const broker = { call: jest.fn(async () => Promise.reject(brokerError(503))) };
    const result = await loadCaseDocuments(
      store([evidence('e1', 'beispiel-a.md', 'k1'), evidence('e2', 'beispiel-b.md')]),
      identity,
      { broker, roles: p.roles }
    );
    expect(broker.call).toHaveBeenCalledTimes(2);
    expect(result.documents.map((doc) => doc.name)).toEqual(['beispiel-b.md']);
    expect(result.unavailable.map((doc) => doc.name)).toEqual(['beispiel-a.md']);
  });

  test('a transient failure that succeeds on the retry keeps the document', async () => {
    const broker = {
      call: jest
        .fn()
        .mockRejectedValueOnce(brokerError('ETIMEDOUT'))
        .mockResolvedValueOnce({ status: 'active' }),
    };
    const result = await loadCaseDocuments(
      store([evidence('e1', 'beispiel-a.md', 'k1')]),
      identity,
      {
        broker,
        roles: p.roles,
      }
    );
    expect(result.documents).toHaveLength(1);
    expect(result.unavailable).toEqual([]);
  });

  test('a refused or withdrawn document stays excluded and is not reported as unavailable', async () => {
    const broker = {};
    broker.call = jest.fn(async (_action, { id }) => {
      if (id === 'k1') throw brokerError(403);
      if (id === 'k2') throw brokerError(404);
      return { status: 'obsolete' };
    });
    const result = await loadCaseDocuments(
      store([
        evidence('e1', 'a.md', 'k1'),
        evidence('e2', 'b.md', 'k2'),
        evidence('e3', 'c.md', 'k3'),
      ]),
      identity,
      { broker, roles: p.roles }
    );
    expect(broker.call).toHaveBeenCalledTimes(3);
    expect(result.documents).toEqual([]);
    expect(result.unavailable).toEqual([]);
    expect(
      await loadDocuments(store([evidence('e1', 'a.md', 'k1')]), identity, { broker })
    ).toEqual([]);
  });

  test('a turn in a case with unreachable files is not answered from the rest', async () => {
    const service = {
      store: store([evidence('e1', 'beispiel-a.md', 'k1'), evidence('e2', 'beispiel-b.md')]),
      broker: { call: jest.fn(async () => Promise.reject(brokerError(503))) },
    };
    const reply = await documentFollowup(service, {
      p,
      envelope: { userRequest: 'Was steht in den Dateien zur Frist?' },
      caseId: 'case-a',
    });
    expect(reply.responseText).toContain('1 von 2 Datei(en)');
    expect(reply.responseText).toContain('beispiel-a.md');
    expect(reply.responseText).toContain(
      'weder aus einem Teil der Dateien noch aus anderen Quellen'
    );
    expect(reply.metadata).toEqual({ degraded: true, documentsUnavailable: 1 });
  });
});

describe('D4 own case is no case-search hit', () => {
  function setup() {
    const states = ['case-own', 'case-other'].map((cetCaseId) => ({
      tenantId: p.tenantId,
      actorId: p.actorId,
      cetCaseId,
      sensitivityFlags: [],
    }));
    const router = {
      visibleStates: jest.fn(async () => states),
      readCaseSummary: jest.fn(async (_p, state) => ({
        summary: `Projekt System X ${state.cetCaseId}`,
      })),
    };
    const service = {
      store: {
        caseDisplayRef: jest.fn(async ({ caseId }) => (caseId === 'case-own' ? 'F-1' : 'F-2')),
        listEvidence: jest.fn(async () => []),
      },
    };
    const ctx = {
      broker: { getLocalService: (name) => (name === 'domain-router' ? router : null) },
      call: jest.fn(async () => Promise.reject(new Error('Unavailable'))),
    };
    service.broker = ctx.broker;
    return { service, ctx };
  }

  test('the case of this conversation is left out, other visible cases are found', async () => {
    const { service, ctx } = setup();
    const result = await searchKnowledge(
      service,
      ctx,
      p,
      { selfKnowledge: { query: 'System X' }, retrievalTerms: ['System X'] },
      { caseId: 'case-own', conversationCaseId: 'case-own' }
    );
    const cases = result.evidence.filter((hit) => hit.source === 'cases');
    expect(cases.map((hit) => hit.metadata.name)).toEqual(['Fall F-2']);
  });

  test('without a case of the conversation every visible case is searched', async () => {
    const { service, ctx } = setup();
    const result = await searchKnowledge(service, ctx, p, {
      selfKnowledge: { query: 'System X' },
      retrievalTerms: ['System X'],
    });
    const cases = result.evidence.filter((hit) => hit.source === 'cases');
    expect(cases.map((hit) => hit.metadata.name)).toEqual(['Fall F-1', 'Fall F-2']);
  });
});

describe('D7 case reference on request left out', () => {
  test('the person forbids case identifiers: no reference line, ordered or not', () => {
    expect(caseReferenceLine({ displayRef: 'F-9', omitted: true })).toBe('');
    expect(
      caseReferenceLine({ displayRef: 'F-9', ordered: true, opened: true, omitted: true })
    ).toBe('');
    expect(caseReferenceLine({ displayRef: 'F-9', hint: true, omitted: true })).toBe('');
    expect(caseReferenceLine({ displayRef: 'F-9' })).toBe('Fall F-9');
  });

  test('the preference needs a literal basis, lasts and can be revoked', () => {
    expect(PREFERENCES.properties.caseReference.enum).toEqual(['unchanged', 'omit', 'usual']);
    const message = 'Gib keine Fallkennungen aus.';
    const set = mergePreferences({}, { basis: message, caseReference: 'omit' }, message);
    expect(set.caseReference).toBe('omit');
    expect(hasConversationPreferences(set)).toBe(true);
    const unproven = mergePreferences({}, { basis: 'erfunden', caseReference: 'omit' }, message);
    expect(unproven.caseReference).toBeUndefined();
    const kept = mergePreferences(set, { basis: '', caseReference: 'unchanged' }, 'Weiter.');
    expect(kept.caseReference).toBe('omit');
    const revoked = mergePreferences(
      set,
      { basis: 'Fallnummer wieder anzeigen', caseReference: 'usual' },
      'Bitte die Fallnummer wieder anzeigen.'
    );
    expect(revoked.caseReference).toBe('usual');
    expect(hasConversationPreferences({ caseReference: 'usual' })).toBe(false);
  });
});
