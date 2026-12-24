'use strict';

/**
 * Customer side of the Skill Registry (docs/skills/contract.md section 5, issue #178).
 *
 * Talks to the registry over HTTPS with the licence token and verifies everything it receives:
 * a catalog entry is accepted only when its header hash matches its fields and the Ed25519
 * signature over name, version, header hash and content hash is valid; a body is accepted only
 * when its content hash and parsed header hash match the signed values. Chat content never goes
 * to the registry: the only payloads are the catalog request, the body request (name, version)
 * and the daily activation counts.
 */

const { computeContentHash, computeHeaderHash, parseSkillMarkdown } = require('./skill-format');
const { verify, verifyPackage } = require('./skill-signature');
const { contentHash: packageContentHash } = require('../case-packages/contract');

function registryError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function createRegistryClient({
  url,
  token,
  publicKeys = {},
  timeoutMs = 10000,
  fetchImpl = globalThis.fetch,
}) {
  let base = String(url || '');
  while (base.endsWith('/')) base = base.slice(0, -1);

  async function request(method, path, body) {
    const response = await fetchImpl(`${base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    if (!response.ok)
      throw registryError(`Skill Registry answered HTTP ${response.status}`, response.status);
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      throw registryError('Skill Registry answered with invalid JSON', 502);
    }
  }

  /** Verified catalog: { entries, rejected } — entries carry only checked fields. */
  async function catalog() {
    const data = await request('GET', '/api/registry/catalog');
    const entries = [];
    const rejected = [];
    for (const raw of Array.isArray(data?.skills) ? data.skills : []) {
      const header = {
        name: raw?.name,
        description: raw?.description,
        license: raw?.license,
        compatibility: raw?.compatibility,
        metadata: raw?.metadata,
      };
      const ok =
        typeof raw?.name === 'string' &&
        Number.isInteger(raw?.version) &&
        computeHeaderHash(header) === raw.headerHash &&
        verify(raw, publicKeys);
      if (!ok) {
        rejected.push(String(raw?.name || '?'));
        continue;
      }
      entries.push({
        name: raw.name,
        version: raw.version,
        status: raw.status === 'retired' ? 'retired' : 'active',
        header: Object.fromEntries(Object.entries(header).filter(([, v]) => v !== undefined)),
        headerHash: raw.headerHash,
        contentHash: raw.contentHash,
        keyId: raw.keyId,
        signature: raw.signature,
      });
    }
    return { complete: data?.complete !== false, entries, rejected };
  }

  /** Verified body of one version: { skill, references:[{path,text}] }. */
  async function body(entry) {
    const data = await request(
      'GET',
      `/api/registry/skills/${encodeURIComponent(entry.name)}/${entry.version}`
    );
    const references = Object.entries(data?.references || {}).map(([path, text]) => ({
      path,
      text: String(text),
    }));
    const parsed = parseSkillMarkdown(String(data?.skill || ''), { scope: 'global' });
    const contentHash = computeContentHash(parsed.text, references);
    const headerHash = computeHeaderHash(parsed.header);
    const signed = { ...entry, keyId: data?.keyId, signature: data?.signature };
    if (
      parsed.header.name !== entry.name ||
      parsed.version !== entry.version ||
      contentHash !== entry.contentHash ||
      headerHash !== entry.headerHash ||
      !verify(signed, publicKeys)
    ) {
      throw registryError(`Skill ${entry.name} v${entry.version} failed verification`, 422);
    }
    return { skill: parsed.text, references };
  }

  /** Verified package catalog: { entries, rejected }. */
  async function packages() {
    const data = await request('GET', '/api/registry/packages');
    const entries = [];
    const rejected = [];
    for (const raw of Array.isArray(data?.packages) ? data.packages : []) {
      const ok =
        typeof raw?.id === 'string' &&
        typeof raw?.version === 'string' &&
        typeof raw?.contentHash === 'string' &&
        verifyPackage(raw, publicKeys);
      if (!ok) {
        rejected.push(String(raw?.id || '?'));
        continue;
      }
      entries.push(raw);
    }
    return { entries, rejected };
  }

  /** Verified file map of one package version (content hash and signature checked). */
  async function packageFiles(entry) {
    const data = await request(
      'GET',
      `/api/registry/packages/${encodeURIComponent(entry.id)}/${encodeURIComponent(entry.version)}`
    );
    const files = data?.files && typeof data.files === 'object' ? data.files : null;
    const signed = {
      id: entry.id,
      version: entry.version,
      contentHash: entry.contentHash,
      keyId: data?.keyId,
      signature: data?.signature,
    };
    if (
      !files ||
      data.id !== entry.id ||
      data.version !== entry.version ||
      packageContentHash(files) !== entry.contentHash ||
      !verifyPackage(signed, publicKeys)
    ) {
      throw registryError(`Package ${entry.id} ${entry.version} failed verification`, 422);
    }
    return files;
  }

  async function reportActivations(instanceId, reports) {
    return request('POST', '/api/registry/activations', { instanceId, reports });
  }

  return { catalog, body, packages, packageFiles, reportActivations };
}

module.exports = { createRegistryClient };
