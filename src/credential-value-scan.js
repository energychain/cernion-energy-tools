'use strict';

/**
 * Finds credential-shaped values in free prose (Markdown, notes).
 *
 * Unlike the word-based checks used for short fields (e.g. `looksSecret` in
 * workbench-playbooks.js, which rejects any mention of "password" or "cookie"), this scan only
 * reports text that looks like an actual credential value: key blocks, known token formats,
 * bearer tokens, JWTs, URLs with embedded credentials and `key: value` assignments of secret
 * fields. Prose that merely talks about passwords or tokens passes.
 *
 * Findings carry the kind and the line number only, never the matched value.
 */

const KNOWN_TOKEN_FORMATS = [
  ['private-key', /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/],
  ['github-token', /\b(?:gh[opsu]_[A-Za-z0-9]{20}|github_pat_\w{20})/],
  ['openai-style-key', /\bsk-[\w-]{20}/],
  ['slack-token', /\bxox[abprs]-[A-Za-z0-9-]{10}/],
  ['aws-access-key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['google-api-key', /\bAIza[\w-]{35}/],
  ['cet-token', /\bck_[A-Za-z0-9]{16}/],
  ['jwt', /\beyJ[\w-]{10,200}\.[\w-]{10}/],
  ['bearer-token', /\bBearer\s[\w.~+/-]{16}/],
];

// Field names whose value is a credential; matched as a whole word before ":" or "=".
const SECRET_FIELDS = [
  'password',
  'passwort',
  'kennwort',
  'passphrase',
  'secret',
  'client_secret',
  'client-secret',
  'clientsecret',
  'api_key',
  'api-key',
  'apikey',
  'access_key',
  'access-key',
  'accesskey',
  'access_token',
  'access-token',
  'accesstoken',
  'auth_token',
  'auth-token',
  'authtoken',
  'private_key',
  'private-key',
  'privatekey',
];
const WORD_CHAR = /[\p{L}\p{N}_-]/u;
const VALUE_END = new Set([' ', '\t', '"', "'", '`', ',', ';']);
const MIN_VALUE = 6;

// Values that are obviously placeholders, not credentials.
function isPlaceholder(value) {
  const lower = value.toLowerCase();
  return (
    ['<', '{', '$', '*', '.', '…'].includes(value[0]) ||
    lower.startsWith('xxxx') ||
    lower.startsWith('example') ||
    lower === 'changeme' ||
    lower === 'redacted'
  );
}

// The value assigned to a secret field at `index` (field length `length`), or ''.
function assignedValue(line, index, length) {
  let position = index + length;
  while (line[position] === ' ' || line[position] === '\t') position += 1;
  if (line[position] !== ':' && line[position] !== '=') return '';
  position += 1;
  while (line[position] === ' ' || line[position] === '\t') position += 1;
  if (line[position] === '"' || line[position] === "'") position += 1;
  let end = position;
  while (end < line.length && !VALUE_END.has(line[end])) end += 1;
  return line.slice(position, end);
}

function hasSecretAssignment(line) {
  const lower = line.toLowerCase();
  for (const field of SECRET_FIELDS) {
    let index = lower.indexOf(field);
    while (index !== -1) {
      const before = index > 0 ? line[index - 1] : '';
      const after = line[index + field.length] || '';
      if (!WORD_CHAR.test(before) && !WORD_CHAR.test(after)) {
        const value = assignedValue(line, index, field.length);
        if (value.length >= MIN_VALUE && !isPlaceholder(value)) return true;
      }
      index = lower.indexOf(field, index + field.length);
    }
  }
  return false;
}

// scheme://user:password@host — checked without a backtracking pattern.
function hasUrlCredentials(line) {
  let index = line.indexOf('://');
  while (index !== -1) {
    let end = index + 3;
    while (end < line.length && !/[\s/]/.test(line[end])) end += 1;
    const authority = line.slice(index + 3, end);
    const at = authority.lastIndexOf('@');
    if (at > 0) {
      const userInfo = authority.slice(0, at);
      const colon = userInfo.indexOf(':');
      if (colon > 0 && colon < userInfo.length - 1) return true;
    }
    index = line.indexOf('://', end);
  }
  return false;
}

/**
 * @param {string} text
 * @returns {{kind: string, line: number}[]} one finding per line and kind
 */
function scanCredentialValues(text) {
  const findings = [];
  const lines = String(text || '').split('\n');
  lines.forEach((line, index) => {
    const lineNo = index + 1;
    for (const [kind, pattern] of KNOWN_TOKEN_FORMATS) {
      if (pattern.test(line)) findings.push({ kind, line: lineNo });
    }
    if (hasUrlCredentials(line)) findings.push({ kind: 'url-credentials', line: lineNo });
    if (hasSecretAssignment(line)) findings.push({ kind: 'secret-assignment', line: lineNo });
  });
  return findings;
}

module.exports = { scanCredentialValues };
