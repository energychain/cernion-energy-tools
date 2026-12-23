'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const PouchDB = require('pouchdb');
const {
  CASE_AUDIT_CATEGORIES,
  CaseAuditJournal,
  turnEvents,
} = require('../src/case-audit-journal');
const { closeBlockers, settleGate } = require('../src/workbench-case-audit');

// RFP FR-AUD-001: an append-only, hash-chained journal per case.
describe('case audit journal', () => {
  let dir, db, journal;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-case-audit-'));
    db = new PouchDB(path.join(dir, 'journal'));
    journal = new CaseAuditJournal(db);
  });
  afterEach(async () => {
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const event = (category, extra = {}) => ({
    category,
    actorId: 'actor-a',
    roles: ['ROLE_ALPHA'],
    objectRef: 'case:SYN-AUD-UNIT',
    objectVersion: 1,
    outcome: { note: category },
    ...extra,
  });

  test('entries carry seq, time, actor, versions and a chain; verify passes', async () => {
    await journal.append('tenant-a', 'SYN-AUD-UNIT', [event('signal'), event('classification')]);
    await journal.append('tenant-a', 'SYN-AUD-UNIT', [event('routing')]);
    const entries = await journal.entries('tenant-a', 'SYN-AUD-UNIT');
    expect(entries.map((row) => [row.seq, row.category])).toEqual([
      [1, 'signal'],
      [2, 'classification'],
      [3, 'routing'],
    ]);
    expect(entries[0]).toMatchObject({
      caseId: 'SYN-AUD-UNIT',
      tenantId: 'tenant-a',
      actorId: 'actor-a',
      roles: ['ROLE_ALPHA'],
      objectRef: 'case:SYN-AUD-UNIT',
      readinessRuleVersion: expect.stringMatching(/^readiness-/),
      previousHash: null,
    });
    expect(entries[0].versions).toHaveProperty('caseState');
    expect(entries[1].previousHash).toBe(entries[0].entryHash);
    const verify = await journal.verify('tenant-a', 'SYN-AUD-UNIT');
    expect(verify).toMatchObject({
      chainIntact: true,
      entryCount: 3,
      categoriesPresent: ['signal', 'classification', 'routing'],
      referencesResolvable: true,
    });
    expect(verify.missingCategories).toEqual(CASE_AUDIT_CATEGORIES.slice(3));
  });

  test('concurrent appends of one case keep one chain without gaps', async () => {
    await Promise.all(
      ['signal', 'evidence', 'correction', 'correction_review'].map((category) =>
        journal.append('tenant-a', 'SYN-AUD-UNIT', [event(category)])
      )
    );
    const entries = await journal.entries('tenant-a', 'SYN-AUD-UNIT');
    expect(entries.map((row) => row.seq)).toEqual([1, 2, 3, 4]);
    expect((await journal.verify('tenant-a', 'SYN-AUD-UNIT')).chainIntact).toBe(true);
  });

  test('a changed entry breaks the verification', async () => {
    await journal.append('tenant-a', 'SYN-AUD-UNIT', [event('signal'), event('closing')]);
    const docs = (await db.allDocs({ include_docs: true })).rows.map((row) => row.doc);
    const closing = docs.find((doc) => doc.decision === 'closing');
    await db.put({ ...closing, metadata: { ...closing.metadata, outcome: { note: 'changed' } } });
    const verify = await journal.verify('tenant-a', 'SYN-AUD-UNIT');
    expect(verify.chainIntact).toBe(false);
    expect(verify.failures).toEqual([{ seq: 2, reason: 'entry_hash_mismatch' }]);
  });

  test('an unknown category is refused; other cases and tenants keep their own chains', async () => {
    await expect(journal.append('tenant-a', 'SYN-AUD-UNIT', [event('other')])).rejects.toThrow(
      'Unknown case audit category'
    );
    await journal.append('tenant-a', 'SYN-AUD-UNIT', [event('signal')]);
    await journal.append('tenant-b', 'SYN-AUD-UNIT', [event('signal')]);
    expect(await journal.entries('tenant-a', 'SYN-AUD-UNIT')).toHaveLength(1);
    expect((await journal.entries('tenant-b', 'SYN-AUD-UNIT'))[0].seq).toBe(1);
  });

  test('references the caller cannot resolve are reported', async () => {
    await journal.append('tenant-a', 'SYN-AUD-UNIT', [
      event('evidence', { objectRef: 'evidence:missing' }),
    ]);
    const verify = await journal.verify('tenant-a', 'SYN-AUD-UNIT', async (ref) =>
      ref.startsWith('case:')
    );
    expect(verify).toMatchObject({
      referencesResolvable: false,
      unresolvedReferences: ['evidence:missing'],
    });
  });

  test('a routed turn yields the signal only on the first turn, without the request text', () => {
    const state = {
      cetCaseId: 'c1',
      caseStateVersion: 1,
      currentDomain: 'domain-a',
      activeCapabilityIds: ['cap-a'],
      activeReceiptIds: [],
    };
    const classification = { primaryDomain: 'domain-a', transition: { type: 'new' } };
    const first = turnEvents({ first: true, state, classification, request: 'Anfrage SYN-1' });
    expect(first.map((row) => row.category)).toEqual(['signal', 'classification', 'routing']);
    expect(JSON.stringify(first)).not.toContain('Anfrage');
    const later = turnEvents({ first: false, state, classification, request: 'weiter' });
    expect(later.map((row) => row.category)).toEqual(['classification', 'routing']);
  });
});

describe('gate write-back and closing check', () => {
  test('an approved decision gate settles the decisions it named', () => {
    const state = {
      decisionRequest: { itemId: 'i1', role: 'ROLE_B' },
      decisions: [
        { id: 'D1', statement: 'Freigabe A', status: 'open' },
        { id: 'D2', statement: 'Freigabe B', status: 'open' },
      ],
    };
    const next = settleGate(
      state,
      'decisionRequest',
      { status: 'approved', actorId: 'actor-c', at: 't', reason: 'passt' },
      { itemId: 'i1', payload: { decisions: ['Freigabe A'] } }
    );
    expect(next.decisionRequest).toMatchObject({ itemId: 'i1', status: 'approved' });
    expect(next.decisions.map((row) => row.status)).toEqual(['taken', 'open']);
  });

  test('open gates, unreviewed corrections and a discarded case block the closing', () => {
    expect(closeBlockers({}, null)).toEqual([]);
    expect(
      closeBlockers(
        { disposition: 'discarded' },
        {
          triageRequest: { itemId: 't1' },
          decisionRequest: { itemId: 'd1', status: 'approved' },
          envelopeCorrections: [{ id: 'EC-1' }, { id: 'EC-2', review: { decision: 'approved' } }],
        }
      )
    ).toEqual([
      { kind: 'case_discarded' },
      { kind: 'gate_open', gate: 'triageRequest', itemId: 't1' },
      { kind: 'correction_unreviewed', correctionId: 'EC-1' },
    ]);
  });
});
