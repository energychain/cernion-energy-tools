'use strict';

/**
 * HTTP request classifiers shared between the API gateway (services/api.service.js)
 * and token-manager (services/token-manager.service.js) — both need to identify the
 * same read-only exceptions when deciding whether a request counts as a "write" for
 * scope/rate-limit enforcement.
 */

function isReadMethod(method) {
  const m = String(method || '').toUpperCase();
  return m === 'GET' || m === 'HEAD' || m === 'OPTIONS';
}

function isReadOnlySidecarInvocation(method, requestPath) {
  const m = String(method || '').toUpperCase();
  const pathOnly = String(requestPath || '').split('?')[0];
  return (
    m === 'POST' &&
    (/^\/api\/agent-sidecar\/tools\/[^/]+\/call$/.test(pathOnly) ||
      /^\/api\/agent-sidecar\/mcp\/tools\/[^/]+\/call$/.test(pathOnly))
  );
}

function isOperationsRunbookInvocation(method, requestPath) {
  const m = String(method || '').toUpperCase();
  const pathOnly = String(requestPath || '').split('?')[0];
  if (!pathOnly.startsWith('/api/operations-runbook/')) return false;
  return ['GET', 'POST'].includes(m);
}

function isDomainRouterAdvisoryInvocation(method, requestPath) {
  const m = String(method || '').toUpperCase();
  const pathOnly = String(requestPath || '').split('?')[0];
  if (!pathOnly.startsWith('/api/domain-router/')) return false;
  return ['GET', 'POST'].includes(m);
}

// Open WebUI gateway tokens may use the read side of the Knowledge Gateway only
// (services/knowledge-gateway.service.js): search, citations, the list and the tool document.
function isKnowledgeGatewayRequest(method, requestPath) {
  const m = String(method || '').toUpperCase();
  const pathOnly = String(requestPath || '').split('?')[0];
  return (
    (m === 'POST' && pathOnly === '/api/workbench/knowledge/search') ||
    (m === 'GET' &&
      (pathOnly === '/api/workbench/knowledge/openapi.json' ||
        pathOnly === '/api/workbench/knowledge-bases' ||
        /^\/api\/workbench\/knowledge\/citations\/cit_[a-f0-9]{32}$/.test(pathOnly)))
  );
}

// A licensed customer instance reports its daily skill activation counts to the Skill Registry
// with a read-only licence token (scope skills-registry, checked by services/skill-registry).
function isSkillsRegistryReport(method, requestPath) {
  const m = String(method || '').toUpperCase();
  const pathOnly = String(requestPath || '').split('?')[0];
  return m === 'POST' && pathOnly === '/api/registry/activations';
}

// The companion server redeems a session code with a read-only token of scope companion-vault;
// services/companion-vault.service.js checks the scope, the service user and the tenant.
function isCompanionVaultRedemption(method, requestPath) {
  const m = String(method || '').toUpperCase();
  const pathOnly = String(requestPath || '').split('?')[0];
  return m === 'POST' && pathOnly === '/api/companion/vault/sessions/redeem';
}

// Reading the status or the persisted answer of an own asynchronous chat turn (DEV-UAT-006);
// the job lookup itself is tenant-scoped (src/async-chat-turns.js).
function isChatJobRequest(method, requestPath) {
  const m = String(method || '').toUpperCase();
  const pathOnly = String(requestPath || '').split('?')[0];
  return m === 'GET' && /^\/v1\/chat\/jobs\/[0-9a-f-]{36}(?:\/message)?$/.test(pathOnly);
}

// The Open WebUI delivery writer claims and acknowledges CET messages for chats of its
// organisation (services/chat-deliveries.service.js, Mitdenken E1).
function isChatDeliveryRequest(method, requestPath) {
  const m = String(method || '').toUpperCase();
  const pathOnly = String(requestPath || '').split('?')[0];
  return (
    (m === 'GET' && pathOnly === '/api/workbench/deliveries') ||
    (m === 'POST' && /^\/api\/workbench\/deliveries\/dlv_[a-f0-9]{32}\/ack$/.test(pathOnly))
  );
}

// Requests that need a caller of their own: without a token the gateway would answer for the
// installation's default tenant, so approval queues, decision audits, operator views, backups,
// webhook subscriptions and tenant quotas stay closed to anonymous callers in every method (RFP
// SEC-001, deny by default). Decided by the target action as well as by the path, so an alias and
// the generic /api/<service>/<action> route of the same action are treated alike.
const CALLER_REQUIRED_SERVICES = new Set([
  'hitl',
  'governance',
  'observability',
  'backup-orchestrator',
  'webhooks',
  'tenant-quota',
]);
const CALLER_REQUIRED_ACTIONS = new Set(
  ['query', 'summarize', 'prune'].map((verb) => `agent-persona.${verb}ResolutionAudits`)
);
const CALLER_REQUIRED_ROOTS = [
  '/api/hitl',
  '/api/governance',
  '/api/observability',
  '/api/admin/backup',
  '/api/backup-orchestrator',
  '/api/webhooks',
  '/api/tenant-quota',
];
const CALLER_REQUIRED_PATH =
  /^\/api\/(?:tenants\/[^/]+\/(?:quotas|rate-limit-events)|agent-persona\/(?:query|summarize|prune)ResolutionAudits)$/;

function serviceOf(actionName) {
  const name = String(actionName || '');
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : '';
}

function requiresAuthenticatedCaller(requestPath, actionName = '') {
  if (
    CALLER_REQUIRED_ACTIONS.has(actionName) ||
    CALLER_REQUIRED_SERVICES.has(serviceOf(actionName))
  )
    return true;
  const pathOnly = String(requestPath || '').split('?')[0];
  return (
    CALLER_REQUIRED_PATH.test(pathOnly) ||
    CALLER_REQUIRED_ROOTS.some((root) => pathOnly === root || pathOnly.startsWith(`${root}/`))
  );
}

// Operator views carry data of every tenant (logs, metrics) or the whole installation (backups):
// support or platform administration only; creating, restoring and deleting backups is platform
// administration alone. Returns the missing permission, or '' when the roles suffice.
const OPERATOR_READERS = ['ROLE_SUPPORT_READONLY', 'ROLE_ADMIN'];
const BACKUP_READS = new Set(['backup-orchestrator.list', 'backup-orchestrator.get']);

function operatorRoleMissing(actionName, roles = []) {
  const service = serviceOf(actionName);
  if (service !== 'observability' && service !== 'backup-orchestrator') return '';
  const held = new Set(roles.map((role) => String(role).toUpperCase()));
  const needed =
    service === 'backup-orchestrator' && !BACKUP_READS.has(actionName)
      ? ['ROLE_ADMIN']
      : OPERATOR_READERS;
  if (needed.some((role) => held.has(role))) return '';
  return needed.length === 1 ? 'platform administration' : 'support or platform administration';
}

// Deny by default for every other anonymous request (RFP SEC-001). CET_ANONYMOUS_API_MODE=observe
// (default) answers as before and reports each action reached without a caller once, as the
// inventory for the switch; enforce answers 401 except for the open entry points and the actions
// named in CET_ANONYMOUS_API_ALLOW (comma-separated action names).
const OPEN_PATHS = new Set(['/api/tokens/verify', '/api/auth/verify', '/api/auth/refresh']);
const OPEN_ROOTS = ['/api/auth/saml', '/api/auth/oidc', '/api/oauth'];

function anonymousMode(env = process.env) {
  return String(env.CET_ANONYMOUS_API_MODE || '')
    .trim()
    .toLowerCase() === 'enforce'
    ? 'enforce'
    : 'observe';
}

function anonymousAllowed(requestPath, actionName = '', env = process.env) {
  const pathOnly = String(requestPath || '').split('?')[0];
  if (OPEN_PATHS.has(pathOnly) || OPEN_ROOTS.some((root) => pathOnly.startsWith(`${root}/`)))
    return true;
  const allowed = String(env.CET_ANONYMOUS_API_ALLOW || '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  return Boolean(actionName) && allowed.includes(actionName);
}

module.exports = {
  isChatDeliveryRequest,
  isChatJobRequest,
  isKnowledgeGatewayRequest,
  isReadMethod,
  isReadOnlySidecarInvocation,
  isOperationsRunbookInvocation,
  isSkillsRegistryReport,
  isCompanionVaultRedemption,
  isDomainRouterAdvisoryInvocation,
  requiresAuthenticatedCaller,
  operatorRoleMissing,
  anonymousMode,
  anonymousAllowed,
};
