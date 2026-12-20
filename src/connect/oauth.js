'use strict';

/**
 * OAuth 2.1 authorization server for Cernion Connect (CC-03).
 *
 * Separate from src/oauth-server.js (which fronts /api/mcp with a pasted CET
 * token): here a person enters a one-time code from the Tenant Console
 * (invitation or connection code). The code is redeemed at the console, a
 * ProviderConnection is created and its own grant token becomes the access
 * token, so each AI platform can be revoked on its own. Authorization code +
 * PKCE (S256) and dynamic client registration (RFC 7591) as used by ChatGPT.
 *
 * Paths (issuer `${base}/connect`):
 *   GET  /.well-known/oauth-protected-resource/api/connect/mcp   RFC 9728
 *   GET  /.well-known/oauth-authorization-server/connect          RFC 8414
 *   POST /connect/oauth/register
 *   GET  /connect/oauth/authorize, POST /connect/oauth/authorize
 *   POST /connect/oauth/token
 */

const crypto = require('node:crypto');
const { OAuthStore } = require('../oauth-store');

const ISSUER_PATH = '/connect';
const AUTHORIZE_PATH = '/connect/oauth/authorize';
const TOKEN_PATH = '/connect/oauth/token';
const REGISTER_PATH = '/connect/oauth/register';
const RESOURCE_PATH = '/api/connect/mcp';
const RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${RESOURCE_PATH}`;

const ERROR_TEXT = {
  invitation_invalid: 'Der Code ist ungültig, abgelaufen oder wurde bereits verwendet.',
  invalid_code: 'Der Code ist ungültig.',
  console_unavailable: 'Die Anmeldung ist gerade nicht erreichbar. Bitte später erneut versuchen.',
  invalid_client: 'Diese Anwendung ist für Cernion Connect nicht registriert.',
  unsupported_client: 'Diese Anwendung wird von Cernion Connect nicht unterstützt.',
};

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getBaseUrl(req) {
  const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = (req.headers['x-forwarded-host'] || req.headers.host || 'localhost')
    .split(',')[0]
    .trim();
  return `${proto}://${host}`;
}

function readBody(req) {
  if (req.body !== undefined) return Promise.resolve(req.body);
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) reject(new Error('body_too_large'));
      else chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const type = String(req.headers['content-type'] || '');
      if (!raw) return resolve({});
      try {
        resolve(
          type.includes('json') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))
        );
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function writeJson(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(JSON.stringify(body));
}

function writeHtml(res, status, html) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
    'X-Frame-Options': 'DENY',
  });
  res.end(html);
}

function verifyPkce(codeVerifier, codeChallenge) {
  if (!codeVerifier || !codeChallenge) return false;
  const computed = Buffer.from(
    crypto.createHash('sha256').update(codeVerifier).digest('base64url')
  );
  const expected = Buffer.from(String(codeChallenge));
  return computed.length === expected.length && crypto.timingSafeEqual(computed, expected);
}

function renderForm(params, error) {
  const hidden = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'resource']
    .map((k) => `<input type="hidden" name="${k}" value="${escapeHtml(params[k])}">`)
    .join('\n    ');
  return `<!doctype html>
<html lang="de"><head><meta charset="utf-8"><title>Cernion Connect – Anmeldung</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body { font-family: system-ui, sans-serif; max-width: 480px; margin: 4rem auto; padding: 0 1rem; color: #17211c; }
  h1 { font-size: 1.3rem; } p { color: #444; line-height: 1.5; }
  input[type=text] { width: 100%; padding: .6rem; box-sizing: border-box; font-size: 1rem; margin: .5rem 0 1rem; }
  button { padding: .6rem 1.2rem; font-size: 1rem; cursor: pointer; background: #0b6045; color: #fff; border: 0; }
  .error { color: #a74032; }
</style></head>
<body>
  <h1>Cernion Connect verbinden</h1>
  <p>Ihre KI-Anwendung möchte im Namen Ihres Cernion-Platzes auf Fachdaten zugreifen.
  Geben Sie den Code ein, den Sie von Ihrer Administration erhalten haben.
  Jede KI-Plattform wird einzeln verbunden und kann einzeln getrennt werden.</p>
  ${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
  <form method="POST" action="${AUTHORIZE_PATH}">
    ${hidden}
    <label for="code">Cernion-Code</label>
    <input type="text" id="code" name="code" autocomplete="one-time-code" autofocus required>
    <button type="submit">Verbinden</button>
  </form>
</body></html>`;
}

function createConnectOAuthHandlers({ core, store = new OAuthStore() }) {
  async function protectedResource(req, res) {
    const base = getBaseUrl(req);
    writeJson(res, 200, {
      resource: `${base}${RESOURCE_PATH}`,
      authorization_servers: [`${base}${ISSUER_PATH}`],
      scopes_supported: ['connect'],
      bearer_methods_supported: ['header'],
      resource_name: 'Cernion Connect',
    });
  }

  async function authorizationServer(req, res) {
    const base = getBaseUrl(req);
    writeJson(res, 200, {
      issuer: `${base}${ISSUER_PATH}`,
      authorization_endpoint: `${base}${AUTHORIZE_PATH}`,
      token_endpoint: `${base}${TOKEN_PATH}`,
      registration_endpoint: `${base}${REGISTER_PATH}`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['connect'],
    });
  }

  async function register(req, res) {
    try {
      const body = await readBody(req);
      const client = await core.registerClient({
        redirectUris: body.redirect_uris,
        clientName: body.client_name,
      });
      writeJson(res, 201, {
        client_id: client.clientId,
        redirect_uris: client.redirectUris,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code'],
        response_types: ['code'],
      });
    } catch (err) {
      const code =
        err.code === 'unsupported_client' ? 'invalid_client_metadata' : 'invalid_redirect_uri';
      writeJson(res, 400, { error: code, error_description: err.message });
    }
  }

  async function validateRequest(params) {
    const client = await core.getClient(params.client_id);
    if (!client || !client.redirectUris.includes(params.redirect_uri)) return 'invalid_client';
    if (!params.code_challenge || (params.code_challenge_method || 'S256') !== 'S256')
      return 'pkce';
    return null;
  }

  async function authorizeGet(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const params = Object.fromEntries(url.searchParams);
    const problem = await validateRequest(params);
    if (problem === 'invalid_client') {
      writeHtml(res, 400, renderForm({}, ERROR_TEXT.invalid_client));
      return;
    }
    if (problem === 'pkce') {
      writeJson(res, 400, { error: 'invalid_request', error_description: 'PKCE S256 is required' });
      return;
    }
    writeHtml(res, 200, renderForm(params));
  }

  async function authorizePost(req, res) {
    let params;
    try {
      params = await readBody(req);
    } catch {
      writeJson(res, 400, { error: 'invalid_request' });
      return;
    }
    const problem = await validateRequest({ ...params, code_challenge_method: 'S256' });
    if (problem) {
      writeHtml(res, 400, renderForm({}, ERROR_TEXT.invalid_client));
      return;
    }
    try {
      const { token, connection } = await core.connect({
        code: String(params.code || '').trim(),
        clientId: params.client_id,
        redirectUri: params.redirect_uri,
      });
      const code = store.createAuthorizationCode({
        clientId: params.client_id,
        redirectUri: params.redirect_uri,
        codeChallenge: params.code_challenge,
        accessToken: token,
        tokenMeta: { connectionId: connection.id },
      });
      const target = new URL(params.redirect_uri);
      target.searchParams.set('code', code);
      if (params.state) target.searchParams.set('state', params.state);
      res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' });
      res.end();
    } catch (err) {
      const text = ERROR_TEXT[err.code || err.message] || ERROR_TEXT.invitation_invalid;
      writeHtml(res, 400, renderForm(params, text));
    }
  }

  async function token(req, res) {
    let body;
    try {
      body = await readBody(req);
    } catch {
      writeJson(res, 400, { error: 'invalid_request' });
      return;
    }
    if (body.grant_type !== 'authorization_code') {
      writeJson(res, 400, { error: 'unsupported_grant_type' });
      return;
    }
    const record = store.consumeAuthorizationCode(String(body.code || ''));
    if (
      !record ||
      record.clientId !== body.client_id ||
      record.redirectUri !== body.redirect_uri ||
      !verifyPkce(body.code_verifier, record.codeChallenge)
    ) {
      writeJson(res, 400, { error: 'invalid_grant' });
      return;
    }
    writeJson(res, 200, {
      access_token: record.accessToken,
      token_type: 'Bearer',
      scope: 'connect',
    });
  }

  return { protectedResource, authorizationServer, register, authorizeGet, authorizePost, token };
}

module.exports = {
  createConnectOAuthHandlers,
  getBaseUrl,
  RESOURCE_PATH,
  RESOURCE_METADATA_PATH,
  AUTHORIZE_PATH,
  TOKEN_PATH,
  REGISTER_PATH,
};
