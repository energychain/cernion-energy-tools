'use strict';

const { listPackages, checkPackage } = require('../../scripts/check-package-contract');

// Every package in packages/ must satisfy the platform contract and pass its own test cases on
// every platform change. A failing package blocks the merge.
describe('published packages', () => {
  const dirs = listPackages();

  it('finds at least one package', () => {
    expect(dirs.length).toBeGreaterThan(0);
  });

  it.each(dirs.map((dir) => [require('path').basename(dir), dir]))(
    '%s satisfies the contract and its test cases',
    (_name, dir) => {
      const result = checkPackage(dir);
      expect(result.errors).toEqual([]);
      expect(result.cases).toBeGreaterThan(0);
    }
  );
});
