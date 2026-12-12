'use strict';

/**
 * Search index for skills (docs/skills/contract.md section 6, epic #172, issue #175).
 *
 * Follows the skill store (`skills.changed`) and ranks visible skills for a question. Qdrant is
 * optional (`SKILLS_QDRANT_URL`); without it, or while it is down, the index answers from
 * process memory with embeddings, and without embeddings lexically. Embedding vectors are cached
 * per model and text in `SKILLS_INDEX_DB_PATH`, so restarts do not embed again.
 */

const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { principal } = require('../src/domain-router-policy');
const llm = require('../src/llm-client');
const { createSkillIndex } = require('../src/skills/skill-index');
const { createQdrantSkillIndex } = require('../src/skills/qdrant-skill-index');
const { skillError } = require('../src/skills/skill-format');

const TAG = 'Skills';
const SYNC_INTERVAL_MS = 60 * 1000;

function admin(ctx) {
  let p;
  try {
    p = principal(ctx);
  } catch {
    p = null;
  }
  if (!p?.roles.includes('ROLE_ADMIN')) {
    throw skillError('SKILL_FORBIDDEN', 'The skill index requires ROLE_ADMIN.', 403);
  }
  return p;
}

function embeddingModelId() {
  try {
    const { provider, model } = llm.embeddingConfiguration();
    return `${provider}/${model}`;
  } catch {
    return 'unknown';
  }
}

module.exports = {
  name: 'skill-index',
  dependencies: ['skills'],

  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'SKILLS_INDEX_DB_PATH',
      defaultDbPath: './data/skills-index',
    }),
  ],

  settings: {
    qdrantUrl: process.env.SKILLS_QDRANT_URL || '',
    qdrantApiKey: process.env.SKILLS_QDRANT_API_KEY || '',
    qdrantCollection: process.env.SKILLS_QDRANT_COLLECTION || 'cet_skills_v1',
    embeddings: (process.env.SKILLS_INDEX_EMBEDDINGS || 'auto').toLowerCase() !== 'off',
  },

  created() {
    const db = () => this.db;
    this.index = createSkillIndex({
      embed: this.settings.embeddings ? (texts) => llm.embeddings(texts) : null,
      embeddingModel: embeddingModelId,
      cache: {
        async get(key) {
          try {
            return (await db().get(`emb:${key}`)).vector;
          } catch {
            return null;
          }
        },
        async set(key, vector) {
          await db()
            .put({ _id: `emb:${key}`, vector })
            .catch(() => null);
        },
      },
      qdrant: this.settings.qdrantUrl
        ? createQdrantSkillIndex({
            url: this.settings.qdrantUrl,
            apiKey: this.settings.qdrantApiKey,
            collection: this.settings.qdrantCollection,
          })
        : null,
      logger: this.logger,
    });
  },

  async started() {
    this.ready = this.rebuildFromStore().catch((error) =>
      this.logger.warn(`Skill index rebuild failed: ${error.message}`)
    );
    this.syncTimer = setInterval(() => {
      if (!this.index.needsQdrantSync() || this.syncing) return;
      this.rebuildFromStore().catch((error) =>
        this.logger.warn(`Skill index resync failed: ${error.message}`)
      );
    }, SYNC_INTERVAL_MS);
    this.syncTimer.unref?.();
  },

  async stopped() {
    clearInterval(this.syncTimer);
    await this.ready;
  },

  events: {
    async 'skills.changed'(ctx) {
      await this.ready;
      const { scope, tenantId = null, name, status } = ctx.params || {};
      if (!scope || !name) return;
      try {
        if (status === 'active' && scope === 'registry') {
          // Registry bodies are fetched only on activation; the index holds the description.
          const summary = await this.broker.call('skills.summary', { scope, name });
          if (summary) await this.index.upsert(summary);
          else await this.index.remove({ scope, tenantId, name });
        } else if (status === 'active') {
          const skill = await this.broker.call('skills.forUse', {
            scope,
            name,
            ...(tenantId ? { tenantId, forTenantId: tenantId } : {}),
          });
          if (skill) await this.index.upsert(skill);
          else await this.index.remove({ scope, tenantId, name });
        } else {
          await this.index.remove({ scope, tenantId, name });
        }
      } catch (error) {
        this.logger.warn(`Skill index update failed for ${scope}/${name}: ${error.message}`);
      }
    },
  },

  actions: {
    /** Ranks the skills visible to a tenant for a question (internal, used by the chat). */
    search: {
      visibility: 'protected',
      params: {
        text: { type: 'string' },
        tenantId: { type: 'string', optional: true },
        domains: { type: 'array', items: 'string', optional: true },
        limit: { type: 'number', integer: true, min: 1, max: 20, optional: true },
      },
      async handler(ctx) {
        await this.ready;
        const { text, tenantId = null, domains = [], limit = 5 } = ctx.params;
        return this.index.search({ text, tenantId, domains, limit });
      },
    },

    status: {
      rest: 'GET /skills/index/status',
      openapi: {
        summary: 'State of the skill search index (qdrant, memory or lexical)',
        description: 'Requires ROLE_ADMIN.',
        tags: [TAG],
      },
      async handler(ctx) {
        admin(ctx);
        return this.index.health();
      },
    },

    rebuild: {
      rest: 'POST /skills/index/rebuild',
      openapi: {
        summary: 'Rebuild the skill search index from the skill store',
        description: 'Requires ROLE_ADMIN.',
        tags: [TAG],
      },
      async handler(ctx) {
        admin(ctx);
        const skills = await this.rebuildFromStore();
        return { skills, ...this.index.health() };
      },
    },
  },

  methods: {
    async rebuildFromStore() {
      this.syncing = true;
      try {
        const summaries = await this.broker.call('skills.allActive');
        const skills = await Promise.all(
          summaries.map((summary) =>
            // Registry skills: description only, their bodies are fetched on activation.
            summary.scope === 'registry'
              ? summary
              : this.broker.call('skills.forUse', {
                  scope: summary.scope,
                  name: summary.name,
                  ...(summary.tenantId
                    ? { tenantId: summary.tenantId, forTenantId: summary.tenantId }
                    : {}),
                })
          )
        );
        return await this.index.rebuild(skills.filter(Boolean));
      } finally {
        this.syncing = false;
      }
    },
  },
};
