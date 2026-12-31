'use strict';

// Diagnosis status of a guided screen session (package "Führung", F3): check points in the case
// state, asked for only when a turn shows a screen or the case already holds check points.
const caseState = require('../src/case-state');
const { answerProviderSchema, toFacadeSchema } = require('../src/workbench-understanding');

const providerSchema = (schema) => toFacadeSchema(answerProviderSchema(schema));

function size(schema) {
  let properties = 0;
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (node.properties) properties += Object.keys(node.properties).length;
    Object.values(node).forEach(walk);
  };
  walk(schema);
  return { properties, bytes: JSON.stringify(schema).length };
}

const llmReturning = (delta) => ({ generateStructured: jest.fn().mockResolvedValue(delta) });
const screenTurn = { message: 'Hier die Ansicht', screenShown: true };

describe('case state check points', () => {
  it('keeps the exact update schema for a turn without a screen and without check points', () => {
    expect(caseState.updateSchema([])).toBe(caseState.updateSchema([], { checks: false }));
    expect(caseState.updateSchema([]).properties.checkUpdates).toBeUndefined();
    const withChecks = caseState.updateSchema([], { checks: true });
    expect(withChecks.properties.checkUpdates).toBeDefined();
    expect(withChecks.required).toContain('checkUpdates');
  });

  it('stays in the reduced provider grammar and below the size the provider serves', () => {
    const schema = providerSchema(caseState.updateSchema([{}], { checks: true }));
    expect(JSON.stringify(schema)).not.toMatch(/additionalProperties/);
    // The understanding schema of 214 properties and 18300 bytes is served by the provider
    // (tests/workbench-understanding-schema-budget.test.js); the update schema stays below it.
    const current = size(schema);
    expect(current.properties).toBeLessThanOrEqual(214);
    expect(current.bytes).toBeLessThanOrEqual(18300);
  });

  it('asks for check points only on a screen turn or when the case holds some', async () => {
    const plain = llmReturning({});
    await caseState.updateCaseState(null, { message: 'Frage ohne Bild' }, { llm: plain });
    expect(plain.generateStructured.mock.calls[0][0].properties.checkUpdates).toBeUndefined();
    expect(plain.generateStructured.mock.calls[0][1]).not.toMatch(/checkUpdates/);

    const screen = llmReturning({});
    await caseState.updateCaseState(null, screenTurn, { llm: screen });
    expect(screen.generateStructured.mock.calls[0][0].properties.checkUpdates).toBeDefined();
    expect(screen.generateStructured.mock.calls[0][1]).toMatch(/checkUpdates/);
  });

  it('sets ok or failed only with evidence and opens new points only on a screen turn', async () => {
    const delta = {
      evidence: [
        { ref: 'n1', kind: 'source_observed', source: 'Bildschirm', content: '0 Treffer' },
      ],
      checkUpdates: [
        { label: 'Suche liefert Treffer', status: 'failed', evidenceRefs: ['n1'], reason: '0' },
        { label: 'Filter geprüft', status: 'ok', evidenceRefs: [], reason: 'ohne Beleg' },
      ],
    };
    const state = await caseState.updateCaseState(null, screenTurn, { llm: llmReturning(delta) });
    expect(state.checks.map(({ id, label, status }) => ({ id, label, status }))).toEqual([
      { id: 'C1', label: 'Suche liefert Treffer', status: 'failed' },
      { id: 'C2', label: 'Filter geprüft', status: 'open' },
    ]);
    expect(state.violations).toContainEqual(
      expect.objectContaining({ rule: 'check_without_evidence', to: 'ok' })
    );

    // Without a screen no new point enters; an existing one goes on with its evidence.
    const later = await caseState.updateCaseState(
      state,
      { message: 'Ich habe den Filter entfernt' },
      {
        llm: llmReturning({
          evidence: [
            { ref: 'n1', kind: 'user_reported', source: 'Nachricht der Person', content: 'ohne' },
          ],
          checkUpdates: [
            {
              checkId: 'C2',
              label: 'Filter geprüft',
              status: 'ok',
              evidenceRefs: ['n1'],
              reason: '',
            },
            { label: 'Neuer Punkt', status: 'open', evidenceRefs: [], reason: '' },
          ],
        }),
      }
    );
    expect(later.checks).toHaveLength(2);
    expect(later.checks[1]).toMatchObject({ id: 'C2', status: 'ok' });
    expect(later.checks[1].history.map((row) => row.to)).toEqual(['open', 'ok']);
  });

  it('shows the status in the answer view with the points changed in this turn', async () => {
    const state = await caseState.updateCaseState(null, screenTurn, {
      llm: llmReturning({
        evidence: [{ ref: 'n1', kind: 'source_observed', source: 'Bildschirm', content: 'da' }],
        checkUpdates: [{ label: 'Objekt da', status: 'ok', evidenceRefs: ['n1'], reason: '' }],
      }),
    });
    const view = caseState.caseStateView(state);
    expect(view.checks).toEqual([
      { id: 'C1', label: 'Objekt da', status: 'ok', changedThisTurn: true },
    ]);
    expect(caseState.caseViewRules(view).join(' ')).toMatch(/Diagnosestand/);
    expect(caseState.caseViewRules(caseState.caseStateView(null)).join(' ')).not.toMatch(
      /Diagnosestand/
    );
    // An old state without the field loads with an empty list.
    const { checks: _checks, ...old } = state;
    expect(caseState.normalizeCaseState(old).checks).toEqual([]);
  });
});
