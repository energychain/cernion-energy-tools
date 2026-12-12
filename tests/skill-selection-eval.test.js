'use strict';

const fixture = require('./fixtures/skills/selection-eval.json');
const { evaluateSelection } = require('../src/skills/skill-eval');

// Selection quality on a synthetic catalog (#179). The thresholds are documented in the fixture
// and in docs/skills/contract.md; a regression below them fails the build. Live numbers with the
// configured embedding provider: scripts/eval-skill-selection.js.
describe('skill selection evaluation', () => {
  test('lexical level (open-source baseline without embeddings)', async () => {
    const report = await evaluateSelection({ skills: fixture.skills, cases: fixture.cases });
    expect(report.mode).toBe('lexical');
    expect(report.leaks).toBe(fixture.thresholds.lexical.leaks);
    expect(report.hitAt3).toBeGreaterThanOrEqual(fixture.thresholds.lexical.hitAt3);
    // Function words must not make an unrelated question look related.
    expect(report.unrelatedWithOffer).toBe(fixture.thresholds.lexical.unrelatedWithOffer);
  });

  test('memory level with a deterministic embedding stand-in', async () => {
    const DIM = 128;
    const embed = async (texts) =>
      texts.map((text) => {
        const vector = new Array(DIM).fill(0);
        for (const token of String(text)
          .toLowerCase()
          .match(/[\p{L}\p{N}]+/gu) || []) {
          if (token.length < 4) continue;
          // Prefix trigrams make inflected German forms land close together.
          const stem = token.slice(0, 6);
          let h = 7;
          for (const ch of stem) h = (h * 31 + ch.codePointAt(0)) % DIM;
          vector[h] += 1;
        }
        return vector;
      });
    const report = await evaluateSelection({
      skills: fixture.skills,
      cases: fixture.cases,
      indexOptions: { embed, embeddingModel: () => 'stand-in' },
    });
    expect(report.mode).toBe('memory');
    expect(report.leaks).toBe(fixture.thresholds.memory.leaks);
    expect(report.hitAt3).toBeGreaterThanOrEqual(fixture.thresholds.memory.hitAt3);
  });

  test('a tenant only ever sees its own tenant skills', async () => {
    const report = await evaluateSelection({ skills: fixture.skills, cases: fixture.cases, k: 10 });
    expect(report.leaks).toBe(0);
    const tenantA = report.results.find((r) => r.expected === 'tenant-a-meter-photo-first');
    expect(tenantA.rank).not.toBeNull();
  });
});
