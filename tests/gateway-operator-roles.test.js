'use strict';

const {
  requiresAuthenticatedCaller,
  operatorRoleMissing,
} = require('../src/gateway-request-classifiers');

describe('operator areas (SEC-001)', () => {
  it('needs a caller by target action as well as by path', () => {
    expect(requiresAuthenticatedCaller('/api/anything', 'observability.logs')).toBe(true);
    expect(
      requiresAuthenticatedCaller('/api/anything', 'agent-persona.queryResolutionAudits')
    ).toBe(true);
    expect(requiresAuthenticatedCaller('/api/agent-personas', 'agent-persona.list')).toBe(false);
    expect(requiresAuthenticatedCaller('/api/backup-orchestrator/list')).toBe(true);
    expect(requiresAuthenticatedCaller('/api/tenants/t-1/quotas?x=1')).toBe(true);
    expect(requiresAuthenticatedCaller('/api/tenant-exit/package')).toBe(false);
    expect(requiresAuthenticatedCaller('/api/hitlx/summary')).toBe(false);
  });

  it('opens operator views to support and platform administration only', () => {
    expect(operatorRoleMissing('observability.logs', ['ROLE_TENANT_ADMIN'])).toBe(
      'support or platform administration'
    );
    expect(operatorRoleMissing('observability.logs', ['ROLE_SUPPORT_READONLY'])).toBe('');
    expect(operatorRoleMissing('observability.summary', ['role_admin'])).toBe('');
    expect(operatorRoleMissing('backup-orchestrator.list', ['ROLE_SUPPORT_READONLY'])).toBe('');
    expect(operatorRoleMissing('backup-orchestrator.restore', ['ROLE_SUPPORT_READONLY'])).toBe(
      'platform administration'
    );
    expect(operatorRoleMissing('backup-orchestrator.snapshot', ['ROLE_ADMIN'])).toBe('');
    expect(operatorRoleMissing('webhooks.list', [])).toBe('');
  });
});

describe('anonymous requests (SEC-001)', () => {
  const { anonymousMode, anonymousAllowed } = require('../src/gateway-request-classifiers');

  it('observes unless enforce is switched on', () => {
    expect(anonymousMode({})).toBe('observe');
    expect(anonymousMode({ CET_ANONYMOUS_API_MODE: 'Enforce' })).toBe('enforce');
    expect(anonymousMode({ CET_ANONYMOUS_API_MODE: 'off' })).toBe('observe');
  });

  it('keeps the open entry points and the named actions reachable', () => {
    expect(anonymousAllowed('/api/tokens/verify', '', {})).toBe(true);
    expect(anonymousAllowed('/api/auth/saml/acs', '', {})).toBe(true);
    expect(anonymousAllowed('/api/eic-codes/search', 'eic-codes.search', {})).toBe(false);
    expect(
      anonymousAllowed('/api/eic-codes/search', 'eic-codes.search', {
        CET_ANONYMOUS_API_ALLOW: 'company.get, eic-codes.search',
      })
    ).toBe(true);
  });
});
