'use strict';

const {
  selectTurnSkills,
  applyOverrides,
  attributionNote,
  withoutSkillNames,
  promptView,
  skillEvidence,
  turnDomains,
  SKILL_RULES,
} = require('../src/workbench-skills');

// Skill selection per chat turn (#176). Synthetic skills; the index, store and model are stubs.
const summary = (scope, name, extra = {}) => ({
  scope,
  tenantId: scope === 'tenant' ? 'tenant-a' : null,
  name,
  version: extra.version || 1,
  description: extra.description || `Synthetic procedure ${name}.`,
  overrides: extra.overrides || null,
  domains: [],
});
const full = (skill) => ({
  ...skill,
  skill: `---\nname: ${skill.name}\n---\n\n## Procedure\n\n1. Step of ${skill.name}.\n`,
  references: [{ path: 'references/table.md', text: '| a | b |' }],
  validFrom: '2026-01-01',
});

function stubCtx({ search, visible, missingService = false }) {
  const calls = [];
  return {
    calls,
    broker: { logger: { warn: jest.fn() } },
    async call(action, params) {
      calls.push({ action, params });
      if (missingService)
        throw Object.assign(new Error('not found'), { name: 'ServiceNotFoundError' });
      if (action === 'skill-index.search') return search;
      if (action === 'skills.visibleFor') return visible;
      if (action === 'skills.forUse') {
        const hit = visible.find((s) => s.scope === params.scope && s.name === params.name);
        if (hit?.scope === 'tenant' && params.forTenantId !== hit.tenantId) return null;
        return hit ? full(hit) : null;
      }
      throw new Error(`unexpected ${action}`);
    },
  };
}
const llmPicking = (names) => ({
  generateStructured: jest.fn(async () => ({
    selected: names.map((name) => ({ name, reason: 'fits' })),
  })),
});
const NO_LLM = {
  generateStructured: jest.fn(async () => {
    throw new Error('model must not be called');
  }),
};

const A = summary('global', 'demo-a');
const B = summary('global', 'demo-b');
const T = summary('tenant', 'demo-tenant', { overrides: 'demo-a' });
const R = summary('registry', 'demo-registry');

describe('skill selection in a turn', () => {
  test('a clearly best candidate is loaded without a model call', async () => {
    const ctx = stubCtx({
      search: {
        mode: 'memory',
        candidates: [
          { ...A, score: 0.9 },
          { ...B, score: 0.6 },
        ],
      },
      visible: [A, B],
    });
    const result = await selectTurnSkills({
      ctx,
      meta: {},
      tenantId: 'tenant-a',
      message: 'Synthetic question',
      llm: NO_LLM,
    });
    expect(result.active).toEqual([
      { scope: 'global', tenantId: null, name: 'demo-a', version: 1 },
    ]);
    expect(result.newlyActivated).toHaveLength(1);
    expect(result.trace).toMatchObject({
      source: 'skills',
      status: 'available',
      decidedBy: 'score',
    });
    expect(result.skills[0]).toMatchObject({
      name: 'demo-a',
      title: 'Skill demo-a v1',
      origin: 'global',
      validFrom: '2026-01-01',
      sections: ['Procedure', 'references/table.md'],
    });
    // The sections are citable evidence: general knowledge for a global skill.
    expect(result.evidence).toEqual([
      expect.objectContaining({
        source: 'Skill demo-a v1',
        value: '1. Step of demo-a.',
        retrievalSource: 'skills',
        metadata: expect.objectContaining({ sectionTitle: 'Procedure', skillScope: 'global' }),
      }),
      expect.objectContaining({
        value: '| a | b |',
        metadata: expect.objectContaining({ sectionTitle: 'references/table.md' }),
      }),
    ]);
  });

  test('otherwise the model picks from name and description; below the minimum nothing is offered', async () => {
    const llm = llmPicking(['demo-b']);
    const ctx = stubCtx({
      search: {
        mode: 'memory',
        candidates: [
          { ...A, score: 0.7 },
          { ...B, score: 0.65 },
          { ...R, score: 0.2 },
        ],
      },
      visible: [A, B, R],
    });
    const result = await selectTurnSkills({
      ctx,
      meta: {},
      tenantId: 'tenant-a',
      message: 'Synthetic question',
      llm,
    });
    expect(result.active.map((s) => s.name)).toEqual(['demo-b']);
    expect(result.trace.decidedBy).toBe('model');
    const [, prompt, options] = llm.generateStructured.mock.calls[0];
    expect(JSON.parse(prompt).candidates.map((c) => c.name)).toEqual(['demo-a', 'demo-b']);
    expect(options).toMatchObject({ phase: 'skill_selection', tenantId: 'tenant-a' });
  });

  test('lexical ranking always lets the model decide; the model may choose none', async () => {
    const llm = llmPicking([]);
    const ctx = stubCtx({
      search: { mode: 'lexical', candidates: [{ ...A, score: 1 }] },
      visible: [A],
    });
    const result = await selectTurnSkills({ ctx, meta: {}, tenantId: 't', message: 'x', llm });
    expect(llm.generateStructured).toHaveBeenCalled();
    expect(result.skills).toEqual([]);
    expect(result.trace.status).toBe('missing');
  });

  test('an active skill stays while the subject continues and is not counted again', async () => {
    const ctx = stubCtx({ search: { mode: 'memory', candidates: [] }, visible: [A, B] });
    const previous = {
      activeSkills: [{ scope: 'global', tenantId: null, name: 'demo-a', version: 1 }],
    };
    const kept = await selectTurnSkills({
      ctx,
      meta: {},
      tenantId: 't',
      message: 'And the next step?',
      situation: { followupKind: 'next_step' },
      previous,
      llm: NO_LLM,
    });
    expect(kept.active.map((s) => s.name)).toEqual(['demo-a']);
    expect(kept.newlyActivated).toEqual([]);
    expect(kept.trace.kept).toBe(1);

    const dropped = await selectTurnSkills({
      ctx,
      meta: {},
      tenantId: 't',
      message: 'Something else entirely',
      situation: { followupKind: 'none' },
      previous,
      llm: NO_LLM,
    });
    expect(dropped.active).toEqual([]);
  });

  // K9 (practice test): a loose pick of the first turn must not stay for the whole case.
  test('a carried skill the search returns again is chosen anew; the model can drop it', async () => {
    const llm = llmPicking(['demo-b']);
    const ctx = stubCtx({
      search: {
        mode: 'memory',
        candidates: [
          { ...B, score: 0.8 },
          { ...A, score: 0.7 },
        ],
      },
      visible: [A, B],
    });
    const result = await selectTurnSkills({
      ctx,
      meta: {},
      tenantId: 't',
      message: 'What do I answer?',
      situation: { followupKind: 'next_step', concern: 'Synthetic case' },
      previous: {
        activeSkills: [
          { scope: 'global', tenantId: null, name: 'demo-a', version: 1 },
          { scope: 'global', tenantId: null, name: 'demo-b', version: 1 },
        ],
      },
      llm,
    });
    expect(result.active.map((s) => s.name)).toEqual(['demo-b']);
    expect(result.newlyActivated).toEqual([]);
    expect(result.trace.decidedBy).toBe('model_recheck');
    const [, prompt] = llm.generateStructured.mock.calls[0];
    expect(JSON.parse(prompt).candidates.map((c) => c.name)).toEqual(['demo-b', 'demo-a']);
  });

  test('if the re-check fails, the carried skills stay', async () => {
    const llm = { generateStructured: jest.fn().mockRejectedValue(new Error('timeout')) };
    const ctx = stubCtx({
      search: { mode: 'memory', candidates: [{ ...A, score: 0.7 }] },
      visible: [A],
    });
    const result = await selectTurnSkills({
      ctx,
      meta: {},
      tenantId: 't',
      message: 'next',
      situation: { followupKind: 'next_step' },
      previous: { activeSkills: [{ scope: 'global', tenantId: null, name: 'demo-a', version: 1 }] },
      llm,
    });
    expect(result.active.map((s) => s.name)).toEqual(['demo-a']);
    expect(result.newlyActivated).toEqual([]);
  });

  test('a retired or no longer visible skill does not stay active', async () => {
    const ctx = stubCtx({ search: { mode: 'memory', candidates: [] }, visible: [B] });
    const result = await selectTurnSkills({
      ctx,
      meta: {},
      tenantId: 't',
      message: 'next',
      situation: { followupKind: 'next_step' },
      previous: { activeSkills: [{ scope: 'global', name: 'demo-a', version: 1 }] },
      llm: NO_LLM,
    });
    expect(result.active).toEqual([]);
  });

  test('a tenant override replaces the global skill it names', async () => {
    expect(
      applyOverrides(
        [
          { ...A, score: 0.9 },
          { ...B, score: 0.5 },
        ],
        [A, B, T]
      )
    ).toEqual([
      { ...T, score: 0.9 },
      { ...B, score: 0.5 },
    ]);
    const ctx = stubCtx({
      search: { mode: 'memory', candidates: [{ ...A, score: 0.95 }] },
      visible: [A, T],
    });
    const result = await selectTurnSkills({
      ctx,
      meta: {},
      tenantId: 'tenant-a',
      message: 'x',
      llm: NO_LLM,
    });
    expect(result.active).toEqual([
      { scope: 'tenant', tenantId: 'tenant-a', name: 'demo-tenant', version: 1 },
    ]);
  });

  test('no skills service, no skills, switched off, or a failing model: the turn goes on without', async () => {
    const missing = await selectTurnSkills({
      ctx: stubCtx({ missingService: true }),
      meta: {},
      tenantId: 't',
      message: 'x',
    });
    expect(missing.trace.status).toBe('skipped');
    const none = await selectTurnSkills({
      ctx: stubCtx({ search: { mode: 'none', candidates: [] }, visible: [] }),
      meta: {},
      tenantId: 't',
      message: 'x',
    });
    expect(none.trace.status).toBe('missing');
    const off = await selectTurnSkills({
      ctx: stubCtx({ search: {}, visible: [] }),
      meta: {},
      tenantId: 't',
      message: 'x',
      env: { WORKBENCH_SKILLS: 'off' },
    });
    expect(off.trace.status).toBe('skipped');
    const failing = await selectTurnSkills({
      ctx: stubCtx({
        search: { mode: 'memory', candidates: [{ ...A, score: 0.7 }] },
        visible: [A],
      }),
      meta: {},
      tenantId: 't',
      message: 'x',
      llm: { generateStructured: jest.fn().mockRejectedValue(new Error('timeout')) },
    });
    expect(failing.skills).toEqual([]);
    expect(failing.trace.decidedBy).toBe('model_failed');
  });
});

describe('skill presentation', () => {
  test('the answer sees name, origin and sections; the sections are citable evidence', () => {
    const view = promptView(full(R));
    expect(view).toMatchObject({
      name: 'demo-registry',
      title: 'Skill demo-registry v1',
      origin: 'registry',
      originLabel: 'STROMDAO Skill',
      sections: ['Procedure', 'references/table.md'],
    });
    expect(SKILL_RULES.join(' ')).toContain('kein Beleg');
    const { evidenceClass, citableSource } = require('../src/workbench-answer-evidence');
    const [registryHit] = skillEvidence([full(R)]);
    const [tenantHit] = skillEvidence([full(T)]);
    expect(evidenceClass(registryHit)).toBe('Unternehmenswissen');
    expect(evidenceClass(tenantHit)).toBe('Unternehmenswissen');
    expect(citableSource(registryHit)).toBe(true);
    expect(citableSource(tenantHit)).toBe(true);
  });

  // User decision 19.12.: skills are named only in the attribution, never in the answer text.
  test('the attribution names every used skill once', () => {
    const skills = [promptView(full(A)), promptView(full(R))];
    expect(attributionNote(skills)).toBe(
      `Genutzte Skills: demo-a v1 (${promptView(full(A)).originLabel}); demo-registry v1 (STROMDAO Skill)`
    );
    expect(attributionNote([])).toBe('');
  });

  test('skill identifiers in the answer text give way to a neutral reference', () => {
    const skills = [promptView(full(A)), promptView(full(R))];
    expect(withoutSkillNames('Nach Skill demo-a v1 liegt die Prüfung beim Team.', skills)).toBe(
      'Nach der hinterlegten Vorgehensbeschreibung liegt die Prüfung beim Team.'
    );
    expect(
      withoutSkillNames('Die Rollen folgen Skill demo-a v1 und demo-registry v1 weiter.', skills)
    ).toBe('Die Rollen folgen der hinterlegten Vorgehensbeschreibung weiter.');
    expect(
      withoutSkillNames('Freigabe durch das Team (nach Skill demo-registry v1).', skills)
    ).toBe('Freigabe durch das Team.');
    expect(
      withoutSkillNames('Text.\n\nGenutzter Skill: demo-a v1 (Skill dieser Instanz)', skills)
    ).toBe('Text.');
    // Other versions, other names and plain words stay.
    expect(withoutSkillNames('Skill demo-a v12 und demo-b v1 bleiben.', skills)).toBe(
      'Skill demo-a v12 und demo-b v1 bleiben.'
    );
    expect(withoutSkillNames('Text ohne Skill.', [])).toBe('Text ohne Skill.');
  });

  test('turn domains map to runtime Domain Pack ids', () => {
    expect(turnDomains({ primaryDomain: 'market-communication' })).toContain('mako');
    expect(turnDomains({})).toEqual([]);
  });
});
