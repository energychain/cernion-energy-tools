/**
 * Token Manager Service
 *
 * Manages local API access tokens for Integration Hub.
 * Tokens are generated once, stored as SHA-256 hashes, and scoped.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Errors } = require('moleculer');
const { validateTenantId, isTenantAllowed } = require('../src/tenant-context');
const { tenantExistsInRegistry } = require('../src/provisioning-registry');
const {
  isReadMethod,
  isReadOnlySidecarInvocation,
  isOperationsRunbookInvocation,
  isDomainRouterAdvisoryInvocation,
  isKnowledgeGatewayRequest,
  isSkillsRegistryReport,
  isCompanionVaultRedemption,
  isChatJobRequest,
  isChatDeliveryRequest,
} = require('../src/gateway-request-classifiers');

const { validateTokenIdentity } = require('../src/auth/token-policy');

const DEFAULT_STORAGE_FILE = process.env.TOKEN_STORAGE_FILE || './uploads/.api-tokens.json';
const DEFAULT_SIGNAL_QUEUE_FILE =
  process.env.TOKEN_SIGNAL_QUEUE_FILE || './uploads/.api-token-signals.json';
const MAX_NAME_LENGTH = 60;
const ALLOWED_EXTRA_SCOPES = new Set([
  'vnb-monitor',
  'chatgpt-sidecar-creator',
  'rundeck-read',
  'rundeck-dry-run',
  'rundeck-ack',
  'rundeck-execute-dev',
  'skills-registry',
  // The companion server's own token for redeeming companion session codes (companion-vault).
  'companion-vault',
]);
// Free-form user identity for token binding: letters, digits, and . _ @ : - separators
// (e.g. "thorsten", "svc:data-quality-campaign"), max 120 chars.
const USER_ID_PATTERN = /^[a-zA-Z0-9_.@:-]{1,120}$/;

function ensureDirForFile(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function sha256(value) {
  return crypto
    .createHash('sha256')
    .update(String(value || ''), 'utf8')
    .digest('hex');
}

function maskToken(token) {
  const raw = String(token || '');
  if (raw.length <= 10) return `${raw.slice(0, 3)}****`;
  return `${raw.slice(0, 6)}****${raw.slice(-4)}`;
}

function nowIso() {
  return new Date().toISOString();
}

function normaliseScope(scope) {
  return scope === 'full-access' ? 'full-access' : 'read-only';
}

function normalizeScopes(scope, requestedScopes = []) {
  const primaryScope = normaliseScope(scope);
  const scopes = new Set([primaryScope, 'vnb-monitor']);
  for (const entry of Array.isArray(requestedScopes) ? requestedScopes : []) {
    const value = String(entry || '').trim();
    if (!value) continue;
    if (value === 'full-access' && primaryScope !== 'full-access') {
      throw new Errors.MoleculerClientError(
        'full-access cannot be added as an extra scope to a read-only token.',
        422,
        'INVALID_TOKEN_SCOPE'
      );
    }
    if (value !== primaryScope && value !== 'full-access' && !ALLOWED_EXTRA_SCOPES.has(value)) {
      throw new Errors.MoleculerClientError(
        `Unsupported token scope: ${value}.`,
        422,
        'INVALID_TOKEN_SCOPE'
      );
    }
    scopes.add(value);
  }
  return [...scopes];
}

function classifyTokenUsageSignal(method, requestPath) {
  const normalizedPath = String(requestPath || '')
    .split('?')[0]
    .toLowerCase();
  if (normalizedPath === '/api/mcp' || normalizedPath.startsWith('/api/mcp/')) {
    return { channel: 'mcp', signalStage: 'first_mcp_call', source: 'mcp-transport' };
  }
  if (normalizedPath.startsWith('/v1/')) {
    return { channel: 'rest', signalStage: 'first_api_call', source: 'openai-facade' };
  }
  if (normalizedPath.startsWith('/api/')) {
    return { channel: 'rest', signalStage: 'first_api_call', source: 'rest-gateway' };
  }
  if (method) {
    return { channel: 'rest', signalStage: 'first_api_call', source: 'rest-gateway' };
  }
  return { channel: 'unknown', signalStage: null, source: 'token-manager' };
}

function isEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || ''));
}

function classifyContact(record) {
  const identity = String(record.userId || record.name || '').trim();
  const lower = identity.toLowerCase();
  const internalPattern = /(stromdao|cernion|corrently|\btest\b|demo|^svc:|local|example)/i;
  if (internalPattern.test(lower)) {
    return {
      contactEmail: null,
      contactLabel: identity || null,
      internalTest: true,
      exclusionReason: 'internal_test',
      followupStatus: 'excluded',
    };
  }
  if (!isEmail(identity)) {
    return {
      contactEmail: null,
      contactLabel: identity || null,
      internalTest: false,
      exclusionReason: 'no_business_contact',
      followupStatus: 'excluded',
    };
  }
  return {
    contactEmail: identity,
    contactLabel: identity,
    internalTest: false,
    exclusionReason: 'none',
    followupStatus: 'none',
  };
}

function buildQueueId(tokenId, signalStage) {
  return `cetq_${sha256(`${tokenId}:${signalStage}`).slice(0, 16)}`;
}

// Tokens created before Issue #157 (tenant/user binding) have no userId on
// record. They keep working but are flagged so callers can sunset them.
function isLegacyToken(record) {
  return !record?.tenantId || !record?.userId;
}

function getCallerTenantId(ctx) {
  return ctx?.meta?.apiToken?.tenantId || ctx?.meta?.authUser?.tenantId || null;
}

module.exports = {
  name: 'token-manager',

  settings: {
    storageFile: DEFAULT_STORAGE_FILE,
    signalQueueFile: DEFAULT_SIGNAL_QUEUE_FILE,
    maxTokensPerInstallation: 20,
  },

  actions: {
    list: {
      rest: 'GET /tokens',
      openapi: {
        summary: 'List API tokens',
        tags: ['IntegrationHub'],
      },
      handler() {
        const tokens = this.loadTokens();
        return {
          success: true,
          data: tokens.map((entry) => ({
            id: entry.id,
            name: entry.name,
            ...(entry.type ? { type: entry.type, client: entry.client } : {}),
            ...(entry.roles ? { roles: entry.roles } : {}),
            token: entry.tokenMasked,
            createdAt: entry.createdAt,
            lastUsedAt: entry.lastUsedAt || null,
            usageCount: entry.usageCount || 0,
            scopes: entry.scopes || [entry.scope || 'read-only'],
            tenantId: entry.tenantId || null,
            userId: entry.userId || null,
            legacy: isLegacyToken(entry),
            active: entry.active !== false,
          })),
        };
      },
    },

    create: {
      rest: 'POST /tokens',
      params: {
        name: { type: 'string', min: 1, max: MAX_NAME_LENGTH, trim: true },
        scope: {
          type: 'enum',
          values: ['read-only', 'full-access'],
          optional: true,
          default: 'read-only',
        },
        tenantId: { type: 'string', min: 1, max: 64, trim: true },
        userId: { type: 'string', min: 1, max: 120, pattern: USER_ID_PATTERN, trim: true },
        scopes: {
          type: 'array',
          optional: true,
          items: {
            type: 'enum',
            values: [
              'vnb-monitor',
              'chatgpt-sidecar-creator',
              'rundeck-read',
              'rundeck-dry-run',
              'rundeck-ack',
              'rundeck-execute-dev',
              'skills-registry',
              'companion-vault',
            ],
          },
        },
      },
      openapi: {
        summary: 'Create API token',
        tags: ['IntegrationHub'],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'tenantId', 'userId'],
                properties: {
                  name: { type: 'string', example: 'Power BI Connector' },
                  scope: {
                    type: 'string',
                    enum: ['read-only', 'full-access'],
                    default: 'read-only',
                    example: 'read-only',
                  },
                  tenantId: { type: 'string', example: 'stadtwerk-a' },
                  userId: { type: 'string', example: 'svc:powerbi-connector' },
                  scopes: {
                    type: 'array',
                    items: { type: 'string' },
                    example: ['rundeck-read', 'rundeck-dry-run'],
                  },
                },
              },
              examples: {
                readOnly: {
                  summary: 'Create a read-only token',
                  value: {
                    name: 'Power BI Connector',
                    scope: 'read-only',
                    tenantId: 'stadtwerk-a',
                    userId: 'svc:powerbi-connector',
                  },
                },
                fullAccess: {
                  summary: 'Create a full-access token',
                  value: {
                    name: 'Admin Token',
                    scope: 'full-access',
                    tenantId: 'stadtwerk-a',
                    userId: 'admin',
                  },
                },
              },
            },
          },
        },
      },
      handler(ctx) {
        const callerTenantId = getCallerTenantId(ctx);
        if (callerTenantId && callerTenantId !== ctx.params.tenantId) {
          throw new Errors.MoleculerClientError(
            `Token principal for tenant '${callerTenantId}' cannot create tokens for tenant '${ctx.params.tenantId}'.`,
            403,
            'TOKEN_TENANT_FORBIDDEN'
          );
        }
        return this._doCreateToken(ctx.params);
      },
    },

    // CLI-only creation path — intentionally NOT REST-exposed.
    // This action must never acquire a sunset gate or date-based block.
    // Gating belongs on the `create` action above (the HTTP-facing path).
    // Callers: scripts/provision-token.js (guarded by CERNION_SUPPORT_TOKEN).
    createCli: {
      visibility: 'protected',
      params: {
        gateway: { type: 'boolean', optional: true },
        client: { type: 'string', optional: true },
        externalOrgId: { type: 'string', optional: true, trim: true, min: 1, max: 500 },
        roles: { type: 'array', items: 'string', optional: true },
        support: { type: 'boolean', optional: true },
        name: { type: 'string', min: 1, max: MAX_NAME_LENGTH, trim: true },
        scope: {
          type: 'enum',
          values: ['read-only', 'full-access'],
          optional: true,
          default: 'full-access',
        },
        tenantId: { type: 'string', min: 1, max: 64, trim: true },
        userId: { type: 'string', min: 1, max: 120, pattern: USER_ID_PATTERN, trim: true },
        scopes: {
          type: 'array',
          optional: true,
          items: {
            type: 'enum',
            values: [
              'vnb-monitor',
              'chatgpt-sidecar-creator',
              'rundeck-read',
              'rundeck-dry-run',
              'rundeck-ack',
              'rundeck-execute-dev',
              'skills-registry',
              'companion-vault',
            ],
          },
        },
      },
      handler(ctx) {
        if (ctx.meta.$gateway || ctx.meta.mcpBearerToken) {
          throw new Errors.MoleculerClientError(
            'Token provisioning requires the local CLI.',
            403,
            'TOKEN_CLI_REQUIRED'
          );
        }
        return this._doCreateToken(ctx.params, { enforceLimit: false, cli: true });
      },
    },

    revoke: {
      rest: 'DELETE /tokens/:id',
      params: {
        id: { type: 'string', min: 1, trim: true },
      },
      openapi: {
        summary: 'Revoke API token',
        tags: ['IntegrationHub'],
      },
      handler(ctx) {
        const tokens = this.loadTokens();
        const idx = tokens.findIndex((entry) => entry.id === ctx.params.id);
        if (idx === -1) {
          return { success: true, revoked: false, message: 'Token not found.' };
        }

        tokens[idx] = {
          ...tokens[idx],
          active: false,
          revokedAt: nowIso(),
        };
        this.saveTokens(tokens);

        return {
          success: true,
          revoked: true,
          id: ctx.params.id,
        };
      },
    },

    verify: {
      rest: 'POST /tokens/verify',
      params: {
        token: { type: 'string', min: 8, trim: true },
        method: { type: 'string', optional: true },
        path: { type: 'string', optional: true },
        trackUsage: { type: 'boolean', optional: true, default: false, convert: true },
      },
      openapi: {
        summary: 'Verify API token',
        tags: ['IntegrationHub'],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['token'],
                properties: {
                  token: { type: 'string', example: 'ck_abc123...' },
                  method: { type: 'string', example: 'GET', default: null },
                  path: { type: 'string', example: '/api/tokens', default: null },
                  trackUsage: { type: 'boolean', default: false, example: false },
                },
              },
              examples: {
                basic: {
                  summary: 'Verify a token',
                  value: { token: 'ck_abc123...', method: 'GET', path: '/api/tokens' },
                },
              },
            },
          },
        },
      },
      handler(ctx) {
        const { token, method, path: requestPath, trackUsage } = ctx.params;
        const hash = sha256(token);
        const tokens = this.loadTokens();
        const matchIndex = tokens.findIndex(
          (entry) => entry.active !== false && entry.tokenHash === hash
        );

        if (matchIndex === -1) {
          return {
            success: true,
            valid: false,
          };
        }

        const record = tokens[matchIndex];
        const scope = normaliseScope(record.scope);
        if (
          record.type === 'gateway' &&
          !(
            (method === 'POST' && requestPath === '/v1/chat/completions') ||
            (method === 'GET' && requestPath === '/v1/models') ||
            require('../src/file-channel-http').isFileChannelRequest(method, requestPath) ||
            require('../src/project-bundle-http').isProjectBundleRequest(method, requestPath) ||
            isKnowledgeGatewayRequest(method, requestPath) ||
            isChatJobRequest(method, requestPath) ||
            isChatDeliveryRequest(method, requestPath)
          )
        ) {
          return { success: true, valid: false, reason: 'GATEWAY_TOKEN_FORBIDDEN' };
        }

        if (
          record.type !== 'gateway' &&
          scope === 'read-only' &&
          !isReadMethod(method) &&
          !isReadOnlySidecarInvocation(method, requestPath) &&
          !isOperationsRunbookInvocation(method, requestPath) &&
          !isDomainRouterAdvisoryInvocation(method, requestPath) &&
          !isKnowledgeGatewayRequest(method, requestPath) &&
          !isSkillsRegistryReport(method, requestPath) &&
          !isCompanionVaultRedemption(method, requestPath)
        ) {
          return {
            success: true,
            valid: false,
            reason: 'SCOPE_VIOLATION',
            scope,
            path: requestPath || null,
          };
        }

        if (trackUsage) {
          const usedAt = nowIso();
          const usageSignal = classifyTokenUsageSignal(method, requestPath);
          const updatedRecord = {
            ...record,
            usageCount: (record.usageCount || 0) + 1,
            lastUsedAt: usedAt,
          };
          tokens[matchIndex] = updatedRecord;
          this.saveTokens(tokens);
          if (usageSignal.signalStage && typeof this.recordTokenSignal === 'function') {
            this.recordTokenSignal(updatedRecord, usageSignal.signalStage, {
              signalAt: usedAt,
              channel: usageSignal.channel,
              source: usageSignal.source,
            });
          }
        }

        return {
          success: true,
          valid: true,
          tokenId: record.id,
          ...(record.type
            ? { type: record.type, client: record.client, externalOrgId: record.externalOrgId }
            : {}),
          ...(record.roles ? { roles: record.roles } : {}),
          name: record.name,
          scope,
          scopes: record.scopes || [scope],
          tenantId: record.tenantId ?? null,
          userId: record.userId ?? null,
          legacy: isLegacyToken(record),
          active: true,
        };
      },
    },

    'signalQueue.list': {
      handler(ctx) {
        const { since, stage } = ctx.params || {};
        const sinceTime = since ? Date.parse(since) : null;
        const signals = this.loadTokenSignals()
          .filter((entry) => !stage || entry.signalStage === stage)
          .filter((entry) => !sinceTime || Date.parse(entry.signalAt) >= sinceTime)
          .sort((a, b) => String(b.signalAt).localeCompare(String(a.signalAt)));
        return {
          success: true,
          data: signals.map((entry) => this.toDisplaySafeSignal(entry)),
          count: signals.length,
        };
      },
    },

    'tenant.list': {
      rest: 'GET /tokens/tenants',
      openapi: {
        summary: 'List known tenant IDs',
        description:
          'Returns all unique tenantIds that appear in stored tokens. ' +
          'Requires full-access scope. Empty list when no tenant-scoped tokens exist.',
        tags: ['IntegrationHub'],
        responses: {
          200: {
            description: 'List of tenant IDs',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', example: true },
                    tenants: {
                      type: 'array',
                      items: { type: 'string' },
                      example: ['stadtwerk-a', 'stadtwerk-b'],
                    },
                    count: { type: 'integer', example: 2 },
                  },
                },
              },
            },
          },
        },
      },
      handler() {
        const tokens = this.loadTokens();
        const tenants = [...new Set(tokens.filter((t) => t.tenantId).map((t) => t.tenantId))];
        return { success: true, tenants, count: tenants.length };
      },
    },
  },

  methods: {
    _doCreateToken(
      {
        name,
        tenantId,
        userId,
        scope: rawScope,
        scopes: extraScopes = [],
        gateway = false,
        client,
        externalOrgId,
        roles,
        support = false,
      },
      { enforceLimit = true, cli = false } = {}
    ) {
      // Explicit checks so direct invocation — bypassing moleculer-web validator —
      // still rejects unbound tokens. Issue #157: no new token without tenant/user binding.
      if (!tenantId) {
        throw new Errors.MoleculerClientError(
          'tenantId is required to create a token.',
          422,
          'TENANT_ID_REQUIRED'
        );
      }
      if (!userId) {
        throw new Errors.MoleculerClientError(
          'userId is required to create a token.',
          422,
          'USER_ID_REQUIRED'
        );
      }

      if (!cli && (gateway || roles !== undefined || client || externalOrgId || support)) {
        throw new Errors.MoleculerClientError(
          'Gateway and role issuance requires the provisioning CLI.',
          403,
          'TOKEN_CLI_REQUIRED'
        );
      }
      const validatedRoles = validateTokenIdentity({
        gateway,
        client,
        externalOrgId,
        roles,
        support,
      });
      if (gateway && extraScopes.length) {
        throw new Errors.MoleculerClientError(
          'Gateway tokens cannot have scopes.',
          422,
          'INVALID_TOKEN_SCOPE'
        );
      }
      const scope = gateway ? 'read-only' : normaliseScope(rawScope);
      const scopes = gateway ? [] : normalizeScopes(scope, extraScopes);

      validateTenantId(tenantId);
      if (!isTenantAllowed(tenantId) && !tenantExistsInRegistry(tenantId)) {
        throw new Errors.MoleculerClientError(
          `Tenant '${tenantId}' is not in the allowed tenant list.`,
          403,
          'TENANT_NOT_ALLOWED'
        );
      }
      if (!USER_ID_PATTERN.test(userId)) {
        throw new Errors.MoleculerClientError(
          `userId '${userId}' does not match the allowed pattern.`,
          422,
          'INVALID_USER_ID'
        );
      }

      const tokens = this.loadTokens();
      const activeCount = tokens.filter((entry) => entry.active !== false).length;
      if (enforceLimit && activeCount >= this.settings.maxTokensPerInstallation) {
        throw new Error(
          `Token limit reached (${this.settings.maxTokensPerInstallation}). Revoke unused tokens first.`
        );
      }

      const rawToken = `ck_${crypto.randomBytes(16).toString('hex')}`;
      const createdAt = nowIso();
      const record = {
        id: crypto.randomUUID(),
        name,
        tokenHash: sha256(rawToken),
        ...(gateway ? { type: 'gateway', client, externalOrgId: externalOrgId.trim() } : {}),
        ...(roles !== undefined ? { roles: validatedRoles } : {}),
        tokenMasked: maskToken(rawToken),
        createdAt,
        lastUsedAt: null,
        usageCount: 0,
        scope,
        scopes,
        tenantId,
        userId,
        active: true,
      };

      if (support) {
        const auditFile = process.env.TOKEN_ROLE_AUDIT_FILE || './uploads/.token-role-audit.jsonl';
        ensureDirForFile(auditFile);
        fs.appendFileSync(
          auditFile,
          JSON.stringify({
            event: 'token.support_roles_issued',
            tokenId: record.id,
            tenantId,
            userId,
            roles: validatedRoles,
            createdAt,
          }) + '\n',
          'utf8'
        );
      }
      tokens.push(record);
      this.saveTokens(tokens);
      if (typeof this.recordTokenSignal === 'function') {
        this.recordTokenSignal(record, 'token_registered', {
          signalAt: createdAt,
          channel: 'unknown',
          source: 'token-manager',
        });
      }

      return {
        success: true,
        data: {
          id: record.id,
          ...(record.type
            ? { type: record.type, client: record.client, externalOrgId: record.externalOrgId }
            : {}),
          ...(record.roles ? { roles: record.roles } : {}),
          name: record.name,
          token: rawToken,
          createdAt: record.createdAt,
          scope: record.scope,
          scopes: record.scopes,
          tenantId: record.tenantId,
          userId: record.userId,
          legacy: false,
          active: true,
        },
        message:
          'Token created. The plain token is shown only once. Copy it now and store it securely.',
      };
    },

    recordTokenSignal(record, signalStage, options = {}) {
      const signalAt = options.signalAt || nowIso();
      const channel = options.channel || 'unknown';
      const source = options.source || 'token-manager';
      const signals = this.loadTokenSignals();
      const existingIndex = signals.findIndex(
        (entry) => entry.tokenId === record.id && entry.signalStage === signalStage
      );
      if (existingIndex !== -1) {
        const existing = signals[existingIndex];
        signals[existingIndex] = {
          ...existing,
          usageCount: record.usageCount || existing.usageCount || 0,
          lastUsedAt: record.lastUsedAt || existing.lastUsedAt || null,
          updatedAt: signalAt,
        };
        this.saveTokenSignals(signals);
        return signals[existingIndex];
      }

      const contact = classifyContact(record);
      const signal = {
        queueId: buildQueueId(record.id, signalStage),
        tokenId: record.id,
        tokenMasked: record.tokenMasked || null,
        contactEmail: contact.contactEmail,
        contactLabel: contact.contactLabel,
        tenantId: record.tenantId || null,
        source,
        sourceEventId: `${record.id}:${signalStage}`,
        signalAt,
        signalStage,
        channel,
        restIndicator: channel === 'rest',
        mcpIndicator: channel === 'mcp',
        usageCount: record.usageCount || 0,
        lastUsedAt: record.lastUsedAt || null,
        crmContactId: null,
        followupStatus: contact.followupStatus,
        exclusionReason: record.active === false ? 'revoked' : contact.exclusionReason,
        internalTest: contact.internalTest,
        createdAt: signalAt,
        updatedAt: signalAt,
      };
      signals.push(signal);
      this.saveTokenSignals(signals);
      return signal;
    },

    toDisplaySafeSignal(entry) {
      return {
        queueId: entry.queueId,
        tokenId: entry.tokenId,
        tokenMasked: entry.tokenMasked || null,
        contactEmail: entry.contactEmail || null,
        contactLabel: entry.contactLabel || null,
        tenantId: entry.tenantId || null,
        source: entry.source,
        sourceEventId: entry.sourceEventId,
        signalAt: entry.signalAt,
        signalStage: entry.signalStage,
        channel: entry.channel,
        restIndicator: entry.restIndicator === true,
        mcpIndicator: entry.mcpIndicator === true,
        usageCount: entry.usageCount || 0,
        lastUsedAt: entry.lastUsedAt || null,
        crmContactId: entry.crmContactId || null,
        followupStatus: entry.followupStatus || 'none',
        exclusionReason: entry.exclusionReason || 'none',
        internalTest: entry.internalTest === true,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      };
    },

    loadTokenSignals() {
      try {
        const filePath = this.settings.signalQueueFile;
        if (!fs.existsSync(filePath)) return [];
        const raw = fs.readFileSync(filePath, 'utf8');
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch (err) {
        this.logger.warn(
          `Failed to load token signals from ${this.settings.signalQueueFile}: ${err.message}`
        );
        return [];
      }
    },

    saveTokenSignals(signals) {
      const filePath = this.settings.signalQueueFile;
      ensureDirForFile(filePath);
      fs.writeFileSync(
        filePath,
        JSON.stringify(
          signals.map((s) => this.toDisplaySafeSignal(s)),
          null,
          2
        ),
        'utf8'
      );
    },

    loadTokens() {
      try {
        const filePath = this.settings.storageFile;
        if (!fs.existsSync(filePath)) return [];
        const raw = fs.readFileSync(filePath, 'utf8');
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch (err) {
        this.logger.warn(`Failed to load tokens from ${this.settings.storageFile}: ${err.message}`);
        return [];
      }
    },

    saveTokens(tokens) {
      const filePath = this.settings.storageFile;
      ensureDirForFile(filePath);
      fs.writeFileSync(filePath, JSON.stringify(tokens, null, 2), 'utf8');
    },
  },
};
