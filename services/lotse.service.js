'use strict';

/**
 * Netzanschluss-Lotse Service (Cernion-Chat product)
 *
 * A coaching chat for customer-service clerks of a Stadtwerk who handle grid connection requests.
 * It is reached in the Cernion-Chat as its own model (`cernion-netzanschluss-lotse`, see
 * src/openai-models.js) and is off for a tenant until the tenant's profile enables it. The general
 * assistant (`cernion-governance-assistant`) is not changed by this service.
 *
 * Isolation: a case belongs to one tenant, one employee and one conversation; the expertise level
 * belongs to one tenant and one employee. There is no action that lists cases or levels of other
 * employees – the tenant administrator configures the profile and sees no conversation content.
 *
 * Persistence: PouchDB at data/lotse/ (doc ids lotse:profile:…, lotse:case:…, lotse:expertise:…).
 *
 * Actions:
 *   profileGet     GET    /api/lotse/profile          (tenant admin) the Stadtwerk profile
 *   profilePut     PUT    /api/lotse/profile          (tenant admin) set the Stadtwerk profile
 *   meGet          GET    /api/lotse/me               the caller's own expertise level
 *   meReset        DELETE /api/lotse/me/expertise     reset the caller's own level to junior
 *   enabled        (internal) whether the Lotse is on for a tenant
 *   chat           (internal) one conversation turn, called by openai-compatible
 */

const { Errors } = require('moleculer');
const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { principal } = require('../src/domain-router-policy');
const { sanitizeProfile } = require('../src/lotse/profile');
const { runLotseTurn } = require('../src/lotse/turn');
const { initialExpertise } = require('../src/lotse/expertise');

const OPENAPI_TAG = 'Netzanschluss-Lotse';
const ADMIN_ROLES = ['ROLE_TENANT_ADMIN', 'ROLE_ADMIN'];

// Key segment for an identifier: an encoding that cannot collide and keeps ':' out of the key.
// No hash: the actor id is no secret, and isolation comes from the key holding tenant and actor.
const part = (value) => Buffer.from(String(value), 'utf8').toString('base64url');

const key = {
  profile: (tenantId) => `lotse:profile:${tenantId}`,
  case: (tenantId, actorId, conversationId) =>
    `lotse:case:${tenantId}:${part(actorId)}:${part(conversationId || 'default')}`,
  expertise: (tenantId, actorId) => `lotse:expertise:${tenantId}:${part(actorId)}`,
};

function forbidden(message = 'Netzanschluss-Lotse: Zugriff nicht erlaubt.') {
  throw new Errors.MoleculerClientError(message, 403, 'LOTSE_FORBIDDEN');
}

function requireAdmin(p) {
  if (!p.roles.some((role) => ADMIN_ROLES.includes(role)))
    forbidden('Das Profil des Netzanschluss-Lotsen pflegt nur die Mandanten-Administration.');
}

function profileView(doc) {
  if (!doc) return { enabled: false, configured: false };
  const { _id, _rev, type: _type, tenantId: _tenantId, ...profile } = doc;
  return { ...profile, configured: true };
}

function responses(ok) {
  return {
    200: { description: ok },
    403: { description: 'Not allowed for the caller.' },
  };
}

module.exports = {
  name: 'lotse',

  // REST paths below are complete (/lotse/...); without this the gateway prefixes the service name.
  settings: { rest: '/' },

  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'LOTSE_DB_PATH',
      defaultDbPath: './data/lotse',
      indexes: [['type']],
    }),
  ],

  actions: {
    profileGet: {
      rest: 'GET /lotse/profile',
      openapi: {
        tags: [OPENAPI_TAG],
        summary: 'Read the Netzanschluss-Lotse profile of the caller’s Stadtwerk',
        description:
          'Tenant administration only. The profile switches the Lotse on and holds the Stadtwerk’s dated rules, extra checklist items, handover departments and knowledge bases. It contains no conversation content.',
        responses: responses('The profile (enabled=false when not configured).'),
      },
      async handler(ctx) {
        const p = principal(ctx);
        requireAdmin(p);
        return profileView(await this.getDoc(key.profile(p.tenantId)));
      },
    },

    profilePut: {
      rest: 'PUT /lotse/profile',
      openapi: {
        tags: [OPENAPI_TAG],
        summary: 'Set the Netzanschluss-Lotse profile of the caller’s Stadtwerk',
        description:
          'Tenant administration only. Replaces the profile: enabled, stadtwerkName, knowledgeBaseIds, rules (id, title, text, validFrom, validUntil, appliesTo, source, review), extraChecklist (id, label, explain, ask, appliesTo, mandatory, source) and handover (thresholdKw, departments).',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { type: 'object' },
              example: {
                enabled: true,
                stadtwerkName: 'Stadtwerk Musterstadt',
                knowledgeBaseIds: ['kb_example'],
                rules: [
                  {
                    id: 'tab-beiblatt-2027',
                    title: 'TAB-Beiblatt ab 01.01.2027',
                    text: 'Zählerplätze mit BKE-Befestigung, wenn das Stadtwerk Messstellenbetreiber ist.',
                    validFrom: '2027-01-01',
                    appliesTo: ['pv', 'wallbox', 'waermepumpe'],
                    source: 'TAB-Beiblatt des Stadtwerks',
                  },
                ],
                handover: { thresholdKw: 30 },
              },
            },
          },
        },
        responses: {
          ...responses('The stored profile.'),
          422: { description: 'Invalid profile.' },
        },
      },
      async handler(ctx) {
        const p = principal(ctx);
        requireAdmin(p);
        const { tenantId: _ignored, ...input } = ctx.params || {};
        const profile = sanitizeProfile(input);
        const id = key.profile(p.tenantId);
        const existing = await this.getDoc(id);
        const doc = {
          _id: id,
          ...(existing ? { _rev: existing._rev } : {}),
          type: 'lotse_profile',
          tenantId: p.tenantId,
          ...profile,
          updatedAt: new Date().toISOString(),
        };
        await this.db.put(doc);
        return profileView(doc);
      },
    },

    meGet: {
      rest: 'GET /lotse/me',
      openapi: {
        tags: [OPENAPI_TAG],
        summary: 'The caller’s own expertise level in the Netzanschluss-Lotse',
        description:
          'Returns only the caller’s own level (junior, fortgeschritten, experte) and answer preference. Nobody else can read it.',
        responses: responses('Own level.'),
      },
      async handler(ctx) {
        const p = principal(ctx);
        const doc = await this.getDoc(key.expertise(p.tenantId, p.actorId));
        const { level, preference, turns, updatedAt } = { ...initialExpertise(), ...(doc || {}) };
        return { level, preference, turns, updatedAt };
      },
    },

    meReset: {
      rest: 'DELETE /lotse/me/expertise',
      openapi: {
        tags: [OPENAPI_TAG],
        summary: 'Reset the caller’s own expertise level to junior',
        responses: responses('Level reset.'),
      },
      async handler(ctx) {
        const p = principal(ctx);
        const id = key.expertise(p.tenantId, p.actorId);
        const doc = await this.getDoc(id);
        if (doc) await this.db.remove(doc);
        return { level: 'junior', reset: true };
      },
    },

    enabled: {
      visibility: 'public',
      params: { tenantId: { type: 'string', min: 1 } },
      async handler(ctx) {
        const doc = await this.getDoc(key.profile(ctx.params.tenantId));
        return { enabled: doc?.enabled === true };
      },
    },

    chat: {
      visibility: 'public',
      params: {
        message: { type: 'string', min: 1 },
        recentMessages: { type: 'array', optional: true },
        conversationId: { type: 'string', optional: true },
        openWebuiUserId: { type: 'string', optional: true },
        openWebuiUserEmail: { type: 'string', optional: true },
        openWebuiOrgId: { type: 'string', optional: true },
        client: { type: 'string', optional: true },
      },
      async handler(ctx) {
        const p = await this.turnPrincipal(ctx);
        const profileDoc = await this.getDoc(key.profile(p.tenantId));
        if (profileDoc?.enabled !== true)
          forbidden('Der Netzanschluss-Lotse ist für dieses Stadtwerk nicht freigeschaltet.');
        const profile = profileView(profileDoc);
        const caseId = key.case(p.tenantId, p.actorId, ctx.params.conversationId);
        const expertiseId = key.expertise(p.tenantId, p.actorId);
        const result = await runLotseTurn(
          { message: ctx.params.message, recentMessages: ctx.params.recentMessages },
          {
            llm: require('../src/llm-client'),
            llmOptions: { tenantId: p.tenantId, broker: this.broker },
            profile,
            logger: this.logger,
            searchKnowledge: profile.knowledgeBaseIds?.length
              ? (question) => this.searchKnowledge(ctx, profile.knowledgeBaseIds, question)
              : null,
            store: {
              loadCase: () => this.getDoc(caseId),
              saveCase: (state) => this.putDoc(caseId, { type: 'lotse_case', ...state }),
              loadExpertise: () => this.getDoc(expertiseId),
              saveExpertise: (state) =>
                this.putDoc(expertiseId, { type: 'lotse_expertise', ...state }),
            },
          }
        );
        return { ...result, tenantId: p.tenantId };
      },
    },
  },

  methods: {
    async getDoc(id) {
      try {
        return await this.db.get(id);
      } catch (error) {
        if (error.status === 404) return null;
        throw error;
      }
    },

    async putDoc(id, fields) {
      const existing = await this.getDoc(id);
      const { _id, _rev, ...rest } = fields;
      await this.db.put({ _id: id, ...(existing ? { _rev: existing._rev } : {}), ...rest });
    },

    // The employee of the turn: through the gateway the Cernion-Chat user mapping (as in the
    // Workbench), otherwise the authenticated caller.
    async turnPrincipal(ctx) {
      if (ctx.meta?.apiToken?.type === 'gateway') {
        const workbench = this.broker.getLocalService?.('workbench');
        if (!workbench?.resolveTurnPrincipal) forbidden('Benutzerzuordnung nicht verfügbar.');
        const { p } = await workbench.resolveTurnPrincipal(ctx, {
          channel: ctx.params.client || ctx.meta.apiToken.client,
          openWebuiOrgId: ctx.params.openWebuiOrgId,
          openWebuiUserId: ctx.params.openWebuiUserId,
          openWebuiUserEmail: ctx.params.openWebuiUserEmail,
        });
        return p;
      }
      return principal(ctx);
    },

    // Read-only search in the Stadtwerk's knowledge bases; the gateway checks access again.
    async searchKnowledge(ctx, knowledgeBaseIds, question) {
      const shadow = Object.create(ctx);
      shadow.meta = { ...ctx.meta };
      const result = await shadow.call(
        'knowledge-gateway.searchReadOnly',
        { question, knowledgeBaseIds, topK: 4, wholeSections: true },
        { timeout: 8000 }
      );
      return (result?.results || []).map((r) => ({
        title: r.documentTitle || r.title || r.document?.title,
        content: r.content || r.text,
        citation: r.citationId || r.citation,
      }));
    },
  },
};
