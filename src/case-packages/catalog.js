'use strict';

/**
 * Package catalog: every package this instance knows, by id, version and model id.
 *
 * Built-in packages live in `packages/` (shipped with the platform); further directories can be
 * named in CET_PACKAGES_DIRS (path-delimiter separated), e.g. a private package repository.
 * Imported packages (file maps, see services/packages.service.js) are added at runtime.
 * Base packages are loaded before the task packages that extend them.
 *
 * A model id belongs to exactly one package id; the newest version answers.
 */

const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');
const { byCodePoint, inspectFiles, readPackageFiles, PackageContractError } = require('./contract');
const { createPackageRuntime } = require('./runtime');

const BUILTIN_DIR = path.join(__dirname, '..', '..', 'packages');

function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

function majorOf(version) {
  return Number(String(version).split('.')[0]);
}

function manifestKind(files) {
  try {
    return YAML.parse(files['package.yaml'])?.kind === 'base' ? 'base' : 'task';
  } catch {
    return 'task';
  }
}

/** Catalog entry of one stored version. */
function summary(entry) {
  const { pkg, source } = entry;
  const m = pkg.manifest;
  return {
    id: m.id,
    version: m.version,
    kind: pkg.kind,
    title: m.title,
    family: m.family,
    modelId: m.modelId || null,
    chat: Boolean(pkg.conversation),
    extends: pkg.base,
    contract: m.contract,
    review: m.review.status,
    contentHash: pkg.contentHash,
    source,
  };
}

function createPackageCatalog() {
  const byId = new Map(); // id → Map(version → { pkg, source, files })
  const runtimes = new Map();

  function versionsOf(id) {
    return [...(byId.get(id)?.values() || [])].sort((a, b) =>
      compareVersions(b.pkg.manifest.version, a.pkg.manifest.version)
    );
  }

  /** Newest version of `id` (optionally of one major). */
  function latest(id, major = null) {
    return (
      versionsOf(id).find((e) => major === null || majorOf(e.pkg.manifest.version) === major) ||
      null
    );
  }

  const resolveBase = (ref) => latest(ref.id, ref.major)?.pkg || null;

  function modelOwner(modelId) {
    for (const [id, versions] of byId)
      for (const entry of versions.values()) if (entry.pkg.manifest.modelId === modelId) return id;
    return null;
  }

  /**
   * Check a file map and add it. Refuses a package whose model id another package already uses
   * and a second content under an existing id and version.
   * @returns {{ ok: boolean, errors: string[], pkg: object|null, unchanged?: boolean }}
   */
  function add(files, { source = 'import', dir = null } = {}) {
    const result = inspectFiles(files, { resolveBase, dir });
    if (!result.ok) return result;
    const { pkg } = result;
    const { id, version, modelId } = pkg.manifest;
    const existing = byId.get(id)?.get(version);
    if (existing) {
      if (existing.pkg.contentHash === pkg.contentHash)
        return { ok: true, errors: [], pkg: existing.pkg, unchanged: true };
      return {
        ok: false,
        errors: [`${id} ${version} exists with other content; raise the version`],
        pkg: null,
      };
    }
    const owner = modelId ? modelOwner(modelId) : null;
    if (owner && owner !== id)
      return { ok: false, errors: [`modelId ${modelId} belongs to package ${owner}`], pkg: null };
    if (!byId.has(id)) byId.set(id, new Map());
    byId.get(id).set(version, { pkg, source, files });
    runtimes.delete(id);
    return result;
  }

  /** Load every package directory below `root` (bases first). Throws on a broken package. */
  function loadDirectory(root, source = 'builtin') {
    if (!fs.existsSync(root)) return [];
    const dirs = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(root, d.name, 'package.yaml')))
      .map((d) => path.join(root, d.name))
      .sort(byCodePoint);
    const loaded = dirs.map((dir) => ({ dir, files: readPackageFiles(dir) }));
    loaded.sort(
      (a, b) =>
        (manifestKind(a.files) === 'base' ? 0 : 1) - (manifestKind(b.files) === 'base' ? 0 : 1)
    );
    return loaded.map(({ dir, files }) => {
      const result = add(files, { source, dir });
      if (!result.ok) throw new PackageContractError(dir, result.errors);
      return result.pkg;
    });
  }

  function get(id, version) {
    if (!version) return latest(id)?.pkg || null;
    return byId.get(id)?.get(version)?.pkg || null;
  }

  function files(id, version) {
    return byId.get(id)?.get(version)?.files || null;
  }

  /** Newest version of the task package answering `modelId`, or null. */
  function byModel(modelId) {
    if (!modelId) return null;
    const id = modelOwner(String(modelId));
    return id ? latest(id).pkg : null;
  }

  function runtime(id) {
    if (!runtimes.has(id)) {
      const pkg = get(id);
      if (!pkg) return null;
      runtimes.set(id, createPackageRuntime(pkg));
    }
    return runtimes.get(id);
  }

  /** One entry per package id (newest version) with the versions known. */
  function list() {
    return [...byId.keys()].sort(byCodePoint).map((id) => {
      const versions = versionsOf(id);
      return { ...summary(versions[0]), versions: versions.map((e) => e.pkg.manifest.version) };
    });
  }

  function entries() {
    return [...byId.values()].flatMap((versions) => [...versions.values()].map(summary));
  }

  return { add, loadDirectory, get, files, byModel, runtime, list, entries, resolveBase };
}

function packageDirs(env = process.env) {
  const extra = String(env.CET_PACKAGES_DIRS || '')
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter(Boolean);
  return [BUILTIN_DIR, ...extra];
}

let builtin = null;
/** Catalog of the built-in (and CET_PACKAGES_DIRS) packages, loaded once per process. */
function builtinCatalog() {
  if (!builtin) {
    const catalog = createPackageCatalog();
    for (const dir of packageDirs())
      catalog.loadDirectory(dir, dir === BUILTIN_DIR ? 'builtin' : 'directory');
    builtin = catalog;
  }
  return builtin;
}

module.exports = {
  BUILTIN_DIR,
  builtinCatalog,
  compareVersions,
  createPackageCatalog,
  packageDirs,
};
