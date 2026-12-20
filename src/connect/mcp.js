'use strict';

/**
 * Cernion Connect MCP endpoint (`/api/connect/mcp`, CC-03).
 *
 * Separate from `/api/mcp`: it accepts only Connect grant tokens (`ccg_`),
 * exposes only the Connect tool catalogue (no meta-tools, no generic API
 * access) and re-checks the grant on every request, so a revoked connection
 * or removed seat stops the next call. Unauthenticated requests get 401 with
 * a `resource_metadata` pointer for OAuth discovery (RFC 9728).
 */

const { randomUUID } = require('node:crypto');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const {
  StreamableHTTPServerTransport,
} = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { isInitializeRequest } = require('@modelcontextprotocol/sdk/types.js');
const { version } = require('../../package.json');
const { getBaseUrl, RESOURCE_METADATA_PATH } = require('./oauth');

const SERVER_INFO = { name: 'cernion-connect', version };

function bearer(req) {
  const header = String(req.headers.authorization || '');
  return header.startsWith('Bearer ') ? header.slice(7).trim() : null;
}

function readJsonBody(req) {
  if (req.body !== undefined) return Promise.resolve(req.body);
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function writeError(res, status, message, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify({ error: message }));
}

// RFC 9728 challenge; the scheme name is kept apart from the parameter text.
const AUTH_SCHEME = 'Bearer';

function unauthorized(req, res) {
  const metadata = `${getBaseUrl(req)}${RESOURCE_METADATA_PATH}`;
  writeError(res, 401, 'Cernion Connect authorization required', {
    'WWW-Authenticate': `${AUTH_SCHEME} resource_metadata="${metadata}"`,
  });
}

const asResult = (payload) => ({
  content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  structuredContent: payload,
});

/**
 * @param {object} opts
 * @param {object} opts.core   createConnectCore() instance
 * @param {Array}  opts.tools  [{ name, title, description, inputSchema, annotations, run(token, args, ctx) }]
 */
function createConnectMcpHandlers({ core, tools }) {
  const sessions = new Map(); // sessionId -> { transport, token }

  function buildServer(session) {
    const server = new McpServer(SERVER_INFO, { capabilities: { tools: {} } });
    for (const tool of tools) {
      server.registerTool(
        tool.name,
        {
          title: tool.title,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: tool.annotations,
        },
        async (args, extra) => {
          try {
            const operationId =
              extra?.requestId == null ? undefined : `${session.id}:${extra.requestId}`;
            return asResult(await tool.run(session.token, args || {}, { operationId }));
          } catch {
            return {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify({ error: 'tool_failed' }) }],
            };
          }
        }
      );
    }
    return server;
  }

  async function post(req, res) {
    const token = bearer(req);
    const connection = token ? await core.resolveGrant(token) : null;
    if (!connection) return unauthorized(req, res);

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return writeError(res, 400, `Invalid JSON-RPC body: ${err.message}`);
    }

    const sessionId = req.headers['mcp-session-id'];
    if (sessionId && sessions.has(sessionId)) {
      const session = sessions.get(sessionId);
      if (session.token !== token) return unauthorized(req, res);
      return session.transport.handleRequest(req, res, body);
    }
    if (sessionId) return writeError(res, 404, 'Unknown or expired mcp-session-id');
    if (!isInitializeRequest(body)) {
      return writeError(res, 400, 'First request on a new MCP connection must be "initialize"');
    }

    const session = { id: randomUUID(), token };
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => session.id,
      onsessioninitialized: (id) => sessions.set(id, { ...session, transport }),
      onsessionclosed: (id) => sessions.delete(id),
    });
    transport.onclose = () => sessions.delete(session.id);
    const server = buildServer(session);
    await server.connect(transport);
    return transport.handleRequest(req, res, body);
  }

  async function forward(req, res, { close = false } = {}) {
    const token = bearer(req);
    const sessionId = req.headers['mcp-session-id'];
    const session = sessionId && sessions.get(sessionId);
    if (session?.token !== token || !(await core.resolveGrant(token))) {
      return unauthorized(req, res);
    }
    await session.transport.handleRequest(req, res);
    if (close) sessions.delete(sessionId);
    return undefined;
  }

  return {
    post,
    get: (req, res) => forward(req, res),
    delete: (req, res) => forward(req, res, { close: true }),
  };
}

module.exports = { createConnectMcpHandlers };
