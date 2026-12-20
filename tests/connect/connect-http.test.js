'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const {
  StreamableHTTPClientTransport,
} = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { createConnectCore } = require('../../src/connect/core');
const { createConnectOAuthHandlers } = require('../../src/connect/oauth');
const { createConnectMcpHandlers } = require('../../src/connect/mcp');
const { buildConnectTools } = require('../../src/connect/tools');

const CHATGPT = 'https://chatgpt.com/connector_platform_oauth_redirect';

function fakeConsole() {
  const codes = new Map([
    ['INVITE-ADA', { id: 'cmem-ada', tenantId: 'testwerk-nord' }],
    ['INVITE-ADMIN', { id: 'cmem-admin', tenantId: 'testwerk-nord' }],
    ['INVITE-BEA', { id: 'cmem-bea', tenantId: 'testwerk-nord' }],
    ['INVITE-ADA-REG', { id: 'cmem-ada', tenantId: 'testwerk-nord' }],
  ]);
  const snapshot = {
    tenantId: 'testwerk-nord',
    status: 'active',
    version: 3,
    orderId: 'cord-nord',
    plan: 'CC-TEAM',
    term: { startOn: '2026-12-01', endOn: null },
    modules: ['REG'],
    quota: { calls: 1000, window: 'calendar_month' },
    members: [
      {
        memberId: 'cmem-ada',
        role: 'member',
        status: 'active',
        fachAccess: true,
        modules: ['REG'],
        seat: 'assigned',
      },
      {
        memberId: 'cmem-bea',
        role: 'member',
        status: 'active',
        fachAccess: true,
        modules: [],
        seat: 'assigned',
      },
      {
        memberId: 'cmem-admin',
        role: 'tenant_admin',
        status: 'active',
        fachAccess: false,
        modules: [],
        seat: 'none',
      },
    ],
  };
  return {
    snapshot,
    async redeemCode(code) {
      const member = codes.get(code);
      if (!member)
        throw Object.assign(new Error('invitation_invalid'), { code: 'invitation_invalid' });
      codes.delete(code);
      return member;
    },
    async getSnapshot() {
      return JSON.parse(JSON.stringify(snapshot));
    },
  };
}

let server;
let baseUrl;
let consoleClient;
let core;
const expandCalls = [];

// Finding as micro-agent.regulierung.expand returns it (already normalized by the contract).
const REG_FINDING = {
  facts: [
    {
      factId: 'regulierung-CC1-F1',
      statement: 'Willi-Regulatorik führt den Artikel „Netzanschluss: Fristen“.',
      value: 'Netzanschluss: Fristen',
      role: 'reference',
      basis: 'source',
      provenance: { source: 'willi-regulatorik.search', ref: 'https://example.test/a', quote: '' },
    },
    {
      factId: 'regulierung-CC1-D1',
      statement: 'Laut Artikel: Der Netzbetreiber antwortet binnen acht Wochen.',
      value: 'acht Wochen',
      role: 'deadline',
      basis: 'source',
      provenance: {
        source: 'willi-regulatorik.search',
        ref: 'https://example.test/a',
        quote: 'Der Netzbetreiber antwortet binnen acht Wochen.',
      },
    },
  ],
  negatives: [],
  openQuestions: [],
};

beforeAll(async () => {
  consoleClient = fakeConsole();
  core = createConnectCore({ consoleClient });
  const oauth = createConnectOAuthHandlers({ core });
  const callAction = async (action, params) => {
    expandCalls.push({ action, params });
    return REG_FINDING;
  };
  const mcp = createConnectMcpHandlers({ core, tools: buildConnectTools(core, { callAction }) });
  const routes = new Map([
    ['GET /.well-known/oauth-protected-resource/api/connect/mcp', oauth.protectedResource],
    ['GET /.well-known/oauth-authorization-server/connect', oauth.authorizationServer],
    ['POST /connect/oauth/register', oauth.register],
    ['GET /connect/oauth/authorize', oauth.authorizeGet],
    ['POST /connect/oauth/authorize', oauth.authorizePost],
    ['POST /connect/oauth/token', oauth.token],
    ['POST /api/connect/mcp', mcp.post],
    ['GET /api/connect/mcp', mcp.get],
    ['DELETE /api/connect/mcp', mcp.delete],
  ]);
  server = http.createServer((req, res) => {
    const handler = routes.get(`${req.method} ${req.url.split('?')[0]}`);
    if (typeof handler !== 'function') {
      res.writeHead(404);
      res.end();
      return;
    }
    handler(req, res).catch((err) => {
      res.writeHead(500);
      res.end(err.message);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

async function oauthFlow(code) {
  const registered = await fetch(`${baseUrl}/connect/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [CHATGPT], client_name: 'ChatGPT' }),
  }).then((r) => r.json());
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const params = {
    client_id: registered.client_id,
    redirect_uri: CHATGPT,
    state: 'xyz',
    code_challenge: challenge,
    code_challenge_method: 'S256',
  };
  const form = await fetch(`${baseUrl}/connect/oauth/authorize?${new URLSearchParams(params)}`);
  expect(form.status).toBe(200);
  expect(await form.text()).toContain('Cernion-Code');
  const consent = await fetch(`${baseUrl}/connect/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...params, code }).toString(),
  });
  if (consent.status !== 302) return { consent };
  const location = new URL(consent.headers.get('location'));
  expect(location.origin + location.pathname).toBe(CHATGPT);
  expect(location.searchParams.get('state')).toBe('xyz');
  const tokenResponse = await fetch(`${baseUrl}/connect/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: location.searchParams.get('code'),
      client_id: registered.client_id,
      redirect_uri: CHATGPT,
      code_verifier: verifier,
    }).toString(),
  }).then((r) => r.json());
  return { consent, token: tokenResponse.access_token };
}

async function mcpClient(token) {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/api/connect/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'connect-test', version: '0.0.1' });
  await client.connect(transport);
  return client;
}

describe('Cernion Connect over HTTP (OAuth + MCP)', () => {
  test('discovery metadata points ChatGPT to the Connect authorization server', async () => {
    const unauth = await fetch(`${baseUrl}/api/connect/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('www-authenticate')).toContain(
      '/.well-known/oauth-protected-resource/api/connect/mcp'
    );
    const resource = await fetch(
      `${baseUrl}/.well-known/oauth-protected-resource/api/connect/mcp`
    ).then((r) => r.json());
    expect(resource.authorization_servers).toEqual([`${baseUrl}/connect`]);
    const as = await fetch(`${baseUrl}/.well-known/oauth-authorization-server/connect`).then((r) =>
      r.json()
    );
    expect(as).toMatchObject({
      issuer: `${baseUrl}/connect`,
      code_challenge_methods_supported: ['S256'],
    });
  });

  test('registration from unknown platforms is refused', async () => {
    const response = await fetch(`${baseUrl}/connect/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'] }),
    });
    expect(response.status).toBe(400);
  });

  test('invitation code → OAuth → MCP: only Connect tools, own context, no meta-tools', async () => {
    const { token } = await oauthFlow('INVITE-ADA');
    expect(token).toMatch(/^ccg_/);
    const client = await mcpClient(token);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'my_context',
      'regulatory_evidence',
      'usage_status',
    ]);
    const context = await client.callTool({ name: 'my_context', arguments: {} });
    expect(context.structuredContent).toMatchObject({
      status: 'belegt',
      organisation: 'testwerk-nord',
      plattform: 'chatgpt',
      fachzugang: true,
      module: ['REG'],
    });
    expect(JSON.stringify(context)).not.toMatch(/netCents|€|EUR/);
    await client.close();
  });

  test('regulatory_evidence answers with a cited deadline and counts once per request', async () => {
    const { token } = await oauthFlow('INVITE-ADA-REG');
    const client = await mcpClient(token);
    const before = await client.callTool({ name: 'usage_status', arguments: {} });
    const answer = await client.callTool({
      name: 'regulatory_evidence',
      arguments: { thema: 'netzanschluss', frage: 'Wallbox 11 kW' },
    });
    expect(answer.structuredContent).toMatchObject({
      status: 'belegt',
      thema: 'Netzanschluss',
      fristen: [
        {
          frist: 'acht Wochen',
          beleg: 'Der Netzbetreiber antwortet binnen acht Wochen.',
          quelle: 'https://example.test/a',
        },
      ],
    });
    const call = expandCalls.at(-1);
    expect(call.action).toBe('micro-agent.regulierung.expand');
    expect(call.params.object.kind).toBe('reg.obligation');
    expect(call.params.object.value).toContain('Wallbox 11 kW');
    expect(call.params.context).toEqual({ tenantId: 'testwerk-nord' });
    const after = await client.callTool({ name: 'usage_status', arguments: {} });
    expect(after.structuredContent.verbraucht).toBe(before.structuredContent.verbraucht + 1);
    await client.close();
  });

  test('regulatory_evidence is refused without the REG module and is not counted', async () => {
    const { token } = await oauthFlow('INVITE-BEA');
    const client = await mcpClient(token);
    const calls = expandCalls.length;
    const before = await client.callTool({ name: 'usage_status', arguments: {} });
    const answer = await client.callTool({
      name: 'regulatory_evidence',
      arguments: { thema: 'paragraph_14a' },
    });
    expect(answer.structuredContent).toMatchObject({
      status: 'nicht_berechtigt',
      reason: 'module_not_assigned',
    });
    expect(answer.structuredContent.hinweis).toMatch(/nicht freigegeben/);
    expect(expandCalls.length).toBe(calls);
    const after = await client.callTool({ name: 'usage_status', arguments: {} });
    expect(after.structuredContent.verbraucht).toBe(before.structuredContent.verbraucht);
    await client.close();
  });

  test('a used or wrong code is refused with a readable message', async () => {
    const { consent } = await oauthFlow('INVITE-ADA');
    expect(consent.status).toBe(400);
    expect(await consent.text()).toContain('bereits verwendet');
  });

  test('removing the seat in the console blocks the next call in the open session', async () => {
    const { token } = await oauthFlow('INVITE-ADMIN');
    const client = await mcpClient(token);
    const admin = await client.callTool({ name: 'my_context', arguments: {} });
    expect(admin.structuredContent.fachzugang).toBe(false);
    consoleClient.snapshot.members = consoleClient.snapshot.members.filter(
      (m) => m.memberId !== 'cmem-admin'
    );
    const after = await client.callTool({ name: 'my_context', arguments: {} });
    expect(after.structuredContent).toMatchObject({
      status: 'nicht_berechtigt',
      reason: 'member_not_active',
    });
    await client.close();
  });

  test('a ck_ token or arbitrary bearer is not accepted on the Connect endpoint', async () => {
    for (const bearer of ['ck_something', 'legacy-plain-token']) {
      const response = await fetch(`${baseUrl}/api/connect/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      expect(response.status).toBe(401);
    }
  });
});
