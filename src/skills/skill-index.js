'use strict';

/**
 * Search index for selecting skills (docs/skills/contract.md section 6, issue #175).
 *
 * The skill store is the source of truth; this index only ranks candidates. Three levels, the
 * best available one answers:
 *
 *   qdrant   SKILLS_QDRANT_URL set and reachable: vectors of description and sections
 *   memory   embeddings available: cosine over description vectors in process memory
 *   lexical  no embeddings: BM25 over name and description
 *
 * The in-process levels are always kept, so a Qdrant outage falls back at once. Visibility is
 * applied here and never taken from the caller: a tenant sees global and registry skills and its
 * own tenant's skills.
 */

const crypto = require('node:crypto');

const PUBLIC_SCOPES = new Set(['global', 'registry']);
const SECTION_MAX_CHARS = 2000;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const DOMAIN_BOOST = 0.05;

const keyOf = ({ scope, tenantId, name }) =>
  scope === 'tenant' ? `tenant/${tenantId}/${name}` : `${scope}/${name}`;

const textHash = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

function visibleTo(entry, tenantId) {
  return PUBLIC_SCOPES.has(entry.scope) || (tenantId && entry.tenantId === tenantId);
}

/** Text that represents a skill for selection: its name as words plus its description. */
function skillText(skill) {
  return `${String(skill.name || '').replaceAll('-', ' ')}\n${skill.description || ''}`.trim();
}

// The text of a Markdown heading line of level 1-3, or null.
function headingOf(line) {
  let level = 0;
  while (line[level] === '#') level += 1;
  if (level < 1 || level > 3 || !/\s/.test(line[level] || '')) return null;
  const text = line.slice(level).trim();
  return text || null;
}

/** Splits a SKILL.md body into `## ` sections, each limited for embedding. */
function sectionsOf(skill) {
  const body = String(skill.body || '');
  const parts = [];
  let current = { heading: '', lines: [] };
  for (const line of body.split('\n')) {
    const heading = headingOf(line);
    if (heading) {
      if (current.lines.join('').trim()) parts.push(current);
      current = { heading, lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.join('').trim()) parts.push(current);
  return parts.map((part, index) => ({
    index,
    heading: part.heading,
    text: `${skill.name}: ${part.heading}\n${part.lines.join('\n').trim()}`.slice(
      0,
      SECTION_MAX_CHARS
    ),
  }));
}

function bodyOf(skillMd) {
  const text = String(skillMd || '');
  if (!text.startsWith('---\n')) return text;
  const lines = text.split('\n');
  const close = lines.indexOf('---', 1);
  return close === -1 ? text : lines.slice(close + 1).join('\n');
}

// Function words carry no topic; without removing them BM25 offers a skill for any question
// (#179: "Wie wird das Wetter morgen?" matched on "wie", "wird"). Standard retrieval practice.
const STOP_WORDS = new Set(
  (
    'aber alle als also auch auf aus bei bin bis bitte bzw das dass dem den der des die dies diese ' +
    'dieser doch dort durch ein eine einem einen einer eines etwa für gegen hab habe hat hatte ' +
    'hier ich ihm ihn ihr ihre im ist jetzt kann kein keine man mehr mein mich mir mit muss nach ' +
    'nicht noch nun nur oder ohne schon sehr sein seine sich sie sind soll sollen über um und uns ' +
    'unser unsere vom von vor war was weil welche welcher wenn wer werden wie wieder wir wird wo ' +
    'wurde zum zur zu and are for from how the this that what when which with you your'
  ).split(' ')
);

function tokens(text) {
  return (
    String(text || '')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) || []
  ).filter((token) => token.length > 2 && !STOP_WORDS.has(token));
}

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

/** BM25 over name and description; scores are scaled to 0..1 by the best hit. */
function lexicalScores(entries, query) {
  const queryTokens = [...new Set(tokens(query))];
  if (!queryTokens.length || !entries.length) return new Map();
  const docs = entries.map((entry) => ({ entry, terms: tokens(skillText(entry)) }));
  const avg = docs.reduce((sum, doc) => sum + doc.terms.length, 0) / docs.length || 1;
  const df = new Map();
  for (const doc of docs) {
    for (const term of new Set(doc.terms)) df.set(term, (df.get(term) || 0) + 1);
  }
  const raw = new Map();
  for (const doc of docs) {
    const tf = new Map();
    for (const term of doc.terms) tf.set(term, (tf.get(term) || 0) + 1);
    let score = 0;
    for (const term of queryTokens) {
      const f = tf.get(term) || 0;
      if (!f) continue;
      const n = df.get(term) || 0;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      score +=
        (idf * f * (BM25_K1 + 1)) /
        (f + BM25_K1 * (1 - BM25_B + (BM25_B * doc.terms.length) / avg));
    }
    if (score > 0) raw.set(keyOf(doc.entry), score);
  }
  const best = Math.max(0, ...raw.values());
  return new Map([...raw].map(([key, score]) => [key, best ? score / best : 0]));
}

const usableVector = (value) => (Array.isArray(value) && value.length ? value : null);

function summary(skill, vector) {
  return {
    scope: skill.scope,
    tenantId: skill.tenantId || null,
    name: skill.name,
    version: skill.version,
    description: skill.description,
    domains: skill.domains || [],
    overrides: skill.overrides || null,
    validFrom: skill.validFrom || null,
    origin: skill.origin || 'local',
    vector,
  };
}

/**
 * @param {object} deps
 * @param {(texts: string[]) => Promise<number[][]>} [deps.embed]  embeddings, may throw
 * @param {() => string} [deps.embeddingModel]                    id of the embedding model
 * @param {object} [deps.cache]   { get(key), set(key, vector) } persistent vector cache
 * @param {object} [deps.qdrant]  Qdrant adapter (qdrant-skill-index.js) or null
 * @param {object} [deps.logger]
 */
function createSkillIndex({
  embed = null,
  embeddingModel = () => 'unknown',
  cache = null,
  qdrant = null,
  logger = console,
  retryAfterMs = 60 * 1000,
  now = () => Date.now(),
} = {}) {
  const entries = new Map(); // key → summary + vector (description)
  const state = {
    embeddings: Boolean(embed),
    qdrantDownUntil: 0,
    qdrantNeedsSync: Boolean(qdrant),
    lastError: null,
  };

  function embeddingsFailed(error) {
    state.lastError = `embeddings: ${error.message}`;
    if (error.type === 'LLM_CAPABILITY_MISSING') state.embeddings = false;
    logger.warn?.(`[skill-index] embeddings unavailable: ${error.message}`);
  }

  // Embeds the texts whose vectors are not cached yet; fills `out` in place.
  async function embedMissing(texts, keys, out) {
    const missing = out.map((vector, i) => (vector ? -1 : i)).filter((i) => i >= 0);
    if (!missing.length) return;
    try {
      const fresh = await embed(missing.map((i) => texts[i]));
      const writes = missing.map((i, n) => {
        out[i] = usableVector(fresh?.[n]);
        return out[i] && cache ? cache.set(keys[i], out[i]) : null;
      });
      await Promise.all(writes);
    } catch (error) {
      embeddingsFailed(error);
    }
  }

  async function vectorsFor(texts) {
    if (!state.embeddings || !texts.length) return texts.map(() => null);
    const model = embeddingModel();
    const keys = texts.map((text) => `${model}:${textHash(text)}`);
    const out = cache ? await Promise.all(keys.map((key) => cache.get(key))) : keys.map(() => null);
    await embedMissing(texts, keys, out);
    return out;
  }

  const qdrantUsable = () => Boolean(qdrant) && now() >= state.qdrantDownUntil;

  function qdrantFailed(error) {
    state.qdrantDownUntil = now() + retryAfterMs;
    state.qdrantNeedsSync = true;
    state.lastError = `qdrant: ${error.message}`;
    logger.warn?.(`[skill-index] Qdrant unavailable, using the in-process index: ${error.message}`);
  }

  async function qdrantPoints(skill, descriptionVector) {
    const sections = sectionsOf(skill);
    const sectionVectors = await vectorsFor(sections.map((section) => section.text));
    const base = {
      key: keyOf(skill),
      scope: skill.scope,
      tenantId: skill.tenantId || null,
      name: skill.name,
      version: skill.version,
      embeddingModel: embeddingModel(),
    };
    const points = [];
    if (descriptionVector) points.push({ ...base, kind: 'skill', vector: descriptionVector });
    sections.forEach((section, i) => {
      if (sectionVectors[i]) {
        points.push({
          ...base,
          kind: 'section',
          section: section.index,
          heading: section.heading,
          vector: sectionVectors[i],
        });
      }
    });
    return points;
  }

  async function syncQdrant(skills, vectors) {
    if (!qdrantUsable() || !state.embeddings) return;
    try {
      const size = vectors.find(Boolean)?.length;
      if (!size) return;
      await qdrant.ensureCollection({ size, embeddingModel: embeddingModel() });
      await Promise.all(
        skills.map(async (skill, i) =>
          qdrant.replaceSkill(keyOf(skill), await qdrantPoints(skill, vectors[i]))
        )
      );
      await qdrant.removeOtherSkills(skills.map(keyOf));
      state.qdrantNeedsSync = false;
    } catch (error) {
      qdrantFailed(error);
    }
  }

  /** Replaces the whole index with these skills (full current versions with `skill` text). */
  async function rebuild(skills) {
    const prepared = skills.map((skill) => ({ ...skill, body: skill.body ?? bodyOf(skill.skill) }));
    const vectors = await vectorsFor(prepared.map(skillText));
    entries.clear();
    prepared.forEach((skill, i) => entries.set(keyOf(skill), summary(skill, vectors[i])));
    await syncQdrant(prepared, vectors);
    return entries.size;
  }

  async function upsert(skill) {
    const prepared = { ...skill, body: skill.body ?? bodyOf(skill.skill) };
    const [vector] = await vectorsFor([skillText(prepared)]);
    entries.set(keyOf(prepared), summary(prepared, vector));
    if (qdrantUsable() && state.embeddings && vector && !state.qdrantNeedsSync) {
      try {
        await qdrant.ensureCollection({ size: vector.length, embeddingModel: embeddingModel() });
        await qdrant.replaceSkill(keyOf(prepared), await qdrantPoints(prepared, vector));
      } catch (error) {
        qdrantFailed(error);
      }
    }
  }

  async function remove(ref) {
    entries.delete(keyOf(ref));
    if (qdrantUsable() && !state.qdrantNeedsSync) {
      try {
        await qdrant.replaceSkill(keyOf(ref), []);
      } catch (error) {
        qdrantFailed(error);
      }
    }
  }

  function inProcess(query, tenantId, queryVector) {
    const visible = [...entries.values()].filter((entry) => visibleTo(entry, tenantId));
    if (queryVector) {
      const scored = visible
        .filter((entry) => entry.vector)
        .map((entry) => ({ entry, score: cosine(queryVector, entry.vector) }));
      if (scored.length) return { mode: 'memory', scored };
    }
    const lexical = lexicalScores(visible, query);
    return {
      mode: 'lexical',
      scored: visible
        .map((entry) => ({ entry, score: lexical.get(keyOf(entry)) || 0 }))
        .filter((item) => item.score > 0),
    };
  }

  async function fromQdrant(queryVector, tenantId, limit) {
    const hits = await qdrant.search({ vector: queryVector, tenantId, limit: limit * 4 });
    const best = new Map();
    for (const hit of hits) {
      const entry = entries.get(hit.key);
      if (!entry || !visibleTo(entry, tenantId)) continue; // stale point or foreign tenant
      const previous = best.get(hit.key);
      if (!previous || hit.score > previous.score) {
        best.set(hit.key, {
          entry,
          score: hit.score,
          matchedSection: hit.kind === 'section' ? hit.heading || null : null,
        });
      }
    }
    return [...best.values()];
  }

  /**
   * Ranks visible skills for a query.
   * @returns {Promise<{mode: string, candidates: object[]}>}
   */
  async function search({ text, tenantId = null, domains = [], limit = 5 } = {}) {
    const query = String(text || '').trim();
    if (!query || !entries.size) return { mode: 'none', candidates: [] };
    const [queryVector] = await vectorsFor([query]);
    let mode;
    let scored;
    if (queryVector && qdrantUsable() && !state.qdrantNeedsSync) {
      try {
        scored = await fromQdrant(queryVector, tenantId, limit);
        mode = 'qdrant';
      } catch (error) {
        qdrantFailed(error);
      }
    }
    if (!scored) ({ mode, scored } = inProcess(query, tenantId, queryVector));
    const wanted = new Set(domains || []);
    const candidates = scored
      .map(({ entry, score, matchedSection = null }) => {
        const overlap = entry.domains.filter((domain) => wanted.has(domain)).length;
        return {
          id: keyOf(entry),
          scope: entry.scope,
          tenantId: entry.tenantId,
          name: entry.name,
          version: entry.version,
          description: entry.description,
          domains: entry.domains,
          overrides: entry.overrides,
          validFrom: entry.validFrom,
          origin: entry.origin,
          score: Math.round((score + (overlap ? DOMAIN_BOOST : 0)) * 10000) / 10000,
          matchedSection,
        };
      })
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : Number(a.id > b.id)))
      .slice(0, limit);
    return { mode, candidates };
  }

  function health() {
    let mode = 'lexical';
    if (state.embeddings) mode = 'memory';
    if (qdrant && state.embeddings && qdrantUsable() && !state.qdrantNeedsSync) mode = 'qdrant';
    return {
      mode,
      skills: entries.size,
      embeddings: state.embeddings,
      embeddingModel: state.embeddings ? embeddingModel() : null,
      qdrant: qdrant
        ? {
            configured: true,
            available: qdrantUsable(),
            needsSync: state.qdrantNeedsSync,
            retryAt: state.qdrantDownUntil ? new Date(state.qdrantDownUntil).toISOString() : null,
          }
        : { configured: false },
      lastError: state.lastError,
    };
  }

  return { rebuild, upsert, remove, search, health, needsQdrantSync: () => state.qdrantNeedsSync };
}

module.exports = { createSkillIndex, keyOf, sectionsOf, skillText, lexicalScores, cosine, bodyOf };
