'use strict';

const {
  createSkillIndex,
  sectionsOf,
  lexicalScores,
  bodyOf,
} = require('../src/skills/skill-index');
const {
  createQdrantSkillIndex,
  pointId,
  visibilityFilter,
} = require('../src/skills/qdrant-skill-index');

// Synthetic skills only. A deterministic bag-of-words embedding stands in for the provider.
const DIM = 64;
function fakeVector(text) {
  const vector = new Array(DIM).fill(0);
  for (const token of String(text)
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) || []) {
    if (token.length < 3) continue;
    let h = 0;
    for (const ch of token) h = (h * 31 + ch.codePointAt(0)) % DIM;
    vector[h] += 1;
  }
  return vector;
}
function fakeEmbed() {
  const calls = [];
  const embed = async (texts) => {
    calls.push(texts);
    return texts.map(fakeVector);
  };
  return { embed, calls };
}

const skill = (scope, name, description, extra = {}) => ({
  scope,
  tenantId: scope === 'tenant' ? extra.tenantId || 'tenant-a' : null,
  name,
  version: 1,
  description,
  domains: extra.domains || [],
  overrides: extra.overrides || null,
  skill: `---\nname: ${name}\n---\n\n## Procedure\n\n${extra.body || 'Synthetic step.'}\n\n## Escalation\n\nAsk the team lead.\n`,
});

const SKILLS = [
  skill(
    'global',
    'missing-meter-reading',
    'Clarify a missing meter reading for a billing period.',
    {
      domains: ['abrechnung'],
    }
  ),
  skill('global', 'grid-connection-request', 'Handle a grid connection request for a new plant.', {
    domains: ['netzplanung'],
  }),
  skill('tenant', 'tenant-a-meter-photo', 'Ask for a meter photo before estimating a reading.', {
    tenantId: 'tenant-a',
    overrides: 'missing-meter-reading',
  }),
  skill('tenant', 'tenant-b-secret-process', 'Synthetic meter reading process of tenant b.', {
    tenantId: 'tenant-b',
  }),
];

const memoryCache = () => {
  const map = new Map();
  return {
    get: async (key) => map.get(key) || null,
    set: async (key, value) => map.set(key, value),
    size: () => map.size,
  };
};

describe('skill index — helpers', () => {
  test('sections follow headings and carry the skill name', () => {
    const sections = sectionsOf({ name: 'demo', body: bodyOf(SKILLS[0].skill) });
    expect(sections.map((section) => section.heading)).toEqual(['Procedure', 'Escalation']);
    expect(sections[0].text).toMatch(/^demo: Procedure\nSynthetic step\./);
  });

  test('lexical scores are scaled to the best hit', () => {
    const scores = lexicalScores(SKILLS.slice(0, 2), 'missing meter reading');
    expect(scores.get('global/missing-meter-reading')).toBe(1);
    expect(scores.has('global/grid-connection-request')).toBe(false);
  });
});

describe('skill index — in process', () => {
  test('without embeddings it ranks lexically and respects tenant visibility', async () => {
    const index = createSkillIndex({ logger: {} });
    await index.rebuild(SKILLS);
    expect(index.health()).toMatchObject({ mode: 'lexical', skills: 4, embeddings: false });
    const result = await index.search({ text: 'meter reading missing', tenantId: 'tenant-a' });
    expect(result.mode).toBe('lexical');
    const ids = result.candidates.map((c) => c.id);
    expect(ids[0]).toBe('global/missing-meter-reading');
    expect(ids).toContain('tenant/tenant-a/tenant-a-meter-photo');
    expect(ids).not.toContain('tenant/tenant-b/tenant-b-secret-process');
    expect(result.candidates.find((c) => c.name === 'tenant-a-meter-photo').overrides).toBe(
      'missing-meter-reading'
    );
    const anonymous = await index.search({ text: 'meter reading' });
    expect(anonymous.candidates.every((c) => c.scope !== 'tenant')).toBe(true);
  });

  test('with embeddings it ranks by cosine and caches vectors per model and text', async () => {
    const { embed, calls } = fakeEmbed();
    const cache = memoryCache();
    const index = createSkillIndex({ embed, embeddingModel: () => 'fake/v1', cache, logger: {} });
    await index.rebuild(SKILLS);
    expect(index.health()).toMatchObject({ mode: 'memory', embeddingModel: 'fake/v1' });
    const result = await index.search({
      text: 'grid connection for a new plant',
      tenantId: 'tenant-b',
      limit: 2,
    });
    expect(result.mode).toBe('memory');
    expect(result.candidates[0].id).toBe('global/grid-connection-request');
    expect(result.candidates.map((c) => c.id)).not.toContain(
      'tenant/tenant-a/tenant-a-meter-photo'
    );

    const embeddedBefore = calls.flat().length;
    await index.rebuild(SKILLS);
    // Only nothing new: descriptions come from the cache; queries are not part of rebuild.
    expect(calls.flat().length).toBe(embeddedBefore);
    expect(cache.size()).toBeGreaterThanOrEqual(4);
  });

  test('a matching Domain Pack adds a small boost, never a gate', async () => {
    const index = createSkillIndex({ logger: {} });
    await index.rebuild(SKILLS.slice(0, 2));
    const plain = await index.search({ text: 'request reading' });
    const boosted = await index.search({ text: 'request reading', domains: ['netzplanung'] });
    const score = (result, name) => result.candidates.find((c) => c.name === name)?.score;
    expect(score(boosted, 'grid-connection-request')).toBeCloseTo(
      score(plain, 'grid-connection-request') + 0.05,
      4
    );
    expect(score(boosted, 'missing-meter-reading')).toBe(score(plain, 'missing-meter-reading'));
  });

  test('a provider without embeddings switches to lexical for good', async () => {
    const error = Object.assign(new Error('no embeddings'), { type: 'LLM_CAPABILITY_MISSING' });
    const index = createSkillIndex({
      embed: async () => {
        throw error;
      },
      logger: {},
    });
    await index.rebuild(SKILLS);
    const result = await index.search({ text: 'meter reading', tenantId: 'tenant-a' });
    expect(result.mode).toBe('lexical');
    expect(index.health()).toMatchObject({ mode: 'lexical', embeddings: false });
  });

  test('upsert and remove keep the index current', async () => {
    const index = createSkillIndex({ logger: {} });
    await index.rebuild([]);
    expect((await index.search({ text: 'meter' })).candidates).toEqual([]);
    await index.upsert(SKILLS[0]);
    expect((await index.search({ text: 'meter' })).candidates).toHaveLength(1);
    await index.remove({ scope: 'global', name: 'missing-meter-reading' });
    expect((await index.search({ text: 'meter' })).candidates).toHaveLength(0);
  });
});

describe('skill index — Qdrant level', () => {
  function fakeQdrant() {
    const points = new Map();
    let down = false;
    return {
      setDown(value) {
        down = value;
      },
      points,
      ensureCollection: jest.fn(async () => {
        if (down) throw new Error('connection refused');
      }),
      replaceSkill: jest.fn(async (key, list) => {
        if (down) throw new Error('connection refused');
        points.set(key, list);
      }),
      removeOtherSkills: jest.fn(async (keys) => {
        if (down) throw new Error('connection refused');
        for (const key of [...points.keys()]) if (!keys.includes(key)) points.delete(key);
      }),
      search: jest.fn(async ({ vector, tenantId }) => {
        if (down) throw new Error('connection refused');
        const out = [];
        for (const list of points.values()) {
          for (const point of list) {
            // Deliberately unfiltered: the index must drop foreign hits itself.
            const dot = point.vector.reduce((sum, v, i) => sum + v * (vector[i] || 0), 0);
            out.push({
              key: point.key,
              score: dot ? 0.9 : 0.1,
              kind: point.kind,
              heading: point.heading,
              tenantId,
            });
          }
        }
        return out;
      }),
    };
  }

  test('searches Qdrant, reports the matched section, and drops foreign hits', async () => {
    const qdrant = fakeQdrant();
    const { embed } = fakeEmbed();
    const index = createSkillIndex({ embed, qdrant, logger: {} });
    await index.rebuild(SKILLS);
    expect(index.health().mode).toBe('qdrant');
    expect(qdrant.points.get('global/missing-meter-reading').map((p) => p.kind)).toEqual([
      'skill',
      'section',
      'section',
    ]);
    const result = await index.search({ text: 'escalation team lead', tenantId: 'tenant-a' });
    expect(result.mode).toBe('qdrant');
    expect(result.candidates.map((c) => c.id)).not.toContain(
      'tenant/tenant-b/tenant-b-secret-process'
    );
    expect(result.candidates.some((c) => c.matchedSection === 'Escalation')).toBe(true);
  });

  test('a Qdrant outage falls back at once and resyncs later', async () => {
    const qdrant = fakeQdrant();
    const { embed } = fakeEmbed();
    let clock = 1000;
    const index = createSkillIndex({
      embed,
      qdrant,
      logger: {},
      retryAfterMs: 500,
      now: () => clock,
    });
    await index.rebuild(SKILLS);
    qdrant.setDown(true);
    const during = await index.search({ text: 'grid connection', tenantId: 'tenant-a' });
    expect(during.mode).toBe('memory');
    expect(during.candidates[0].name).toBe('grid-connection-request');
    expect(index.needsQdrantSync()).toBe(true);
    expect(index.health()).toMatchObject({ mode: 'memory', qdrant: { needsSync: true } });

    qdrant.setDown(false);
    clock += 1000;
    await index.rebuild(SKILLS);
    expect(index.needsQdrantSync()).toBe(false);
    expect((await index.search({ text: 'grid connection' })).mode).toBe('qdrant');
  });
});

describe('Qdrant adapter', () => {
  test('the connection falls back to the instance Qdrant (QDRANT_HOST, QDRANT_API_KEY)', () => {
    const { qdrantConnection } = require('../src/skills/qdrant-skill-index');
    expect(qdrantConnection({})).toEqual({ url: '', apiKey: '' });
    expect(qdrantConnection({ QDRANT_HOST: 'qdrant.local:6333', QDRANT_API_KEY: 'k' })).toEqual({
      url: 'http://qdrant.local:6333',
      apiKey: 'k',
    });
    expect(
      qdrantConnection({
        QDRANT_HOST: 'https://shared:6333',
        SKILLS_QDRANT_URL: 'http://own:6333',
        SKILLS_QDRANT_API_KEY: 'own',
        QDRANT_API_KEY: 'shared',
      })
    ).toEqual({ url: 'http://own:6333', apiKey: 'own' });
    expect(qdrantConnection({ QDRANT_HOST: 'https://shared:6333' }).url).toBe(
      'https://shared:6333'
    );
  });

  function recordingFetch(responses = {}) {
    const calls = [];
    const fetchImpl = async (url, init) => {
      const path = url.replace('http://qdrant.test', '');
      calls.push({
        method: init.method,
        path,
        body: init.body ? JSON.parse(init.body) : null,
        headers: init.headers,
      });
      const key = `${init.method} ${path.split('?')[0]}`;
      const reply = responses[key] ?? { status: 200, body: { result: [] } };
      return {
        ok: reply.status < 400,
        status: reply.status,
        text: async () => JSON.stringify(reply.body ?? {}),
      };
    };
    return { calls, fetchImpl };
  }

  test('the tenant filter is always built from the tenant', async () => {
    expect(visibilityFilter('tenant-a')).toEqual({
      should: [
        { key: 'scope', match: { any: ['global', 'registry'] } },
        { key: 'tenantId', match: { value: 'tenant-a' } },
      ],
    });
    expect(visibilityFilter(null)).toEqual({
      should: [{ key: 'scope', match: { any: ['global', 'registry'] } }],
    });
    const { calls, fetchImpl } = recordingFetch({
      'POST /collections/cet_skills_v1/points/search': {
        status: 200,
        body: { result: [{ score: 0.8, payload: { key: 'global/x', kind: 'skill' } }] },
      },
    });
    const adapter = createQdrantSkillIndex({ url: 'http://qdrant.test/', apiKey: 'k', fetchImpl });
    const hits = await adapter.search({ vector: [1, 0], tenantId: 'tenant-a', limit: 3 });
    expect(hits).toEqual([{ key: 'global/x', score: 0.8, kind: 'skill', heading: null }]);
    expect(calls[0].body.filter).toEqual(visibilityFilter('tenant-a'));
    expect(calls[0].headers['api-key']).toBe('k');
  });

  test('a collection with another vector size is recreated', async () => {
    const { calls, fetchImpl } = recordingFetch({
      'GET /collections/cet_skills_v1': {
        status: 200,
        body: { result: { config: { params: { vectors: { size: 8 } } } } },
      },
      'POST /collections/cet_skills_v1/points/scroll': {
        status: 200,
        body: { result: { points: [] } },
      },
    });
    const adapter = createQdrantSkillIndex({ url: 'http://qdrant.test', fetchImpl });
    await adapter.ensureCollection({ size: 16, embeddingModel: 'fake/v1' });
    expect(calls.map((c) => `${c.method} ${c.path.split('?')[0]}`)).toEqual([
      'GET /collections/cet_skills_v1',
      'POST /collections/cet_skills_v1/points/scroll',
      'DELETE /collections/cet_skills_v1',
      'PUT /collections/cet_skills_v1',
      'PUT /collections/cet_skills_v1/index',
      'PUT /collections/cet_skills_v1/index',
      'PUT /collections/cet_skills_v1/index',
    ]);
    calls.length = 0;
    await adapter.ensureCollection({ size: 16, embeddingModel: 'fake/v1' });
    expect(calls).toEqual([]);
  });

  test('errors carry the HTTP status; point ids are stable UUIDs', async () => {
    const { fetchImpl } = recordingFetch({
      'POST /collections/cet_skills_v1/points/search': {
        status: 500,
        body: { status: { error: 'boom' } },
      },
    });
    const adapter = createQdrantSkillIndex({ url: 'http://qdrant.test', fetchImpl });
    await expect(adapter.search({ vector: [1] })).rejects.toMatchObject({ status: 500 });
    const id = pointId({ key: 'global/x', kind: 'section', section: 1 });
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(pointId({ key: 'global/x', kind: 'section', section: 1 })).toBe(id);
  });
});

// Runs only against a real Qdrant: SKILLS_QDRANT_TEST_URL=http://127.0.0.1:6333
const qdrantUrl = process.env.SKILLS_QDRANT_TEST_URL;
(qdrantUrl ? describe : describe.skip)('skill index — real Qdrant', () => {
  const collection = `cet_skills_test_${Date.now()}`;
  const adapter = qdrantUrl ? createQdrantSkillIndex({ url: qdrantUrl, collection }) : null;

  afterAll(async () => {
    if (qdrantUrl) await fetch(`${qdrantUrl}/collections/${collection}`, { method: 'DELETE' });
  });

  test('indexes, filters by tenant, replaces and removes', async () => {
    const { embed } = fakeEmbed();
    const index = createSkillIndex({
      embed,
      embeddingModel: () => 'fake/v1',
      qdrant: adapter,
      logger: {},
    });
    await index.rebuild(SKILLS);
    expect(index.health().mode).toBe('qdrant');
    const forA = await index.search({
      text: 'meter reading photo',
      tenantId: 'tenant-a',
      limit: 10,
    });
    expect(forA.mode).toBe('qdrant');
    const ids = forA.candidates.map((c) => c.id);
    expect(ids).toContain('tenant/tenant-a/tenant-a-meter-photo');
    expect(ids).not.toContain('tenant/tenant-b/tenant-b-secret-process');
    const raw = await adapter.search({
      vector: fakeVector('meter reading'),
      tenantId: 'tenant-a',
      limit: 50,
    });
    expect(raw.every((hit) => !hit.key.startsWith('tenant/tenant-b/'))).toBe(true);

    await index.remove({ scope: 'tenant', tenantId: 'tenant-a', name: 'tenant-a-meter-photo' });
    const after = await adapter.search({
      vector: fakeVector('meter photo'),
      tenantId: 'tenant-a',
      limit: 50,
    });
    expect(after.some((hit) => hit.key === 'tenant/tenant-a/tenant-a-meter-photo')).toBe(false);

    await index.rebuild(SKILLS.slice(0, 1));
    const remaining = await adapter.search({
      vector: fakeVector('grid connection'),
      tenantId: 'tenant-b',
      limit: 50,
    });
    expect(new Set(remaining.map((hit) => hit.key))).toEqual(
      new Set(['global/missing-meter-reading'])
    );
  });
});
