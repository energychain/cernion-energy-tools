'use strict';

// A case's evidence is read as one key range instead of a scan of every tenant's evidence; the
// documents source of the knowledge search scanned the whole store once per visible case and ran
// out of its budget ("Dokumente (gerade nicht erreichbar)").
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const PouchDB = require('pouchdb');
const { WorkbenchStore } = require('../src/workbench-store');

function evidence(tenantId, caseId, evidenceId, extra = {}) {
  return {
    tenantId,
    caseId,
    actorId: 'person-a',
    evidenceId,
    evidenceType: 'document',
    label: evidenceId,
    sourceType: 'upload',
    ...extra,
  };
}

test('listEvidence reads only the case range and never a neighbouring case or tenant', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-evidence-range-'));
  const evidenceDb = new PouchDB(path.join(dir, 'evidence'));
  const store = new WorkbenchStore({ evidenceDb });
  try {
    await store.saveEvidence(evidence('tenant-a', 'case-1', 'e1'));
    await store.saveEvidence(evidence('tenant-a', 'case-1', 'e2'));
    await store.saveEvidence(evidence('tenant-a', 'case-10', 'e3'));
    await store.saveEvidence(evidence('tenant-a', 'case', 'e4'));
    await store.saveEvidence(evidence('tenant-ab', 'case-1', 'e5'));
    const allDocs = jest.spyOn(evidenceDb, 'allDocs');
    const rows = await store.listEvidence({ tenantId: 'tenant-a', caseId: 'case-1' });
    expect(rows.map((row) => row.evidenceId).sort()).toEqual(['e1', 'e2']);
    expect(allDocs).toHaveBeenCalledWith(
      expect.objectContaining({ startkey: 'evidence:tenant-a:case-1:' })
    );
    expect(
      (await store.listEvidence({ tenantId: 'tenant-a', caseId: 'case' })).map(
        (row) => row.evidenceId
      )
    ).toEqual(['e4']);
  } finally {
    await evidenceDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a source fingerprint is only a duplicate within the same case', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet-evidence-range-'));
  const evidenceDb = new PouchDB(path.join(dir, 'evidence'));
  const store = new WorkbenchStore({ evidenceDb });
  try {
    await store.saveEvidence(evidence('tenant-a', 'case-1', 'e1', { sourceFingerprint: 'fp-1' }));
    const again = await store.saveEvidence(
      evidence('tenant-a', 'case-1', 'e2', { sourceFingerprint: 'fp-1' })
    );
    expect(again).toMatchObject({ duplicate: true, duplicateOf: 'e1' });
    const other = await store.saveEvidence(
      evidence('tenant-a', 'case-2', 'e3', { sourceFingerprint: 'fp-1' })
    );
    expect(other.duplicate).toBe(false);
  } finally {
    await evidenceDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
