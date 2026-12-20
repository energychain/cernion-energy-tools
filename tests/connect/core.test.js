'use strict';

const { createConnectCore, providerForRedirect } = require('../../src/connect/core');

const CHATGPT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';

function fakeConsole() {
  const state = {
    codes: new Map([
      ['code-ada-1', { id: 'cmem-ada', tenantId: 'testwerk-nord' }],
      ['code-ada-2', { id: 'cmem-ada', tenantId: 'testwerk-nord' }],
      ['code-sued', { id: 'cmem-sued', tenantId: 'testwerk-sued' }],
    ]),
    snapshots: {
      'testwerk-nord': {
        tenantId: 'testwerk-nord',
        status: 'active',
        version: 1,
        orderId: 'cord-nord',
        modules: ['REG'],
        quota: { calls: 2, window: 'calendar_month' },
        members: [
          {
            memberId: 'cmem-ada',
            status: 'active',
            fachAccess: true,
            modules: ['REG'],
            seat: 'assigned',
          },
        ],
      },
      'testwerk-sued': {
        tenantId: 'testwerk-sued',
        status: 'active',
        version: 1,
        orderId: 'cord-sued',
        modules: ['REG'],
        quota: { calls: 5, window: 'calendar_month' },
        members: [
          {
            memberId: 'cmem-sued',
            status: 'active',
            fachAccess: true,
            modules: ['REG'],
            seat: 'assigned',
          },
        ],
      },
    },
    available: true,
  };
  return {
    state,
    async redeemCode(code) {
      const member = state.codes.get(code);
      if (!member) throw Object.assign(new Error('invitation_invalid'), { status: 404 });
      state.codes.delete(code);
      return member;
    },
    async getSnapshot(tenantId) {
      if (!state.available) throw Object.assign(new Error('console_unavailable'), { status: 503 });
      return JSON.parse(
        JSON.stringify(
          state.snapshots[tenantId] || { tenantId, status: 'no_active_order', members: [] }
        )
      );
    },
  };
}

async function setup() {
  const consoleClient = fakeConsole();
  const core = createConnectCore({ consoleClient, now: () => '2027-02-10T09:00:00.000Z' });
  const chatgpt = await core.registerClient({ redirectUris: [CHATGPT] });
  const claude = await core.registerClient({ redirectUris: [CLAUDE] });
  return { core, consoleClient, chatgpt, claude };
}

const regTool = (overrides = {}) => ({
  tool: 'regulatory_evidence',
  module: 'REG',
  operationId: `op-${Math.random()}`,
  execute: async ({ tenantId }) => ({ status: 'belegt', scopeLabel: tenantId }),
  ...overrides,
});

describe('Connect core', () => {
  test('recognises the platform from the redirect URI', () => {
    expect(providerForRedirect(CHATGPT)).toBe('chatgpt');
    expect(providerForRedirect(CLAUDE)).toBe('claude');
    expect(providerForRedirect('https://evil.example/cb')).toBeNull();
  });

  test('only ChatGPT and Claude clients can register unless explicitly allowed', async () => {
    const { core } = await setup();
    await expect(
      core.registerClient({ redirectUris: ['https://evil.example/cb'] })
    ).rejects.toThrow('unsupported_client');
  });

  test('a redeemed code opens one connection with its own grant token', async () => {
    const { core, chatgpt } = await setup();
    const { token, connection } = await core.connect({
      code: 'code-ada-1',
      clientId: chatgpt.clientId,
      redirectUri: CHATGPT,
    });
    expect(token).toMatch(/^ccg_/);
    expect(connection).toMatchObject({
      tenantId: 'testwerk-nord',
      memberId: 'cmem-ada',
      provider: 'chatgpt',
    });
    expect(await core.resolveGrant(token)).toMatchObject({ id: connection.id, status: 'active' });
    await expect(
      core.connect({ code: 'code-ada-1', clientId: chatgpt.clientId, redirectUri: CHATGPT })
    ).rejects.toThrow('invitation_invalid');
  });

  test('a redirect URI the client did not register is refused', async () => {
    const { core, chatgpt } = await setup();
    await expect(
      core.connect({ code: 'code-ada-1', clientId: chatgpt.clientId, redirectUri: CLAUDE })
    ).rejects.toThrow('invalid_client');
  });

  test('both platforms share one seat and one quota, and are revoked separately', async () => {
    const { core, chatgpt, claude } = await setup();
    const a = await core.connect({
      code: 'code-ada-1',
      clientId: chatgpt.clientId,
      redirectUri: CHATGPT,
    });
    const b = await core.connect({
      code: 'code-ada-2',
      clientId: claude.clientId,
      redirectUri: CLAUDE,
    });
    expect(b.connection.provider).toBe('claude');
    expect((await core.runTool(a.token, regTool())).status).toBe('belegt');
    expect((await core.runTool(b.token, regTool())).status).toBe('belegt');
    expect((await core.runTool(a.token, regTool())).status).toBe('kontingent_erschoepft');

    await core.revokeConnection(a.connection.id);
    expect(await core.resolveGrant(a.token)).toBeNull();
    expect((await core.runTool(a.token, regTool())).reason).toBe('connection_revoked');
    expect(await core.resolveGrant(b.token)).not.toBeNull();
  });

  test('removing the member in the console blocks the next call on every platform', async () => {
    const { core, consoleClient, chatgpt, claude } = await setup();
    const a = await core.connect({
      code: 'code-ada-1',
      clientId: chatgpt.clientId,
      redirectUri: CHATGPT,
    });
    const b = await core.connect({
      code: 'code-ada-2',
      clientId: claude.clientId,
      redirectUri: CLAUDE,
    });
    consoleClient.state.snapshots['testwerk-nord'].members = [];
    for (const token of [a.token, b.token]) {
      const result = await core.runTool(token, regTool());
      expect(result).toEqual({ status: 'nicht_berechtigt', reason: 'member_not_active' });
    }
  });

  test('tenant comes from the connection, never from tool input', async () => {
    const { core, chatgpt } = await setup();
    const nord = await core.connect({
      code: 'code-ada-1',
      clientId: chatgpt.clientId,
      redirectUri: CHATGPT,
    });
    const sued = await core.connect({
      code: 'code-sued',
      clientId: chatgpt.clientId,
      redirectUri: CHATGPT,
    });
    expect((await core.runTool(nord.token, regTool())).scopeLabel).toBe('testwerk-nord');
    expect((await core.runTool(sued.token, regTool())).scopeLabel).toBe('testwerk-sued');
  });

  test('an unreachable console fails closed', async () => {
    const { core, consoleClient, chatgpt } = await setup();
    const a = await core.connect({
      code: 'code-ada-1',
      clientId: chatgpt.clientId,
      redirectUri: CHATGPT,
    });
    consoleClient.state.available = false;
    expect(await core.runTool(a.token, regTool())).toEqual({
      status: 'nicht_berechtigt',
      reason: 'entitlements_unavailable',
    });
  });

  test('a tool error releases the reservation, an empty result does not count', async () => {
    const { core, chatgpt } = await setup();
    const a = await core.connect({
      code: 'code-ada-1',
      clientId: chatgpt.clientId,
      redirectUri: CHATGPT,
    });
    await expect(
      core.runTool(
        a.token,
        regTool({
          execute: async () => {
            throw new Error('boom');
          },
        })
      )
    ).rejects.toThrow('boom');
    await core.runTool(a.token, regTool({ execute: async () => ({ status: 'nicht_verfuegbar' }) }));
    expect(await core.usageStatus(a.token)).toMatchObject({ used: 0, reserved: 0, remaining: 2 });
  });

  test('a reconnect on the same platform replaces the old connection', async () => {
    const { core, chatgpt } = await setup();
    const first = await core.connect({
      code: 'code-ada-1',
      clientId: chatgpt.clientId,
      redirectUri: CHATGPT,
    });
    const second = await core.connect({
      code: 'code-ada-2',
      clientId: chatgpt.clientId,
      redirectUri: CHATGPT,
    });
    expect(await core.resolveGrant(first.token)).toBeNull();
    expect(await core.resolveGrant(second.token)).not.toBeNull();
    const connections = await core.listConnections('testwerk-nord');
    expect(connections.filter((c) => c.status === 'active')).toHaveLength(1);
  });

  test('stored connections never contain the grant token', async () => {
    const { core, chatgpt } = await setup();
    const { token } = await core.connect({
      code: 'code-ada-1',
      clientId: chatgpt.clientId,
      redirectUri: CHATGPT,
    });
    const listed = await core.listConnections('testwerk-nord');
    expect(JSON.stringify(listed)).not.toContain(token);
  });
});
