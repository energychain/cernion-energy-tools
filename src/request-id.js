'use strict';

// Every API request carries one request id from the gateway on (RFP IR-001): the client's own
// x-request-id when it sends a usable one, else one generated here. The id is answered in the
// response header and read by every log line of the request, so the id the client received is the
// one in the log (before, a request without the header was logged with requestId null while the
// proxy answered a generated id).

const crypto = require('node:crypto');

// Letters, digits and . _ : - up to 128 characters; anything else is replaced, never logged as is.
const USABLE = /^[\w.:-]{1,128}$/u;

function requestIdOf(value) {
  const given = String(Array.isArray(value) ? value[0] : (value ?? '')).trim();
  return USABLE.test(given) ? given : crypto.randomUUID();
}

function assignRequestId(req, res, next) {
  const id = requestIdOf(req?.headers?.['x-request-id']);
  if (req?.headers) req.headers['x-request-id'] = id;
  if (res && !res.headersSent && typeof res.setHeader === 'function')
    res.setHeader('X-Request-Id', id);
  next();
}

module.exports = { assignRequestId, requestIdOf };
