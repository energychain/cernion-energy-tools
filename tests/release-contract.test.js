'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Ajv = require('ajv');
const {
  CONTRACT_PATH,
  contractDigest,
  checkContract,
  lockOf,
  priceErrors,
  releaseErrors,
} = require('../src/release-contract');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const contract = () => read(CONTRACT_PATH);
const lock = () => read('config/release/v1.contract.lock.json');
const check = (c, l = lockOf(c)) => checkContract({ root: ROOT, contract: c, lock: l });

describe('release contract v1', () => {
  test('the checked-in contract passes against schema, routes and its lock', () => {
    expect(checkContract({ root: ROOT })).toEqual([]);
  });

  test('the lock matches the contract, so the console sync path sees no silent change', () => {
    expect(lockOf(contract())).toEqual(lock());
  });

  test('the digest is the SHA-256 of the file bytes', () => {
    const bytes = fs.readFileSync(path.join(ROOT, CONTRACT_PATH));
    expect(contractDigest(bytes)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(contractDigest(Buffer.from(bytes))).toBe(contractDigest(bytes));
    expect(contractDigest(Buffer.concat([bytes, Buffer.from(' ')]))).not.toBe(
      contractDigest(bytes)
    );
  });

  test('no capability claims more than an internal team can assert', () => {
    const c = contract();
    c.capabilities[0].reached = 'external_test_confirmed';
    c.capabilities[0].evidence.repeated_internal_use = ['x'];
    c.capabilities[0].evidence.external_test_confirmed = ['x'];
    expect(check(c).join('\n')).toMatch(/needs a recorded human confirmation/);
  });

  test('every level up to the reached one needs evidence, none above it', () => {
    const c = contract();
    const cap = c.capabilities.find((x) => x.reached === 'conversation_replay_verified');
    delete cap.evidence.deployed;
    expect(check(c).join('\n')).toMatch(new RegExp(`${cap.id}: no evidence for deployed`));
    const d = contract();
    const planned = d.capabilities[0];
    planned.reached = null;
    planned.evidence = { code_merged: ['PR #1'] };
    expect(check(d).join('\n')).toMatch(/evidence for code_merged above its reached level/);
  });

  test('activation is unreachable without readback and the isolation test', () => {
    const c = contract();
    c.consoleContract.operationStates.transitions.provisioning.push('active_verified');
    expect(check(c).join('\n')).toMatch(/activation is reachable without readback/);
  });

  test('a price-like value other than null is refused', () => {
    const c = contract();
    c.consoleContract.entitlements[0].netCents = 100;
    expect(check(c).join('\n')).toMatch(/entitlements\/0 must NOT have additional properties/);
    expect(priceErrors({ plans: [{ netCents: 100 }, { netCents: null }], offer: false })).toEqual([
      'price-like field /plans/0/netCents must be null or false',
    ]);
  });

  test('a removed or moved endpoint breaks compatibility within major version 1', () => {
    const c = contract();
    const before = lock();
    c.consoleContract.endpoints = c.consoleContract.endpoints.filter((e) => e.id !== 'case_state');
    expect(check(c, before).join('\n')).toMatch(/endpoint case_state was removed/);
    const d = contract();
    d.consoleContract.endpoints.find((e) => e.id === 'case_backlog').mount = '/api/v2';
    expect(check(d, before).join('\n')).toMatch(/endpoint case_backlog changed/);
  });

  test('an available endpoint must exist in its service; a planned one must not yet', () => {
    const c = contract();
    c.consoleContract.endpoints.find((e) => e.id === 'case_state').path = '/cases/:caseId/nowhere';
    expect(check(c).join('\n')).toMatch(
      /case_state: GET \/cases\/:caseId\/nowhere is not declared/
    );
    const d = contract();
    d.consoleContract.endpoints.find((e) => e.id === 'case_state').status = 'planned';
    expect(check(d).join('\n')).toMatch(/is declared, mark it available/);
  });

  test('an entitlement may only name known capabilities', () => {
    const c = contract();
    c.consoleContract.entitlements[0].capabilities.push('free_chat');
    expect(check(c).join('\n')).toMatch(/unknown capability free_chat/);
  });

  test('a passed acceptance criterion needs evidence', () => {
    const c = contract();
    c.acceptance[0].status = 'passed';
    delete c.acceptance[0].evidence;
    expect(check(c).join('\n')).toMatch(/passed without evidence/);
  });

  test('the 1.0.0 release needs the version bump and every criterion passed', () => {
    const c = contract();
    expect(releaseErrors(c, '0.99.22').join('\n')).toMatch(/package version 0.99.22/);
    for (const item of c.acceptance) {
      item.status = 'passed';
      item.evidence = ['run'];
    }
    expect(releaseErrors(c, '1.0.0')).toEqual([]);
  });
});

describe('evidence-readiness result schema v1', () => {
  const schema = read('config/release/evidence-readiness-result.v1.schema.json');
  const validate = new Ajv({ allErrors: true }).compile(schema);
  const sample = () => ({
    format: 'evidence-readiness-result',
    formatVersion: '1.0.0',
    generatedAt: '2027-01-04T09:00:00.000Z',
    mode: 'synthetic',
    reference: { tenantRef: 't-1a2b', caseRef: 'c-3c4d' },
    purpose: { summary: 'Invoice dispatched, payment open', scope: null },
    state: { lifecycle: 'open', lastSecuredStep: 'invoice sent', targetState: 'payment received' },
    evidence: {
      present: [
        {
          id: 'e1',
          summary: 'dispatch confirmation',
          origin: 'user_reported',
          reliability: 'user_reported',
          capturedAt: null,
          turn: 2,
        },
      ],
      missing: ['payment receipt'],
      contradictions: [],
    },
    blocker: { class: 'rueckmeldung_extern', label: 'waiting for payment' },
    nextAction: {
      action: 'check the payment receipt',
      role: 'Fachbearbeitung',
      reviewDay: '2027-01-11',
      reviewDayKind: 'proposed',
    },
    aging: { openDays: 3, idleDays: 1, overdue: false },
    meetings: { decisions: [], openAssumptions: [] },
    closure: { ready: false, criteria: [{ criterion: 'payment received', evidenced: false }] },
    recommendation: { internal: true, value: 'continue', reason: 'payment still open' },
    history: [{ turn: 1, event: 'opened', reason: null }],
    audit: { stateTurn: 3, digest: `sha256:${'a'.repeat(64)}`, receiptRefs: [] },
    commercialBoundary: {
      legalAdvice: false,
      processApproval: false,
      productionPromise: false,
      impactPromise: false,
      price: null,
      offer: null,
    },
  });

  test('a complete synthetic result validates', () => {
    expect(validate(sample())).toBe(true);
  });

  test('the commercial boundary cannot carry a price or a legal statement', () => {
    const priced = sample();
    priced.commercialBoundary.price = 100;
    expect(validate(priced)).toBe(false);
    const legal = sample();
    legal.commercialBoundary.legalAdvice = true;
    expect(validate(legal)).toBe(false);
  });

  test('the recommendation is internal and one of continue, pivot, park, kill', () => {
    const r = sample();
    r.recommendation.value = 'buy';
    expect(validate(r)).toBe(false);
    const external = sample();
    external.recommendation.internal = false;
    expect(validate(external)).toBe(false);
  });

  test('unknown fields are refused, so nothing internal slips into the export', () => {
    const r = sample();
    r.reference.tenantId = 'real-id';
    expect(validate(r)).toBe(false);
  });
});
