'use strict';

/**
 * Persistence of skills in PouchDB (docs/skills/contract.md section 3).
 *
 * Document layout:
 *   skill:<scopeKey>:<name>                 head: current version, status, summary fields
 *   skillv:<scopeKey>:<name>:<version9>     one stored version (SKILL.md, references, hashes)
 *   skilla:<iso>:<random>                   audit entry per delivery, retirement or purge
 *
 * scopeKey is `global`, `registry` (catalog synchronised from the Skill Registry) or
 * `t.<tenantId>`. The store is the source of truth; search indexes are rebuilt from it.
 */

const crypto = require('node:crypto');
const { skillError } = require('./skill-format');

const STATUS_ACTIVE = 'active';
const STATUS_RETIRED = 'retired';
const SCOPE_KEYS = Object.freeze({ global: 'global', registry: 'registry' });
const HIGH = '￿';

function scopeKey(scope, tenantId) {
  if (scope === 'tenant') {
    if (!tenantId) throw skillError('SKILL_REQUEST_INVALID', 'tenantId is required.', 400);
    return `t.${encodeURIComponent(tenantId)}`;
  }
  if (!SCOPE_KEYS[scope]) throw skillError('SKILL_REQUEST_INVALID', 'Unknown skill scope.', 400);
  return SCOPE_KEYS[scope];
}

const headId = (scope, tenantId, name) => `skill:${scopeKey(scope, tenantId)}:${name}`;
const versionId = (scope, tenantId, name, version) =>
  `skillv:${scopeKey(scope, tenantId)}:${name}:${String(version).padStart(9, '0')}`;
const publicId = (scope, tenantId, name) =>
  scope === 'tenant' ? `tenant/${tenantId}/${name}` : `${scope}/${name}`;

async function getDoc(db, id) {
  try {
    return await db.get(id);
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

async function rangeDocs(db, prefix) {
  const { rows } = await db.allDocs({
    startkey: prefix,
    endkey: `${prefix}${HIGH}`,
    include_docs: true,
  });
  return rows.map((row) => row.doc).filter(Boolean);
}

function summaryOf(head) {
  return {
    id: publicId(head.scope, head.tenantId, head.name),
    scope: head.scope,
    tenantId: head.tenantId || null,
    name: head.name,
    version: head.version,
    status: head.status,
    origin: head.origin || 'local',
    description: head.description,
    domains: head.domains || [],
    validFrom: head.validFrom || null,
    language: head.language || 'de',
    overrides: head.overrides || null,
    contentHash: head.contentHash,
    headerHash: head.headerHash,
    updatedAt: head.updatedAt,
  };
}

function fullOf(head, version) {
  return {
    ...summaryOf(head),
    version: version.version,
    contentHash: version.contentHash,
    headerHash: version.headerHash,
    header: version.header,
    skill: version.skill,
    references: version.references || [],
    deliveredAt: version.deliveredAt,
    versions: (head.versions || []).map((entry) => entry.version),
  };
}

async function audit(db, entry) {
  const at = entry.at || new Date().toISOString();
  await db.put({
    _id: `skilla:${at}:${crypto.randomBytes(4).toString('hex')}`,
    type: 'skill-audit',
    ...entry,
    at,
  });
}

// Serializes writes per skill head inside this process.
const locks = new Map();
async function withLock(key, work) {
  const previous = locks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  locks.set(key, chained);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (locks.get(key) === chained) locks.delete(key);
  }
}

/**
 * Stores one validated delivery (result of parseSkillDelivery) and applies the version rules of
 * contract section 3.3.
 *
 * @returns {Promise<{status: number, result: object, changed: boolean}>}
 */
async function deliverSkill(
  db,
  parsed,
  { tenantId = null, actor = {}, origin = 'local', now = new Date().toISOString() } = {}
) {
  const { scope, name, version } = parsed;
  const tenant = scope === 'tenant' ? tenantId : null;
  const id = headId(scope, tenant, name);
  return withLock(id, async () => {
    const head = await getDoc(db, id);
    const known = head?.versions || [];
    const highest = known.reduce((max, entry) => Math.max(max, entry.version), 0);
    const same = known.find((entry) => entry.version === version);
    const base = {
      id: publicId(scope, tenant, name),
      scope,
      tenantId: tenant,
      name,
      version,
      contentHash: parsed.contentHash,
      warnings: parsed.warnings || [],
    };

    if (same) {
      if (same.contentHash !== parsed.contentHash) {
        throw skillError(
          'SKILL_VERSION_CONFLICT',
          `Version ${version} of "${name}" was already delivered with different content.`,
          409
        );
      }
      return {
        status: 200,
        changed: false,
        result: { ...base, status: head.status, unchanged: true, supersededVersion: null },
      };
    }
    if (version < highest) {
      throw skillError(
        'SKILL_VERSION_OUTDATED',
        `Version ${version} of "${name}" is lower than the stored version ${highest}.`,
        409
      );
    }

    await db.put({
      _id: versionId(scope, tenant, name, version),
      type: 'skill-version',
      scope,
      tenantId: tenant,
      name,
      version,
      header: parsed.header,
      skill: parsed.skill,
      references: parsed.references,
      contentHash: parsed.contentHash,
      headerHash: parsed.headerHash,
      deliveredAt: now,
      deliveredBy: actor.actorId || null,
      builder: parsed.builder || null,
      signature: parsed.signature || null,
      keyId: parsed.keyId || null,
    });
    const superseded = head?.status === STATUS_ACTIVE ? head.version : null;
    const next = {
      ...(head || { _id: id, type: 'skill', createdAt: now }),
      scope,
      tenantId: tenant,
      name,
      status: STATUS_ACTIVE,
      origin,
      version,
      contentHash: parsed.contentHash,
      headerHash: parsed.headerHash,
      header: parsed.header,
      description: parsed.description,
      domains: parsed.domains || [],
      validFrom: parsed.validFrom || null,
      language: parsed.language || 'de',
      overrides: parsed.overrides || null,
      versions: [...known, { version, contentHash: parsed.contentHash, deliveredAt: now }],
      updatedAt: now,
      retiredAt: null,
    };
    await db.put(next);
    await audit(db, {
      action: 'deliver',
      scope,
      tenantId: tenant,
      name,
      version,
      contentHash: parsed.contentHash,
      supersededVersion: superseded,
      actorId: actor.actorId || null,
      actorTenantId: actor.tenantId || null,
      builder: parsed.builder || null,
      origin,
      at: now,
    });
    return {
      status: 201,
      changed: true,
      result: { ...base, status: STATUS_ACTIVE, unchanged: false, supersededVersion: superseded },
    };
  });
}

async function retireSkill(
  db,
  { scope, tenantId = null, name },
  { actor = {}, now = new Date().toISOString() } = {}
) {
  const id = headId(scope, tenantId, name);
  return withLock(id, async () => {
    const head = await getDoc(db, id);
    if (!head) throw skillError('SKILL_NOT_FOUND', 'Skill not found.', 404);
    if (head.status === STATUS_RETIRED) {
      return { changed: false, result: { ...summaryOf(head), unchanged: true } };
    }
    const next = { ...head, status: STATUS_RETIRED, retiredAt: now, updatedAt: now };
    await db.put(next);
    await audit(db, {
      action: 'retire',
      scope,
      tenantId: head.tenantId || null,
      name,
      version: head.version,
      contentHash: head.contentHash,
      actorId: actor.actorId || null,
      actorTenantId: actor.tenantId || null,
      at: now,
    });
    return { changed: true, result: { ...summaryOf(next), unchanged: false } };
  });
}

async function getSkill(db, { scope, tenantId = null, name, version } = {}) {
  const head = await getDoc(db, headId(scope, tenantId, name));
  if (!head) return null;
  const wanted = version ?? head.version;
  const stored = await getDoc(db, versionId(scope, tenantId, name, wanted));
  return stored ? fullOf(head, stored) : null;
}

/** Head documents (summaries) of one scope. */
async function listScope(db, scope, tenantId = null) {
  const docs = await rangeDocs(db, `skill:${scopeKey(scope, tenantId)}:`);
  return docs.filter((doc) => doc.type === 'skill');
}

/**
 * Skills visible to a tenant: instance-global, registry and the tenant's own.
 * With `allTenants`, every tenant's skills are included (platform administration).
 */
async function listVisible(db, { tenantId, allTenants = false, includeRetired = false } = {}) {
  const heads = allTenants
    ? (await rangeDocs(db, 'skill:')).filter((doc) => doc.type === 'skill')
    : [
        ...(await listScope(db, 'global')),
        ...(await listScope(db, 'registry')),
        ...(tenantId ? await listScope(db, 'tenant', tenantId) : []),
      ];
  return heads
    .filter((head) => includeRetired || head.status === STATUS_ACTIVE)
    .map(summaryOf)
    .sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id)));
}

async function removeSkillDocs(db, head) {
  const prefix = `skillv:${scopeKey(head.scope, head.tenantId)}:${head.name}:`;
  const versions = await rangeDocs(db, prefix);
  await Promise.all([...versions, head].map((doc) => db.remove(doc)));
  return versions.length;
}

/** Removes every skill of a tenant at once (offboarding). */
async function purgeTenant(db, tenantId, { actor = {}, now = new Date().toISOString() } = {}) {
  const heads = await listScope(db, 'tenant', tenantId);
  await Promise.all(heads.map((head) => withLock(head._id, () => removeSkillDocs(db, head))));
  await audit(db, {
    action: 'purge-tenant',
    scope: 'tenant',
    tenantId,
    names: heads.map((head) => head.name),
    actorId: actor.actorId || null,
    actorTenantId: actor.tenantId || null,
    at: now,
  });
  return heads.map((head) => ({ scope: 'tenant', tenantId, name: head.name }));
}

/** Physically removes skills retired before `cutoffIso`. */
async function purgeRetired(db, cutoffIso, { now = new Date().toISOString() } = {}) {
  const heads = (await rangeDocs(db, 'skill:')).filter(
    (doc) => doc.type === 'skill' && doc.status === STATUS_RETIRED && doc.retiredAt < cutoffIso
  );
  await Promise.all(
    heads.map(async (head) => {
      await withLock(head._id, () => removeSkillDocs(db, head));
      await audit(db, {
        action: 'purge',
        scope: head.scope,
        tenantId: head.tenantId || null,
        name: head.name,
        version: head.version,
        at: now,
      });
    })
  );
  return heads.map((head) => ({ scope: head.scope, tenantId: head.tenantId, name: head.name }));
}

/**
 * Applies a verified registry catalog (customer role, issue #178): registry heads hold name,
 * description, metadata and hashes only; bodies are fetched on activation. A complete catalog
 * removes every registry skill it does not list; a retired entry is removed at once.
 *
 * @returns {Promise<{scope: string, tenantId: null, name: string, version?: number, status: string}[]>}
 */
async function syncRegistryCatalog(
  db,
  entries,
  { complete = true, now = new Date().toISOString() } = {}
) {
  const current = new Map((await listScope(db, 'registry')).map((head) => [head.name, head]));
  const listed = new Set(entries.map((entry) => entry.name));
  const removed = (name) => ({ scope: 'registry', tenantId: null, name, status: 'removed' });
  const writes = entries.map((entry) =>
    applyRegistryEntry(db, entry, current.get(entry.name), now)
  );
  const drops = complete
    ? [...current]
        .filter(([name]) => !listed.has(name))
        .map(async ([name, head]) => {
          await db.remove(head);
          return removed(name);
        })
    : [];
  return (await Promise.all([...writes, ...drops])).filter(Boolean);
}

// One catalog entry against the stored head: removed, unchanged (null), or stored.
async function applyRegistryEntry(db, entry, head, now) {
  if (entry.status === STATUS_RETIRED) {
    if (!head) return null;
    await db.remove(head);
    return { scope: 'registry', tenantId: null, name: entry.name, status: 'removed' };
  }
  if (head?.contentHash === entry.contentHash && head?.headerHash === entry.headerHash) return null;
  const { cetMetadata } = require('./skill-format');
  let cet;
  try {
    cet = cetMetadata(entry.header?.metadata);
  } catch {
    return null;
  }
  await db.put({
    ...(head || { _id: headId('registry', null, entry.name), type: 'skill', createdAt: now }),
    scope: 'registry',
    tenantId: null,
    name: entry.name,
    status: STATUS_ACTIVE,
    origin: 'registry',
    version: entry.version,
    contentHash: entry.contentHash,
    headerHash: entry.headerHash,
    header: entry.header,
    description: entry.header?.description,
    domains: cet.domains,
    validFrom: cet.validFrom,
    language: cet.language,
    overrides: null,
    signature: entry.signature,
    keyId: entry.keyId,
    versions: [{ version: entry.version, contentHash: entry.contentHash, deliveredAt: now }],
    updatedAt: now,
    retiredAt: null,
  });
  return {
    scope: 'registry',
    tenantId: null,
    name: entry.name,
    version: entry.version,
    status: STATUS_ACTIVE,
  };
}

/** Head of one skill (any scope), or null. */
async function getHead(db, { scope, tenantId = null, name }) {
  return getDoc(db, headId(scope, tenantId, name));
}

async function auditEntries(db, { limit = 100 } = {}) {
  const { rows } = await db.allDocs({
    startkey: `skilla:${HIGH}`,
    endkey: 'skilla:',
    descending: true,
    include_docs: true,
    limit,
  });
  return rows.map((row) => {
    const { _id, _rev, ...entry } = row.doc;
    return entry;
  });
}

module.exports = {
  STATUS_ACTIVE,
  STATUS_RETIRED,
  auditEntries,
  fullOf,
  getHead,
  syncRegistryCatalog,
  deliverSkill,
  getSkill,
  listScope,
  listVisible,
  publicId,
  purgeRetired,
  purgeTenant,
  retireSkill,
  summaryOf,
};
