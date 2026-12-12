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
  ['private-key', /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/],
  ['github-token', /\b(?:(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/],
  ['openai-style-key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/],
  ['slack-token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['aws-access-key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['cet-token', /\bck_[A-Za-z0-9]{16,}/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['bearer-token', /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/],
];

const SECRET_FIELD =
  /\b(?:password|passwort|kennwort|passphrase|secret|client[_-]?secret|api[_-]?key|access[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key)\b\s*[:=]\s*["']?([^\s"'`,;]{6,})/i;

// Values that are obviously placeholders, not credentials.
const PLACEHOLDER =
  /^(?:<[^>]*>?|\{[^}]*\}?|\$\{?[A-Z_]+\}?|\*{3,}.*|x{4,}|\.{3,}|…+|example\S*|changeme|redacted)$/i;

function hasUrlCredentials(line) {
  for (const match of line.matchAll(/[a-z][a-z0-9+.-]*:\/\/([^\s/@]+)@/gi)) {
    const userInfo = match[1];
    const colon = userInfo.indexOf(':');
    if (colon > 0 && colon < userInfo.length - 1) return true;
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
    const field = SECRET_FIELD.exec(line);
    if (field && !PLACEHOLDER.test(field[1])) {
      findings.push({ kind: 'secret-assignment', line: lineNo });
    }
  });
  return findings;
}

module.exports = { scanCredentialValues };
