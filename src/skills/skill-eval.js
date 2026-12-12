'use strict';

/**
 * Evaluation of skill selection (issue #179): runs labelled questions against a skill index and
 * reports how often the expected skill is among the top k, how often an unrelated question
 * still gets a candidate above a score, whether any foreign tenant skill appears, and timing.
 */

const { createSkillIndex } = require('./skill-index');

const skillKey = (skill) =>
  skill.scope === 'tenant'
    ? `tenant/${skill.tenantId}/${skill.name}`
    : `${skill.scope}/${skill.name}`;

function asIndexSkill(skill) {
  return {
    scope: skill.scope,
    tenantId: skill.tenantId || null,
    name: skill.name,
    version: 1,
    description: skill.description,
    domains: skill.domains || [],
    overrides: skill.overrides || null,
    skill: `---\nname: ${skill.name}\n---\n\n## Procedure\n\n${skill.description}\n`,
  };
}

/**
 * @param {object} input
 * @param {object[]} input.skills   synthetic catalog
 * @param {object[]} input.cases    { tenantId, query, expected: name|null }
 * @param {object} [input.index]    prepared index; otherwise one is built from `indexOptions`
 * @param {number} [input.k]
 * @param {number} [input.offerScore]  score from which a candidate would be offered (vector modes)
 */
async function evaluateSelection({
  skills,
  cases,
  index = null,
  indexOptions = {},
  k = 3,
  offerScore = 0.65,
}) {
  const idx = index || createSkillIndex({ logger: {}, ...indexOptions });
  await idx.rebuild(skills.map(asIndexSkill));
  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  const results = await Promise.all(
    cases.map(async (item) => {
      const started = Date.now();
      const { mode, candidates } = await idx.search({
        text: item.query,
        tenantId: item.tenantId,
        limit: k,
      });
      const ms = Date.now() - started;
      const leaks = candidates.filter(
        (c) => c.scope === 'tenant' && c.tenantId !== item.tenantId
      ).length;
      const expected = item.expected ? byName.get(item.expected) : null;
      const rank = expected ? candidates.findIndex((c) => c.id === skillKey(expected)) : -1;
      const offered = candidates.filter((c) => mode === 'lexical' || c.score >= offerScore);
      return {
        query: item.query,
        tenantId: item.tenantId,
        expected: item.expected,
        mode,
        rank: rank === -1 ? null : rank + 1,
        top: candidates.slice(0, k).map((c) => ({ name: c.name, score: c.score })),
        offeredForUnrelated: item.expected ? 0 : offered.length,
        leaks,
        ms,
      };
    })
  );
  const related = results.filter((r) => r.expected);
  const unrelated = results.filter((r) => !r.expected);
  return {
    mode: results[0]?.mode || 'none',
    cases: results.length,
    hitAt1: related.filter((r) => r.rank === 1).length / (related.length || 1),
    hitAt3: related.filter((r) => r.rank && r.rank <= 3).length / (related.length || 1),
    unrelatedWithOffer: unrelated.filter((r) => r.offeredForUnrelated > 0).length,
    unrelated: unrelated.length,
    leaks: results.reduce((sum, r) => sum + r.leaks, 0),
    msMax: Math.max(0, ...results.map((r) => r.ms)),
    results,
  };
}

module.exports = { evaluateSelection, asIndexSkill };
