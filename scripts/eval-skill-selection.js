#!/usr/bin/env node
'use strict';

/**
 * Live evaluation of skill selection with the configured embedding provider (#179).
 *
 *   node scripts/eval-skill-selection.js [--env /path/to/.env] [--json]
 *
 * Embeds the synthetic catalog and questions of tests/fixtures/skills/selection-eval.json through
 * src/llm-client.js (a few hundred tokens), then reports hit@1/hit@3, the top score of related
 * and unrelated questions (to calibrate WORKBENCH_SKILL_MIN_SCORE / _DIRECT_SCORE), cross-tenant
 * leaks and timing. Without embeddings it reports the lexical level.
 */

const path = require('node:path');

const args = process.argv.slice(2);
const envIndex = args.indexOf('--env');
if (envIndex !== -1 && args[envIndex + 1]) {
  require('dotenv').config({ path: path.resolve(args[envIndex + 1]) });
}

const fixture = require('../tests/fixtures/skills/selection-eval.json');
const { evaluateSelection } = require('../src/skills/skill-eval');
const llm = require('../src/llm-client');

function stats(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return {
    min: sorted[0],
    p50: pick(0.5),
    max: sorted[sorted.length - 1],
  };
}

async function main() {
  let model = 'none';
  try {
    const config = llm.embeddingConfiguration();
    model = `${config.provider}/${config.model}`;
  } catch {
    model = 'none';
  }
  const started = Date.now();
  const report = await evaluateSelection({
    skills: fixture.skills,
    cases: fixture.cases,
    indexOptions: { embed: (texts) => llm.embeddings(texts), embeddingModel: () => model },
    offerScore: Number(process.env.WORKBENCH_SKILL_MIN_SCORE || 0.65),
  });
  const topRelated = report.results.filter((r) => r.expected).map((r) => r.top[0]?.score ?? 0);
  const topUnrelated = report.results.filter((r) => !r.expected).map((r) => r.top[0]?.score ?? 0);
  const secondGap = report.results
    .filter((r) => r.expected && r.rank === 1 && r.top[1])
    .map((r) => Math.round((r.top[0].score - r.top[1].score) * 1000) / 1000);
  const summary = {
    embeddingModel: model,
    mode: report.mode,
    cases: report.cases,
    hitAt1: Math.round(report.hitAt1 * 100) / 100,
    hitAt3: Math.round(report.hitAt3 * 100) / 100,
    unrelatedWithOffer: `${report.unrelatedWithOffer}/${report.unrelated}`,
    leaks: report.leaks,
    topScoreRelated: stats(topRelated),
    topScoreUnrelated: stats(topUnrelated),
    gapToSecondWhenFirst: stats(secondGap),
    searchMsMax: report.msMax,
    totalMs: Date.now() - started,
  };
  if (args.includes('--json')) {
    console.log(JSON.stringify({ summary, results: report.results }, null, 2));
  } else {
    console.log(JSON.stringify(summary, null, 2));
    for (const r of report.results) {
      const top = r.top.map((t) => `${t.name}:${t.score}`).join(', ');
      console.log(`${r.rank ?? '-'}\t${r.expected ?? '(unrelated)'}\t${top}`);
    }
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
