#!/usr/bin/env node
'use strict';

/**
 * Check the CET release contract (config/release/v1.contract.json).
 *
 *   node scripts/check-release-contract.js               check schema, claims, routes, lock
 *   node scripts/check-release-contract.js --release     also require the package version and
 *                                                        every acceptance criterion passed
 *   node scripts/check-release-contract.js --digest      print the digest the console pins
 *   node scripts/check-release-contract.js --write-lock  record the current contract as lock
 */

const fs = require('node:fs');
const path = require('node:path');
const { CONTRACT_PATH, contractDigest, checkContract, lockOf } = require('../src/release-contract');

const ROOT = path.resolve(__dirname, '..');
const args = new Set(process.argv.slice(2));
const bytes = fs.readFileSync(path.join(ROOT, CONTRACT_PATH));

if (args.has('--digest')) {
  process.stdout.write(`${contractDigest(bytes)}\n`);
  process.exit(0);
}

if (args.has('--write-lock')) {
  const contract = JSON.parse(bytes);
  const file = path.join(ROOT, contract.compatibility.lock);
  fs.writeFileSync(file, `${JSON.stringify(lockOf(contract), null, 2)}\n`);
  process.stdout.write(`lock written: ${contract.compatibility.lock}\n`);
  process.exit(0);
}

const errors = checkContract({ root: ROOT, release: args.has('--release') });
if (errors.length) {
  for (const error of errors) process.stderr.write(`✗ ${error}\n`);
  process.exit(1);
}
process.stdout.write(`release contract ok (${contractDigest(bytes)})\n`);
