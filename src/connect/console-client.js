'use strict';

/**
 * Client for the Tenant Console's Cernion Connect API.
 *
 * The console holds the contractual target state. CET reads the entitlement
 * snapshot fresh for every specialist call, so a revoked seat or ended order
 * takes effect on the next call. There is no cache: when the console cannot
 * be reached, access fails closed.
 */

function consoleError(code, status) {
  return Object.assign(new Error(code), { code, status });
}

function createConsoleClient({ baseUrl, token, fetchImpl = globalThis.fetch, timeoutMs = 4000 }) {
  if (!baseUrl) throw new Error('CONNECT_CONSOLE_URL is not configured');
  let root = String(baseUrl);
  while (root.endsWith('/')) root = root.slice(0, -1);

  async function request(path, { method = 'GET', body } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${root}${path}`, {
        method,
        signal: controller.signal,
        headers: {
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          'x-operator': 'cet-connect',
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw consoleError(payload.error || 'console_error', response.status);
      return payload;
    } catch (error) {
      if (error.code) throw error;
      throw consoleError('console_unavailable', 503);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    getSnapshot(tenantId) {
      return request(`/api/tenants/${encodeURIComponent(tenantId)}/connect/entitlements`);
    },
    async redeemCode(code) {
      const { member } = await request('/api/connect/invitations/accept', {
        method: 'POST',
        body: { token: code },
      });
      return member;
    },
  };
}

module.exports = { createConsoleClient };
