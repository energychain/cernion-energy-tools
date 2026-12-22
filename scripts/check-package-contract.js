#!/usr/bin/env node
'use strict';

/**
 * Check every package in packages/ against the platform contract and run its deterministic test
 * cases through the generic engines. Exit code 1 on any violation or failed case.
 */

const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');
const {
  inspectPackage,
  byCodePoint,
  readPackageFiles,
  CONTRACT_VERSION,
} = require('../src/case-packages/contract');
const { createPackageCatalog } = require('../src/case-packages/catalog');
const { createPackageRuntime } = require('../src/case-packages/runtime');

const ROOT = path.resolve(__dirname, '..');
const PACKAGES_DIR = path.join(ROOT, 'packages');

function listPackages(dir = PACKAGES_DIR) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(dir, entry.name))
    .sort(byCodePoint);
}

function findingFailures(findings, expect) {
  const failures = [];
  for (const want of expect.findings || []) {
    const got = findings.find((f) => f.ruleId === want.ruleId);
    if (!got) {
      failures.push(`finding ${want.ruleId} missing`);
      continue;
    }
    if ('dueDate' in want && (got.dueDate ?? null) !== want.dueDate)
      failures.push(`${want.ruleId}: dueDate ${got.dueDate ?? null}, expected ${want.dueDate}`);
    if (want.severity && got.severity !== want.severity)
      failures.push(`${want.ruleId}: severity ${got.severity}, expected ${want.severity}`);
    if (want.messageIncludes && !String(got.message).includes(want.messageIncludes))
      failures.push(`${want.ruleId}: message lacks "${want.messageIncludes}"`);
  }
  for (const id of expect.noFindings || [])
    if (findings.some((f) => f.ruleId === id)) failures.push(`unexpected finding ${id}`);
  return failures;
}

function checklistFailures(checklist, expect) {
  const ids = (list) => list.map((i) => i.id);
  const failures = [];
  for (const id of expect.checklistOpen || [])
    if (!ids(checklist.open).includes(id)) failures.push(`checklist item ${id} not open`);
  for (const id of expect.checklistDone || [])
    if (!ids(checklist.done).includes(id)) failures.push(`checklist item ${id} not done`);
  for (const id of expect.checklistAbsent || [])
    if (ids(checklist.items).includes(id)) failures.push(`checklist item ${id} present`);
  if ('complete' in expect && checklist.complete !== expect.complete)
    failures.push(`checklist complete ${checklist.complete}, expected ${expect.complete}`);
  return failures;
}

function handoverFailures(handovers, expect) {
  if (!expect.handover) return [];
  const got = handovers.map((h) => h.id).sort(byCodePoint);
  const want = [...expect.handover].sort(byCodePoint);
  return JSON.stringify(got) === JSON.stringify(want)
    ? []
    : [`handover ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`];
}

/** @returns {string[]} failures of one test case */
function checkCase(runtime, testCase) {
  const result = runtime.evaluateCase({
    casetype: testCase.casetype,
    facts: testCase.facts,
    today: testCase.today,
    extensions: testCase.extensions || {},
  });
  const expect = testCase.expect || {};
  return [
    ...findingFailures(result.findings, expect),
    ...checklistFailures(result.checklist, expect),
    ...handoverFailures(result.handovers, expect),
  ];
}

/** Catalog of the base packages in `dirs`, for `extends` (task packages are checked one by one). */
function baseCatalog(dirs) {
  const catalog = createPackageCatalog();
  for (const dir of dirs) {
    try {
      const files = readPackageFiles(dir);
      if (YAML.parse(files['package.yaml'] || '')?.kind === 'base') catalog.add(files, { dir });
    } catch {
      // reported when the directory itself is checked
    }
  }
  return catalog;
}

function checkPackage(dir, { resolveBase } = {}) {
  const inspected = inspectPackage(dir, { resolveBase });
  if (!inspected.ok) return { id: path.basename(dir), errors: inspected.errors, cases: 0 };
  const runtime = createPackageRuntime(inspected.pkg);
  const errors = [];
  for (const testCase of inspected.pkg.tests)
    for (const failure of checkCase(runtime, testCase)) errors.push(`${testCase.id}: ${failure}`);
  return { id: inspected.pkg.manifest.id, errors, cases: inspected.pkg.tests.length };
}

function main() {
  const dirs = listPackages();
  const { resolveBase } = baseCatalog(dirs);
  let failed = false;
  console.log(`Package contract ${CONTRACT_VERSION}: ${dirs.length} package(s)`);
  for (const dir of dirs) {
    const result = checkPackage(dir, { resolveBase });
    if (result.errors.length) {
      failed = true;
      console.log(`✗ ${result.id}`);
      result.errors.forEach((e) => console.log(`  - ${e}`));
    } else {
      console.log(`✓ ${result.id} (${result.cases} test cases)`);
    }
  }
  process.exit(failed ? 1 : 0);
}

if (require.main === module) main();

module.exports = { listPackages, baseCatalog, checkPackage, checkCase, PACKAGES_DIR };
