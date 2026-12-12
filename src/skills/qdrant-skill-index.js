'use strict';

/**
 * Qdrant adapter for the skill index (issue #175). Plain REST over fetch, no client library.
 *
 * One collection (default `cet_skills_v1`) holds a point per skill (name + description) and a
 * point per section. Payload: key, scope, tenantId, name, version, kind, section, heading,
 * embeddingModel. The tenant filter is always built here from the caller's tenant; callers
 * cannot pass a filter. A collection with another vector size or embedding model is recreated.
 */

const crypto = require('node:crypto');

const PUBLIC_SCOPES = ['global', 'registry'];

function pointId(point) {
  const hex = crypto
    .createHash('sha256')
    .update(`${point.key}|${point.kind}|${point.section ?? ''}`, 'utf8')
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Visibility filter for a tenant: public scopes, or the tenant's own skills. */
function visibilityFilter(tenantId) {
  const should = [{ key: 'scope', match: { any: PUBLIC_SCOPES } }];
  if (tenantId) should.push({ key: 'tenantId', match: { value: tenantId } });
  return { should };
}

/**
 * @param {object} options
 * @param {string} options.url
 * @param {string} [options.apiKey]
 * @param {string} [options.collection]
 * @param {number} [options.timeoutMs]
 * @param {Function} [options.fetchImpl]
 */
function createQdrantSkillIndex({
  url,
  apiKey = '',
  collection = 'cet_skills_v1',
  timeoutMs = 5000,
  fetchImpl = globalThis.fetch,
} = {}) {
  let base = String(url || '');
  while (base.endsWith('/')) base = base.slice(0, -1);
  const coll = encodeURIComponent(collection);
  let ensured = null; // `${size}:${model}` once the collection matches

  async function request(method, path, body) {
    const response = await fetchImpl(`${base}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { 'api-key': apiKey } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!response.ok) {
      const error = new Error(
        `Qdrant ${method} ${path} failed with HTTP ${response.status}${
          data?.status?.error ? `: ${data.status.error}` : ''
        }`
      );
      error.status = response.status;
      throw error;
    }
    return data?.result;
  }

  async function createCollection(size) {
    await request('PUT', `/collections/${coll}`, { vectors: { size, distance: 'Cosine' } });
    await Promise.all(
      ['key', 'scope', 'tenantId'].map((field) =>
        request('PUT', `/collections/${coll}/index?wait=true`, {
          field_name: field,
          field_schema: 'keyword',
        })
      )
    );
  }

  async function storedModel() {
    const result = await request('POST', `/collections/${coll}/points/scroll`, {
      limit: 1,
      with_payload: ['embeddingModel'],
      with_vector: false,
    });
    return result?.points?.[0]?.payload?.embeddingModel ?? null;
  }

  /** Makes sure the collection exists with this vector size and embedding model. */
  async function ensureCollection({ size, embeddingModel }) {
    const want = `${size}:${embeddingModel}`;
    if (ensured === want) return;
    let info = null;
    try {
      info = await request('GET', `/collections/${coll}`);
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    if (!info) {
      await createCollection(size);
    } else {
      const currentSize = info?.config?.params?.vectors?.size;
      const model = await storedModel();
      if (currentSize !== size || (model && model !== embeddingModel)) {
        await request('DELETE', `/collections/${coll}`);
        await createCollection(size);
      }
    }
    ensured = want;
  }

  /** Replaces all points of one skill; an empty list removes the skill. */
  async function replaceSkill(key, points) {
    await request('POST', `/collections/${coll}/points/delete?wait=true`, {
      filter: { must: [{ key: 'key', match: { value: key } }] },
    });
    if (!points.length) return;
    await request('PUT', `/collections/${coll}/points?wait=true`, {
      points: points.map(({ vector, ...payload }) => ({
        id: pointId(payload),
        vector,
        payload: { ...payload, tenantId: payload.tenantId || null },
      })),
    });
  }

  /** Removes every skill not in `keys` (after a full rebuild). */
  async function removeOtherSkills(keys) {
    await request('POST', `/collections/${coll}/points/delete?wait=true`, {
      filter: {
        must_not: [{ key: 'key', match: { any: keys.length ? keys : ['\u0000none'] } }],
      },
    });
  }

  async function search({ vector, tenantId = null, limit = 20 }) {
    const hits = await request('POST', `/collections/${coll}/points/search`, {
      vector,
      limit,
      with_payload: true,
      filter: visibilityFilter(tenantId),
    });
    return (hits || []).map((hit) => ({
      key: hit.payload?.key,
      score: hit.score,
      kind: hit.payload?.kind,
      heading: hit.payload?.heading || null,
    }));
  }

  return { ensureCollection, replaceSkill, removeOtherSkills, search, collection };
}

/**
 * Connection of the skill index: SKILLS_QDRANT_URL / SKILLS_QDRANT_API_KEY, or the instance's
 * shared Qdrant (QDRANT_HOST as host:port or URL, QDRANT_API_KEY). Empty url = no Qdrant.
 */
function qdrantConnection(env = process.env) {
  const host = String(env.QDRANT_HOST || '').trim();
  let url = String(env.SKILLS_QDRANT_URL || '').trim();
  if (!url && host) url = host.includes('://') ? host : `http://${host}`;
  return {
    url,
    apiKey: String(env.SKILLS_QDRANT_API_KEY || env.QDRANT_API_KEY || '').trim(),
  };
}

module.exports = { createQdrantSkillIndex, pointId, qdrantConnection, visibilityFilter };
