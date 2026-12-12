'use strict';

/**
 * SKILL.md format: parsing, validation and hashing of a skill delivery.
 *
 * Executable form of docs/skills/contract.md (sections 2 and 3). The format follows the Agent
 * Skills specification (agentskills.io): YAML frontmatter with `name` and `description`, optional
 * `license`, `compatibility`, `allowed-tools` and a string-to-string `metadata` map, then Markdown.
 * CET-specific values live in `metadata` under the reserved `cet-` prefix. Scope and tenant are
 * not part of the file; the caller passes them from the delivery URL.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');
const { Errors } = require('moleculer');
const { scanCredentialValues } = require('../credential-value-scan');

const LIMITS = Object.freeze({
  skillBytes: 64 * 1024,
  frontmatterBytes: 16 * 1024,
  bodyLinesWarning: 500,
  referenceCount: 20,
  referenceBytes: 64 * 1024,
  referencesTotalBytes: 512 * 1024,
  description: 1024,
  license: 500,
  compatibility: 500,
  metadataKey: 64,
  metadataValue: 1024,
  builderValue: 200,
  builderKeys: 5,
});

const SCOPES = Object.freeze(['global', 'tenant']);
const ALLOWED_FIELDS = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'allowed-tools',
  'metadata',
]);
const CET_KEYS = new Set(['cet-domains', 'cet-valid-from', 'cet-language', 'cet-overrides']);
const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const METADATA_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const VERSION_PATTERN = /^[1-9]\d{0,8}$/;
const DOMAIN_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const LANGUAGE_PATTERN = /^[a-z]{2,3}(?:-[A-Z]{2})?$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const REFERENCE_PATH_PATTERN = /^references\/[a-z0-9][a-z0-9._-]{0,63}\.md$/;
const BUILDER_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9]{0,31}$/;
// Control characters other than tab and line feed.
const CONTROL_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F]/;

function skillError(code, message, status = 422) {
  return new Errors.MoleculerClientError(message, status, code);
}

function bytes(text) {
  return Buffer.byteLength(text, 'utf8');
}

function normalizeText(value, label) {
  if (typeof value !== 'string') {
    throw skillError('SKILL_REQUEST_INVALID', `${label} must be a string.`, 400);
  }
  const text = value.replace(/\r\n?/g, '\n');
  if (CONTROL_CHARS.test(text)) {
    throw skillError('SKILL_FRONTMATTER_INVALID', `${label} contains control characters.`);
  }
  return text;
}

function splitFrontmatter(text) {
  const lines = text.split('\n');
  if (lines[0] !== '---') {
    throw skillError('SKILL_FRONTMATTER_INVALID', 'SKILL.md must start with a "---" line.');
  }
  const close = lines.indexOf('---', 1);
  if (close === -1) {
    throw skillError('SKILL_FRONTMATTER_INVALID', 'SKILL.md frontmatter has no closing "---".');
  }
  const yamlText = lines.slice(1, close).join('\n');
  if (bytes(yamlText) > LIMITS.frontmatterBytes) {
    throw skillError('SKILL_TOO_LARGE', 'SKILL.md frontmatter is too large.', 413);
  }
  return { yamlText, body: lines.slice(close + 1).join('\n') };
}

function parseYaml(yamlText) {
  let data;
  try {
    data = YAML.parse(yamlText, {
      strict: true,
      uniqueKeys: true,
      maxAliasCount: 0,
      prettyErrors: false,
    });
  } catch (error) {
    throw skillError(
      'SKILL_FRONTMATTER_INVALID',
      `SKILL.md frontmatter is not valid YAML: ${String(error.message).split('\n')[0]}`
    );
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw skillError('SKILL_FRONTMATTER_INVALID', 'SKILL.md frontmatter must be a mapping.');
  }
  return data;
}

function optionalString(value, field, max) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw skillError('SKILL_FRONTMATTER_INVALID', `${field} must be a string.`);
  }
  if (value.length > max) {
    throw skillError('SKILL_FRONTMATTER_INVALID', `${field} must be at most ${max} characters.`);
  }
  return value;
}

function validateName(name) {
  if (typeof name !== 'string' || name.length < 1 || name.length > 64) {
    throw skillError('SKILL_FRONTMATTER_INVALID', 'name must be 1-64 characters.');
  }
  if (!NAME_PATTERN.test(name)) {
    throw skillError(
      'SKILL_FRONTMATTER_INVALID',
      'name may only contain a-z, 0-9 and single hyphens, not at the start or end.'
    );
  }
  return name;
}

function isRealDate(value) {
  const match = DATE_PATTERN.exec(value);
  if (!match) return false;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.toISOString().slice(0, 10) === value;
}

// Domain Pack ids as the packs announce them at runtime (`pack` field, e.g. `mako`); the pack's
// file name (`marktkommunikation`) is accepted as an alias and mapped to the id.
let knownDomainCache = null;
function knownDomainPacks() {
  if (!knownDomainCache) {
    knownDomainCache = new Map();
    const dir = path.join(__dirname, '..', 'micro-agents', 'packs');
    try {
      for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.json'))) {
        const alias = file.slice(0, -'.json'.length);
        const pack = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')).pack || alias;
        knownDomainCache.set(pack, pack);
        knownDomainCache.set(alias, pack);
      }
    } catch {
      knownDomainCache = new Map();
    }
  }
  return knownDomainCache;
}

function validateMetadata(raw, scope, warnings) {
  if (raw === undefined || raw === null) {
    throw skillError('SKILL_FRONTMATTER_INVALID', 'metadata.version is required by CET.');
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw skillError('SKILL_FRONTMATTER_INVALID', 'metadata must be a mapping.');
  }
  const metadata = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key.length > LIMITS.metadataKey || !METADATA_KEY_PATTERN.test(key)) {
      throw skillError('SKILL_FRONTMATTER_INVALID', `metadata key "${key}" is not allowed.`);
    }
    if (key.startsWith('cet-') && !CET_KEYS.has(key)) {
      throw skillError('SKILL_FRONTMATTER_INVALID', `metadata key "${key}" is not a CET key.`);
    }
    if (typeof value !== 'string') {
      throw skillError(
        'SKILL_FRONTMATTER_INVALID',
        `metadata.${key} must be a string; quote numbers and dates.`
      );
    }
    if (value.length > LIMITS.metadataValue) {
      throw skillError('SKILL_FRONTMATTER_INVALID', `metadata.${key} is too long.`);
    }
    metadata[key] = value;
  }

  if (!VERSION_PATTERN.test(metadata.version || '')) {
    throw skillError(
      'SKILL_FRONTMATTER_INVALID',
      'metadata.version must be a positive integer as a string.'
    );
  }

  let domains = [];
  if (metadata['cet-domains'] !== undefined) {
    domains = [
      ...new Set(
        metadata['cet-domains']
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      ),
    ];
    const invalid = domains.find((domain) => !DOMAIN_PATTERN.test(domain));
    if (invalid !== undefined || !domains.length) {
      throw skillError(
        'SKILL_FRONTMATTER_INVALID',
        'metadata.cet-domains must be a comma-separated list of Domain Pack ids.'
      );
    }
    const known = knownDomainPacks();
    const unknown = domains.filter((domain) => !known.has(domain));
    domains = [...new Set(domains.map((domain) => known.get(domain) || domain))];
    if (unknown.length) {
      warnings.push({
        code: 'SKILL_UNKNOWN_DOMAIN',
        message: `Unknown Domain Pack id(s): ${unknown.join(', ')}.`,
      });
    }
  }

  const validFrom = metadata['cet-valid-from'];
  if (validFrom !== undefined && !isRealDate(validFrom)) {
    throw skillError('SKILL_FRONTMATTER_INVALID', 'metadata.cet-valid-from must be YYYY-MM-DD.');
  }
  const language = metadata['cet-language'] ?? 'de';
  if (!LANGUAGE_PATTERN.test(language)) {
    throw skillError('SKILL_FRONTMATTER_INVALID', 'metadata.cet-language is not a language tag.');
  }
  const overrides = metadata['cet-overrides'];
  if (overrides !== undefined) {
    if (scope !== 'tenant') {
      throw skillError(
        'SKILL_FRONTMATTER_INVALID',
        'metadata.cet-overrides is only allowed for tenant skills.'
      );
    }
    if (!NAME_PATTERN.test(overrides) || overrides.length > 64) {
      throw skillError('SKILL_FRONTMATTER_INVALID', 'metadata.cet-overrides must be a skill name.');
    }
  }

  return {
    metadata,
    version: Number(metadata.version),
    domains,
    validFrom: validFrom || null,
    language,
    overrides: overrides || null,
  };
}

/** Validates parsed frontmatter. Returns the header fields and the CET view of `metadata`. */
function validateFrontmatter(frontmatter, { scope, warnings = [] } = {}) {
  for (const field of Object.keys(frontmatter)) {
    if (!ALLOWED_FIELDS.has(field)) {
      throw skillError('SKILL_FRONTMATTER_INVALID', `Unknown frontmatter field "${field}".`);
    }
  }
  const name = validateName(frontmatter.name);
  const { description } = frontmatter;
  if (typeof description !== 'string' || !description.trim()) {
    throw skillError('SKILL_FRONTMATTER_INVALID', 'description is required.');
  }
  if (description.length > LIMITS.description) {
    throw skillError(
      'SKILL_FRONTMATTER_INVALID',
      `description must be at most ${LIMITS.description} characters.`
    );
  }
  const license = optionalString(frontmatter.license, 'license', LIMITS.license);
  const compatibility = optionalString(
    frontmatter.compatibility,
    'compatibility',
    LIMITS.compatibility
  );
  if (compatibility === '') {
    throw skillError('SKILL_FRONTMATTER_INVALID', 'compatibility must not be empty.');
  }
  const allowedTools = optionalString(frontmatter['allowed-tools'], 'allowed-tools', 1024);
  const cet = validateMetadata(frontmatter.metadata, scope, warnings);

  const header = { name, description };
  if (license !== undefined) header.license = license;
  if (compatibility !== undefined) header.compatibility = compatibility;
  if (allowedTools !== undefined) header['allowed-tools'] = allowedTools;
  header.metadata = cet.metadata;
  return { header, ...cet };
}

function validateReferences(raw) {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw skillError('SKILL_REQUEST_INVALID', 'references must be an object of path → text.', 400);
  }
  const entries = Object.entries(raw);
  if (entries.length > LIMITS.referenceCount) {
    throw skillError('SKILL_TOO_LARGE', 'Too many reference files.', 413);
  }
  let total = 0;
  const out = entries.map(([filePath, value]) => {
    if (!REFERENCE_PATH_PATTERN.test(filePath)) {
      throw skillError(
        'SKILL_UNSUPPORTED_FILE',
        `File "${filePath}" is not supported; only references/<name>.md is.`
      );
    }
    const text = normalizeText(value, filePath);
    const size = bytes(text);
    if (size > LIMITS.referenceBytes) {
      throw skillError('SKILL_TOO_LARGE', `${filePath} is too large.`, 413);
    }
    total += size;
    return { path: filePath, text };
  });
  if (total > LIMITS.referencesTotalBytes) {
    throw skillError('SKILL_TOO_LARGE', 'Reference files are too large together.', 413);
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : Number(a.path > b.path)));
}

/** sha256 over SKILL.md and the reference files (contract section 3.2). */
function computeContentHash(skillText, references = []) {
  const hash = crypto.createHash('sha256');
  hash.update(`SKILL.md\0${skillText}\0`, 'utf8');
  const sorted = [...references].sort((a, b) => (a.path < b.path ? -1 : Number(a.path > b.path)));
  for (const ref of sorted) hash.update(`${ref.path}\0${ref.text}\0`, 'utf8');
  return `sha256:${hash.digest('hex')}`;
}

/** JSON with keys sorted at every level and no whitespace. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort((a, b) => (a < b ? -1 : Number(a > b)));
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** sha256 over the signed header fields (contract section 5.3). */
function computeHeaderHash(header) {
  const signed = {
    name: header.name,
    description: header.description,
    license: header.license,
    compatibility: header.compatibility,
    metadata: header.metadata,
  };
  return `sha256:${crypto.createHash('sha256').update(canonicalJson(signed), 'utf8').digest('hex')}`;
}

function validateBuilder(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw skillError('SKILL_REQUEST_INVALID', 'builder must be an object.', 400);
  }
  const entries = Object.entries(raw);
  if (entries.length > LIMITS.builderKeys) {
    throw skillError('SKILL_REQUEST_INVALID', 'builder has too many fields.', 400);
  }
  const out = {};
  for (const [key, value] of entries) {
    if (!BUILDER_KEY_PATTERN.test(key) || typeof value !== 'string') {
      throw skillError('SKILL_REQUEST_INVALID', `builder.${key} must be a short string.`, 400);
    }
    if (value.length > LIMITS.builderValue) {
      throw skillError('SKILL_REQUEST_INVALID', `builder.${key} is too long.`, 400);
    }
    if (scanCredentialValues(value).length) {
      throw skillError('SKILL_SECRET_DETECTED', `builder.${key} looks like a credential.`);
    }
    out[key] = value;
  }
  return out;
}

function assertNoCredentials(files) {
  for (const file of files) {
    const findings = scanCredentialValues(file.text);
    if (findings.length) {
      const where = findings
        .slice(0, 5)
        .map((finding) => `${file.path} line ${finding.line} (${finding.kind})`)
        .join(', ');
      throw skillError(
        'SKILL_SECRET_DETECTED',
        `The skill contains what looks like a credential: ${where}.`
      );
    }
  }
}

/** Parses SKILL.md text into header, CET metadata and body, without delivery checks. */
function parseSkillMarkdown(skillText, { scope = 'global', warnings = [] } = {}) {
  const text = normalizeText(skillText, 'skill');
  if (bytes(text) > LIMITS.skillBytes) {
    throw skillError('SKILL_TOO_LARGE', 'SKILL.md is larger than 64 KB.', 413);
  }
  const { yamlText, body } = splitFrontmatter(text);
  const parsed = validateFrontmatter(parseYaml(yamlText), { scope, warnings });
  if (!body.trim()) {
    throw skillError('SKILL_FRONTMATTER_INVALID', 'SKILL.md has no body after the frontmatter.');
  }
  return { text, body, ...parsed };
}

/**
 * Validates one delivery (contract section 3) and returns the normalized skill.
 *
 * @param {object} input
 * @param {'global'|'tenant'} input.scope   from the URL
 * @param {string} input.name               `:name` from the URL
 * @param {string} input.skill              SKILL.md text
 * @param {object} [input.references]       path → Markdown
 * @param {string} [input.contentHash]      hash computed by the builder
 * @param {object} [input.builder]          provenance for the audit
 */
function parseSkillDelivery({ scope, name, skill, references, contentHash, builder } = {}) {
  if (!SCOPES.includes(scope)) {
    throw skillError('SKILL_REQUEST_INVALID', 'Unknown skill scope.', 400);
  }
  const warnings = [];
  const parsed = parseSkillMarkdown(skill, { scope, warnings });
  if (parsed.header.name !== name) {
    throw skillError(
      'SKILL_NAME_MISMATCH',
      `Frontmatter name "${parsed.header.name}" differs from the URL name "${name}".`
    );
  }
  const refs = validateReferences(references);
  const provenance = validateBuilder(builder);
  assertNoCredentials([{ path: 'SKILL.md', text: parsed.text }, ...refs]);

  const computed = computeContentHash(parsed.text, refs);
  if (contentHash !== undefined && contentHash !== null && contentHash !== computed) {
    throw skillError('SKILL_HASH_MISMATCH', 'contentHash differs from the delivered content.');
  }
  const lines = parsed.body.split('\n').length;
  if (lines > LIMITS.bodyLinesWarning) {
    warnings.push({
      code: 'SKILL_BODY_LONG',
      message: `The body has ${lines} lines; the standard recommends under 500.`,
    });
  }

  return {
    scope,
    name,
    version: parsed.version,
    header: parsed.header,
    description: parsed.header.description,
    domains: parsed.domains,
    validFrom: parsed.validFrom,
    language: parsed.language,
    overrides: parsed.overrides,
    skill: parsed.text,
    body: parsed.body,
    references: refs,
    contentHash: computed,
    headerHash: computeHeaderHash(parsed.header),
    builder: provenance,
    warnings,
  };
}

/** CET view of a catalog entry's metadata (version, domains, valid-from, language). */
function cetMetadata(metadata) {
  const warnings = [];
  const { version, domains, validFrom, language } = validateMetadata(metadata, 'global', warnings);
  return { version, domains, validFrom, language };
}

module.exports = {
  LIMITS,
  cetMetadata,
  SCOPES,
  NAME_PATTERN,
  canonicalJson,
  computeContentHash,
  computeHeaderHash,
  parseSkillDelivery,
  parseSkillMarkdown,
  skillError,
  validateName,
};
