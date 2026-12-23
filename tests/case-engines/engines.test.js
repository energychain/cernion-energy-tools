'use strict';

// The generic engines know nothing about a subject; these tests use a neutral made-up case type
// (an "order" with items and a delivery date) to show that.
const {
  evaluateCondition,
  deriveValues,
  renderTemplate,
  assertCondition,
} = require('../../src/case-engines/conditions');
const { evaluateChecklist } = require('../../src/case-engines/checklist');
const { evaluateRules } = require('../../src/case-engines/rules');
const { evaluateHandover, handoverNote } = require('../../src/case-engines/handover');

const casetype = {
  typesFact: 'kinds',
  plannedDateFact: 'deliveryDate',
  items: [
    { id: 'kind', order: 1, anchor: true, label: 'Kind', done: { nonEmpty: 'kinds' } },
    { id: 'amount', order: 2, label: 'Amount', appliesTo: ['goods'], done: { known: 'amount' } },
    {
      id: 'approval',
      order: 3,
      label: 'Approval',
      appliesTo: 'always',
      mandatory: false,
      done: { isTrue: 'approved' },
    },
  ],
  noteFacts: [{ label: 'Amount', fact: 'amount', unit: 'EUR' }],
};

describe('conditions', () => {
  it('evaluates the operators', () => {
    const scope = { a: 5, b: null, list: ['x'], d: '2027-01-01', $params: { limit: 4 } };
    expect(evaluateCondition({ gt: ['a', { param: 'limit' }] }, scope)).toBe(true);
    expect(evaluateCondition({ lte: ['b', 10] }, scope)).toBe(false);
    expect(evaluateCondition({ known: 'b' }, scope)).toBe(false);
    expect(evaluateCondition({ includes: ['list', 'x'] }, scope)).toBe(true);
    expect(evaluateCondition({ includesAny: ['list', ['y', 'x']] }, scope)).toBe(true);
    expect(evaluateCondition({ dateGte: ['d', '2026-12-31'] }, scope)).toBe(true);
    expect(evaluateCondition({ not: { isDate: 'a' } }, scope)).toBe(true);
    expect(evaluateCondition({ all: [] }, scope)).toBe(true);
    expect(evaluateCondition('always', scope)).toBe(true);
    expect(
      evaluateCondition({ some: ['items', { eq: ['kind', 'z'] }] }, { items: [{ kind: 'z' }] })
    ).toBe(true);
    expect(evaluateCondition({ finding: 'r1' }, { $findings: [{ ruleId: 'r1' }] })).toBe(true);
  });

  it('rejects unknown operators', () => {
    expect(() => evaluateCondition({ bigger: ['a', 1] }, {})).toThrow(/Invalid condition/);
    expect(() => assertCondition({ all: [{ known: 'a' }, { nope: 1 }] }, 'x')).toThrow(
      /unknown operator/
    );
    expect(() => assertCondition({ gt: 'a' }, 'x')).toThrow(/needs \[path, value\]/);
  });

  it('derives values in order and renders templates', () => {
    const derived = deriveValues(
      [
        { id: 'top', max: ['a', 'b'] },
        { id: 'big', when: { gt: ['top', 3] } },
      ],
      { a: 2, b: 5 }
    );
    expect(derived).toEqual({ top: 5, big: true });
    expect(renderTemplate('{{top}} / {{missing}}!', derived)).toBe('5 / !');
  });
});

describe('checklist engine', () => {
  it('shows only the anchor item while the case type is unknown', () => {
    expect(evaluateChecklist(casetype, {}).items.map((i) => i.id)).toEqual(['kind']);
  });

  it('applies items by case type and adds tenant items', () => {
    const result = evaluateChecklist(
      casetype,
      { kinds: ['goods'], extra: { sw_form: true } },
      { extensions: { extraChecklist: [{ id: 'form', label: 'Form' }] } }
    );
    expect(result.items.map((i) => i.id)).toEqual(['kind', 'amount', 'approval', 'sw_form']);
    expect(result.done.map((i) => i.id)).toEqual(['kind', 'sw_form']);
    expect(result.mandatoryOpen).toBe(1);
    expect(result.complete).toBe(false);
  });
});

describe('rule engine', () => {
  const rules = [
    {
      id: 'deliver',
      kind: 'frist',
      title: 'Delivery',
      basis: 'Contract § 1',
      when: { isDate: 'ordered' },
      variants: [
        { when: { gt: ['amount', 100] }, due: { from: 'ordered', days: 30 }, message: 'Large' },
        { due: { from: 'ordered', months: 1 }, start: 'ordered', message: 'Small {{amount}}' },
      ],
    },
    {
      id: 'flags',
      kind: 'hinweis',
      title: 'Flags',
      basis: 'b',
      collect: [
        { when: { isTrue: 'fragile' }, text: 'fragile' },
        { when: { isTrue: 'cold' }, text: 'cold' },
      ],
      variants: [{ severity: 'warnung', message: 'Handle: {{$collected}}' }],
    },
  ];

  it('picks the first matching variant and grades the deadline', () => {
    const [small] = evaluateRules(
      rules,
      casetype,
      { ordered: '2027-01-01', amount: 50 },
      {
        today: '2027-01-25',
      }
    );
    expect(small).toMatchObject({
      ruleId: 'deliver',
      dueDate: '2027-02-01',
      startDate: '2027-01-01',
      severity: 'warnung',
      review: 'entwurf',
      message: 'Small 50',
    });
    const [large] = evaluateRules(
      rules,
      casetype,
      { ordered: '2027-01-01', amount: 500 },
      {
        today: '2027-03-01',
      }
    );
    expect(large).toMatchObject({ dueDate: '2027-01-31', severity: 'kritisch' });
  });

  it('collects texts and skips a rule with nothing collected', () => {
    expect(evaluateRules(rules, casetype, {}, { today: '2027-01-01' })).toEqual([]);
    const [flags] = evaluateRules(rules, casetype, { fragile: true, cold: true });
    expect(flags.message).toBe('Handle: fragile, cold');
  });

  it('reports tenant dated rules with cut-off warnings', () => {
    const findings = evaluateRules(
      [],
      casetype,
      { kinds: ['goods'], deliveryDate: '2027-03-01' },
      {
        today: '2026-12-22',
        extensions: { rules: [{ id: 'new', text: 'New rule.', validFrom: '2027-01-01' }] },
      }
    );
    expect(findings).toEqual([
      expect.objectContaining({
        ruleId: 'sw_new',
        kind: 'tenant',
        severity: 'warnung',
        basis: 'Unterlagen des Mandanten',
        message: expect.stringMatching(/gilt ab 2027-01-01/),
      }),
    ]);
  });
});

describe('handover engine', () => {
  const handover = {
    roles: { lead: 'Team lead' },
    triggers: [
      {
        id: 'too_big',
        role: 'lead',
        when: { gt: ['amount', { param: 'limit' }] },
        reason: 'Amount {{amount}} over {{$params.limit}}',
      },
      { id: 'after_rule', role: 'lead', when: { finding: 'deliver' }, reason: 'Rule fired' },
    ],
  };

  it('evaluates triggers with tenant role names and writes the note', () => {
    const facts = { kinds: ['goods'], amount: 200 };
    const handovers = evaluateHandover(handover, facts, [{ ruleId: 'deliver' }], {
      scope: { $params: { limit: 100 } },
      extensions: { roles: { lead: 'Leitung' } },
    });
    expect(handovers).toEqual([
      {
        id: 'too_big',
        department: 'lead',
        departmentLabel: 'Leitung',
        reason: 'Amount 200 over 100',
      },
      { id: 'after_rule', department: 'lead', departmentLabel: 'Leitung', reason: 'Rule fired' },
    ]);
    const checklist = evaluateChecklist(casetype, facts);
    const note = handoverNote({ casetype, facts, checklist, findings: [], handovers });
    expect(note).toMatch(/Übergabenotiz an: Leitung/);
    expect(note).toMatch(/- Amount: 200 EUR/);
    expect(handoverNote({ casetype, facts, handovers: [] })).toBeNull();
  });
});
