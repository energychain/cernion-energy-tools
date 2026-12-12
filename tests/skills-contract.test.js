'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  computeContentHash,
  computeHeaderHash,
  canonicalJson,
  parseSkillDelivery,
  LIMITS,
} = require('../src/skills/skill-format');
const { scanCredentialValues } = require('../src/credential-value-scan');

const EXAMPLES = path.join(__dirname, '..', 'docs', 'skills', 'examples');

function readExample(name) {
  const dir = path.join(EXAMPLES, name);
  const skill = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
  const references = {};
  const refDir = path.join(dir, 'references');
  if (fs.existsSync(refDir)) {
    for (const file of fs.readdirSync(refDir)) {
      references[`references/${file}`] = fs.readFileSync(path.join(refDir, file), 'utf8');
    }
  }
  return { skill, references };
}

function skillText({ frontmatter, body = '\n## Goal\n\nDo it.\n' } = {}) {
  return `---\n${frontmatter}\n---\n${body}`;
}

const MINIMAL = [
  'name: demo-skill',
  'description: Explains the demo. Use when testing.',
  'metadata:',
  "  version: '1'",
].join('\n');

function deliver(overrides = {}) {
  return parseSkillDelivery({
    scope: 'global',
    name: 'demo-skill',
    skill: skillText({ frontmatter: MINIMAL }),
    ...overrides,
  });
}

function codeOf(fn) {
  try {
    fn();
  } catch (error) {
    return error.type;
  }
  return null;
}

describe('skills delivery contract — examples', () => {
  test('the global example is a valid global delivery', () => {
    const { skill, references } = readExample('example-missing-meter-reading');
    const result = parseSkillDelivery({
      scope: 'global',
      name: 'example-missing-meter-reading',
      skill,
      references,
    });
    expect(result.version).toBe(1);
    expect(result.domains).toEqual(['abrechnung', 'mako']);
    expect(result.validFrom).toBe('2026-01-01');
    expect(result.language).toBe('en');
    expect(result.references.map((ref) => ref.path)).toEqual(['references/deadlines.md']);
    expect(result.warnings).toEqual([]);
    expect(result.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  test('the tenant example overrides the global one and is only valid as tenant skill', () => {
    const { skill } = readExample('example-missing-meter-reading-tenant');
    const name = 'example-missing-meter-reading-tenant';
    expect(parseSkillDelivery({ scope: 'tenant', name, skill }).overrides).toBe(
      'example-missing-meter-reading'
    );
    expect(codeOf(() => parseSkillDelivery({ scope: 'global', name, skill }))).toBe(
      'SKILL_FRONTMATTER_INVALID'
    );
  });
});

describe('skills delivery contract — frontmatter rules', () => {
  test.each([
    ['uppercase', 'Demo-Skill'],
    ['leading hyphen', '-demo'],
    ['trailing hyphen', 'demo-'],
    ['double hyphen', 'demo--skill'],
    ['too long', 'a'.repeat(65)],
  ])('rejects a name with %s', (_label, name) => {
    const frontmatter = MINIMAL.replace('name: demo-skill', `name: ${name}`);
    expect(codeOf(() => deliver({ name, skill: skillText({ frontmatter }) }))).toBe(
      'SKILL_FRONTMATTER_INVALID'
    );
  });

  test('rejects a name that differs from the URL', () => {
    expect(codeOf(() => deliver({ name: 'other-skill' }))).toBe('SKILL_NAME_MISMATCH');
  });

  test('rejects unknown top-level fields and unknown cet- keys', () => {
    expect(
      codeOf(() => deliver({ skill: skillText({ frontmatter: `${MINIMAL}\nversion: '1'` }) }))
    ).toBe('SKILL_FRONTMATTER_INVALID');
    expect(
      codeOf(() => deliver({ skill: skillText({ frontmatter: `${MINIMAL}\n  cet-scope: 'x'` }) }))
    ).toBe('SKILL_FRONTMATTER_INVALID');
  });

  test('requires string metadata values and a positive integer version', () => {
    for (const version of ['version: 1', "version: '0'", "version: '1.0'", "version: 'v2'"]) {
      const frontmatter = MINIMAL.replace("version: '1'", version);
      expect(codeOf(() => deliver({ skill: skillText({ frontmatter }) }))).toBe(
        'SKILL_FRONTMATTER_INVALID'
      );
    }
  });

  test('accepts other metadata keys and stores them', () => {
    const result = deliver({
      skill: skillText({ frontmatter: `${MINIMAL}\n  author: 'builder-team'` }),
    });
    expect(result.header.metadata).toEqual({ version: '1', author: 'builder-team' });
  });

  test('checks description length and presence', () => {
    const long = MINIMAL.replace(
      'description: Explains the demo. Use when testing.',
      `description: ${'x'.repeat(LIMITS.description + 1)}`
    );
    expect(codeOf(() => deliver({ skill: skillText({ frontmatter: long }) }))).toBe(
      'SKILL_FRONTMATTER_INVALID'
    );
    const empty = MINIMAL.replace('Explains the demo. Use when testing.', "''");
    expect(codeOf(() => deliver({ skill: skillText({ frontmatter: empty }) }))).toBe(
      'SKILL_FRONTMATTER_INVALID'
    );
  });

  test('validates cet-valid-from as a real date and warns on unknown Domain Packs', () => {
    const badDate = `${MINIMAL}\n  cet-valid-from: '2026-02-30'`;
    expect(codeOf(() => deliver({ skill: skillText({ frontmatter: badDate }) }))).toBe(
      'SKILL_FRONTMATTER_INVALID'
    );
    const alias = `${MINIMAL}\n  cet-domains: 'marktkommunikation, mako, unternehmenswissen'`;
    expect(deliver({ skill: skillText({ frontmatter: alias }) }).domains).toEqual([
      'mako',
      'wissen',
    ]);
    const unknownPack = `${MINIMAL}\n  cet-domains: 'abrechnung, no-such-pack'`;
    const result = deliver({ skill: skillText({ frontmatter: unknownPack }) });
    expect(result.domains).toEqual(['abrechnung', 'no-such-pack']);
    expect(result.warnings.map((w) => w.code)).toEqual(['SKILL_UNKNOWN_DOMAIN']);
  });

  test('rejects missing frontmatter, YAML aliases and an empty body', () => {
    expect(codeOf(() => deliver({ skill: '# No frontmatter\n' }))).toBe(
      'SKILL_FRONTMATTER_INVALID'
    );
    const alias = [
      'name: demo-skill',
      'description: &d Explains the demo.',
      'license: *d',
      'metadata:',
      "  version: '1'",
    ].join('\n');
    expect(codeOf(() => deliver({ skill: skillText({ frontmatter: alias }) }))).toBe(
      'SKILL_FRONTMATTER_INVALID'
    );
    expect(codeOf(() => deliver({ skill: skillText({ frontmatter: MINIMAL, body: '\n' }) }))).toBe(
      'SKILL_FRONTMATTER_INVALID'
    );
  });

  test('normalizes CRLF so the hash does not depend on line endings', () => {
    const lf = skillText({ frontmatter: MINIMAL });
    expect(deliver({ skill: lf.replace(/\n/g, '\r\n') }).contentHash).toBe(
      deliver({ skill: lf }).contentHash
    );
  });
});

describe('skills delivery contract — files, sizes and hashes', () => {
  test('accepts only references/<name>.md', () => {
    for (const filePath of ['scripts/run.py', 'assets/a.png', 'references/sub/x.md', '../x.md']) {
      expect(codeOf(() => deliver({ references: { [filePath]: 'x' } }))).toBe(
        'SKILL_UNSUPPORTED_FILE'
      );
    }
  });

  test('enforces size limits with 413', () => {
    const big = skillText({ frontmatter: MINIMAL, body: `\n${'x'.repeat(LIMITS.skillBytes)}\n` });
    expect(codeOf(() => deliver({ skill: big }))).toBe('SKILL_TOO_LARGE');
    const many = Object.fromEntries(
      Array.from({ length: LIMITS.referenceCount + 1 }, (_, i) => [`references/r${i}.md`, 'x'])
    );
    expect(codeOf(() => deliver({ references: many }))).toBe('SKILL_TOO_LARGE');
  });

  test('warns on a body over 500 lines', () => {
    const body = `\n${Array.from({ length: 501 }, (_, i) => `line ${i}`).join('\n')}\n`;
    const result = deliver({ skill: skillText({ frontmatter: MINIMAL, body }) });
    expect(result.warnings.map((w) => w.code)).toContain('SKILL_BODY_LONG');
  });

  test('content hash follows contract 3.2 and is independent of reference order', () => {
    const skill = skillText({ frontmatter: MINIMAL });
    const refs = [
      { path: 'references/b.md', text: 'B' },
      { path: 'references/a.md', text: 'A' },
    ];
    const crypto = require('node:crypto');
    const expected = `sha256:${crypto
      .createHash('sha256')
      .update(`SKILL.md\0${skill}\0references/a.md\0A\0references/b.md\0B\0`)
      .digest('hex')}`;
    expect(computeContentHash(skill, refs)).toBe(expected);
    expect(computeContentHash(skill, [...refs].reverse())).toBe(expected);
    expect(
      deliver({ references: { 'references/b.md': 'B', 'references/a.md': 'A' } }).contentHash
    ).toBe(expected);
  });

  test('rejects a contentHash that does not match', () => {
    expect(codeOf(() => deliver({ contentHash: `sha256:${'0'.repeat(64)}` }))).toBe(
      'SKILL_HASH_MISMATCH'
    );
    const ok = deliver();
    expect(deliver({ contentHash: ok.contentHash }).contentHash).toBe(ok.contentHash);
  });

  test('header hash uses canonical JSON of the signed fields', () => {
    const header = { name: 'a', description: 'd', metadata: { version: '1', b: 'x' } };
    expect(canonicalJson({ b: 1, a: { d: 2, c: [1, { f: 1, e: 2 }] } })).toBe(
      '{"a":{"c":[1,{"e":2,"f":1}],"d":2},"b":1}'
    );
    expect(computeHeaderHash(header)).toBe(
      computeHeaderHash({ metadata: { b: 'x', version: '1' }, description: 'd', name: 'a' })
    );
    expect(computeHeaderHash(header)).not.toBe(
      computeHeaderHash({ ...header, description: 'other' })
    );
  });
});

describe('skills delivery contract — credentials', () => {
  test.each([
    ['private key', '-----BEGIN RSA PRIVATE KEY-----'],
    ['bearer token', 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345'],
    ['url credentials', 'Connect to https://admin:hunter22@example.org/db'],
    ['secret assignment', 'password: Sup3rS3cret!'],
    ['cet token', 'use ck_0123456789abcdefABCDEF'],
  ])('rejects a skill containing a %s and does not echo it', (_label, line) => {
    let error;
    try {
      deliver({ skill: skillText({ frontmatter: MINIMAL, body: `\n## Setup\n\n${line}\n` }) });
    } catch (caught) {
      error = caught;
    }
    expect(error?.type).toBe('SKILL_SECRET_DETECTED');
    expect(error.message).toMatch(/SKILL\.md line \d+/);
    expect(error.message).not.toContain(line.split(' ').pop());
  });

  test('prose about passwords and placeholders passes', () => {
    const prose = [
      'Reset the customer portal password via the self-service page.',
      'The token is sent by mail; never write it into the case.',
      'password: <from the vault>',
      'api_key: ${API_KEY}',
      'password: ********',
    ].join('\n');
    expect(scanCredentialValues(prose)).toEqual([]);
  });

  test('scans references and builder provenance too', () => {
    expect(
      codeOf(() => deliver({ references: { 'references/a.md': 'secret = abcdef123456' } }))
    ).toBe('SKILL_SECRET_DETECTED');
    expect(codeOf(() => deliver({ builder: { approvalRef: 'Bearer abcdefghijklmnop1234' } }))).toBe(
      'SKILL_SECRET_DETECTED'
    );
    expect(deliver({ builder: { release: 'builder-1.4.0' } }).builder).toEqual({
      release: 'builder-1.4.0',
    });
  });
});
