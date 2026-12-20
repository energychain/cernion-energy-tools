'use strict';

const path = require('path');
const fs = require('fs');
const {
  validateCatalog,
  previewImport,
  applyImport,
  resolvePrice,
  isSellable,
  buildQuote,
} = require('../../src/connect/catalog');

const catalog = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../../config/connect/catalog.v1.json'), 'utf8')
);

// Synthetic test prices. They are not proposed prices and are never sold.
const priceVersion = (sku, netCents, status = 'draft') => ({
  sku,
  productVersion: 1,
  priceVersion: 'test-1',
  netCents,
  currency: 'EUR',
  validFrom: '2027-01-01',
  validTo: null,
  status,
});
const testPrices = [
  priceVersion('CC-TEAM', 100000),
  priceVersion('CC-PRO', 200000),
  priceVersion('CC-SEAT', 5000),
  priceVersion('CC-MOD-GRID', 30000),
  priceVersion('CC-MOD-REG', 30000),
  priceVersion('CC-MOD-BRIEF', 20000),
  priceVersion('CC-SETUP', 150000),
];

describe('Connect catalog v1', () => {
  test('the shipped catalog is valid, not for sale and has no prices', () => {
    expect(validateCatalog(catalog)).toEqual({ valid: true, errors: [] });
    expect(catalog.saleEnabled).toBe(false);
    const items = [...catalog.plans, ...catalog.addons];
    expect(items.every((item) => item.netCents === null)).toBe(true);
  });

  test('rejects duplicate SKUs and add-ons for unknown plans', () => {
    const broken = JSON.parse(JSON.stringify(catalog));
    broken.plans.push({ ...broken.plans[1] });
    broken.addons[0].plans = ['CC-NOPE'];
    const result = validateCatalog(broken);
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('duplicate sku CC-TEAM@1'),
        expect.stringContaining('CC-SEAT references unknown plan CC-NOPE'),
      ])
    );
  });

  describe('import', () => {
    test('a second import without changes creates nothing new', () => {
      const store = new Map();
      const first = previewImport(catalog, store);
      expect(first.every((row) => row.status === 'new')).toBe(true);
      applyImport(first, store, { confirm: true, environment: 'test' });
      const sizeAfterFirst = store.size;

      const second = previewImport(catalog, store);
      expect(second.every((row) => row.status === 'unchanged')).toBe(true);
      applyImport(second, store, { confirm: true, environment: 'test' });
      expect(store.size).toBe(sizeAfterFirst);
    });

    test('a changed item under the same SKU and version is a conflict and blocks the import', () => {
      const store = new Map();
      applyImport(previewImport(catalog, store), store, { confirm: true, environment: 'test' });
      const changed = JSON.parse(JSON.stringify(catalog));
      changed.plans[1].calls = 2000;
      const preview = previewImport(changed, store);
      expect(preview.find((row) => row.key === 'CC-TEAM@1').status).toBe('conflict');
      expect(() => applyImport(preview, store, { confirm: true, environment: 'test' })).toThrow(
        /conflict/
      );
      expect(store.get('CC-TEAM@1').calls).toBe(1000);
    });

    test('nothing is applied without explicit confirmation or outside the test environment', () => {
      const store = new Map();
      const preview = previewImport(catalog, store);
      expect(() => applyImport(preview, store, {})).toThrow(/confirm/);
      expect(() =>
        applyImport(preview, store, { confirm: true, environment: 'production' })
      ).toThrow(/test environment/);
      expect(store.size).toBe(0);
    });
  });

  describe('prices', () => {
    test('a missing price is not zero euros', () => {
      expect(resolvePrice([], 'CC-TEAM', '2027-02-01')).toBeNull();
      expect(isSellable(catalog, [], 'CC-TEAM', '2027-02-01')).toBe(false);
    });

    test('a draft price never makes an item sellable', () => {
      const approvedCatalog = { ...catalog, saleEnabled: true };
      expect(isSellable(approvedCatalog, testPrices, 'CC-TEAM', '2027-02-01')).toBe(false);
      const approved = [priceVersion('CC-TEAM', 100000, 'approved')];
      expect(isSellable(approvedCatalog, approved, 'CC-TEAM', '2027-02-01')).toBe(true);
      expect(isSellable(catalog, approved, 'CC-TEAM', '2027-02-01')).toBe(false);
    });

    test('add-ons need their own approved price', () => {
      const approvedCatalog = { ...catalog, saleEnabled: true };
      const approved = [priceVersion('CC-TEAM', 100000, 'approved')];
      expect(isSellable(approvedCatalog, approved, 'CC-SEAT', '2027-02-01')).toBe(false);
    });

    test('locked SKUs are never sellable', () => {
      const approvedCatalog = { ...catalog, saleEnabled: true };
      const approved = [{ ...priceVersion('CC-ENTERPRISE', 1, 'approved') }];
      expect(isSellable(approvedCatalog, approved, 'CC-ENTERPRISE', '2027-02-01')).toBe(false);
    });

    test('a price version only applies within its validity interval', () => {
      const prices = [
        { ...priceVersion('CC-TEAM', 100000, 'approved'), validTo: '2027-06-30' },
        {
          ...priceVersion('CC-TEAM', 120000, 'approved'),
          priceVersion: 'test-2',
          validFrom: '2027-07-01',
        },
      ];
      expect(resolvePrice(prices, 'CC-TEAM', '2027-03-01').netCents).toBe(100000);
      expect(resolvePrice(prices, 'CC-TEAM', '2027-07-01').netCents).toBe(120000);
      expect(resolvePrice(prices, 'CC-TEAM', '2026-12-01')).toBeNull();
    });
  });

  describe('quote calculator', () => {
    const at = '2027-02-01';

    test('25 persons with GRID and REG: Team variant', () => {
      const quote = buildQuote(catalog, testPrices, {
        plan: 'CC-TEAM',
        persons: 25,
        modules: ['GRID', 'REG'],
        includedModule: 'GRID',
        at,
      });
      expect(quote.positions.map((p) => [p.sku, p.quantity])).toEqual([
        ['CC-TEAM', 1],
        ['CC-SEAT', 15],
        ['CC-MOD-REG', 1],
      ]);
      expect(quote.monthlyNetCents).toBe(100000 + 15 * 5000 + 30000);
      expect(quote.oneTimeNetCents).toBe(0);
      expect(quote.quota).toEqual({ seats: 25, calls: 1000, window: 'calendar_month' });
      expect(quote.sellable).toBe(false);
    });

    test('25 persons with GRID and REG: Pro variant without add-ons', () => {
      const quote = buildQuote(catalog, testPrices, {
        plan: 'CC-PRO',
        persons: 25,
        modules: ['GRID', 'REG'],
        at,
      });
      expect(quote.positions.map((p) => [p.sku, p.quantity])).toEqual([['CC-PRO', 1]]);
      expect(quote.monthlyNetCents).toBe(200000);
      expect(quote.quota).toEqual({ seats: 25, calls: 5000, window: 'calendar_month' });
    });

    test('50 persons on Pro: Pro plus 25 extra seats', () => {
      const quote = buildQuote(catalog, testPrices, { plan: 'CC-PRO', persons: 50, at });
      expect(quote.positions.map((p) => [p.sku, p.quantity])).toEqual([
        ['CC-PRO', 1],
        ['CC-SEAT', 25],
      ]);
      expect(quote.quota.calls).toBe(5000);
    });

    test('Pro plus an already included module is rejected', () => {
      expect(() =>
        buildQuote(catalog, testPrices, {
          plan: 'CC-PRO',
          persons: 10,
          extraModules: ['REG'],
          at,
        })
      ).toThrow(/REG is already included in CC-PRO/);
    });

    test('Team does not charge the included module again', () => {
      expect(() =>
        buildQuote(catalog, testPrices, {
          plan: 'CC-TEAM',
          persons: 10,
          includedModule: 'GRID',
          extraModules: ['GRID'],
          at,
        })
      ).toThrow(/GRID is already included in CC-TEAM/);
    });

    test('setup is a separate one-time amount and is never added automatically', () => {
      const without = buildQuote(catalog, testPrices, {
        plan: 'CC-TEAM',
        persons: 5,
        includedModule: 'GRID',
        at,
      });
      expect(without.positions.some((p) => p.sku === 'CC-SETUP')).toBe(false);
      const withSetup = buildQuote(catalog, testPrices, {
        plan: 'CC-TEAM',
        persons: 5,
        includedModule: 'GRID',
        setup: true,
        at,
      });
      expect(withSetup.oneTimeNetCents).toBe(150000);
      expect(withSetup.monthlyNetCents).toBe(100000);
    });

    test('the pilot is one-time revenue and never recurring', () => {
      const prices = [...testPrices, priceVersion('CC-PILOT', 400000)];
      const quote = buildQuote(catalog, prices, { plan: 'CC-PILOT', persons: 5, at });
      expect(quote.monthlyNetCents).toBe(0);
      expect(quote.oneTimeNetCents).toBe(400000);
      expect(quote.quota).toEqual({ seats: 5, calls: 500, window: 'term', days: 30 });
      expect(() => buildQuote(catalog, prices, { plan: 'CC-PILOT', persons: 6, at })).toThrow(
        /CC-PILOT allows at most 5 seats/
      );
      expect(() =>
        buildQuote(catalog, prices, { plan: 'CC-PILOT', persons: 5, setup: true, at })
      ).toThrow(/CC-SETUP is not available for CC-PILOT/);
    });

    test('a missing price yields no total instead of zero', () => {
      const quote = buildQuote(catalog, [], {
        plan: 'CC-TEAM',
        persons: 12,
        includedModule: 'GRID',
        at,
      });
      expect(quote.monthlyNetCents).toBeNull();
      expect(quote.missingPrices).toEqual(['CC-TEAM', 'CC-SEAT']);
    });

    test('Team needs exactly one chosen included module', () => {
      expect(() => buildQuote(catalog, testPrices, { plan: 'CC-TEAM', persons: 5, at })).toThrow(
        /CC-TEAM needs one included module/
      );
    });
  });
});
