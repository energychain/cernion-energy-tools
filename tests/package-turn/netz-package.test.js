'use strict';

// The first package (netz-anschluss-begleiten) through the generic runtime: checklist, rules,
// handover, expertise, fact merge and tenant setup. Ported from the former Lotse tests; the
// scenarios and expectations are unchanged.

const path = require('node:path');
const { loadPackage } = require('../../src/case-packages/contract');
const { createPackageRuntime } = require('../../src/case-packages/runtime');
const { sanitizeSetup } = require('../../src/case-packages/setup');
const {
  updateExpertise,
  answerStyle,
  initialExpertise,
} = require('../../src/case-engines/expertise');
const { mergeFacts: mergeCaseFacts } = require('../../src/package-turn/understanding');

const pkg = loadPackage(path.join(__dirname, '..', '..', 'packages', 'netz-anschluss-begleiten'));
const runtime = createPackageRuntime(pkg);
const casetype = runtime.casetype('netzanschlussbegehren');

// Tenant setup → extensions, as the package turn passes them.
const ext = (setup = {}) => ({
  extraChecklist: setup.extraChecklist,
  rules: setup.rules,
  roles: setup.roles,
  params: setup.params,
});
const evaluateChecklist = (facts, setup) => runtime.checklist(facts, ext(setup));
const evaluateRules = (facts, { today, setup, mandatoryOpen = 0 } = {}) =>
  runtime.rules(facts, { today, mandatoryOpen, extensions: ext(setup) });
const evaluateHandover = (facts, findings, setup) => runtime.handover(facts, findings, ext(setup));
const handoverNote = (input) => runtime.note(input);
const mergeFacts = (previous, update) => mergeCaseFacts(casetype, previous, update);

const pvWithStorage = {
  vorhaben: ['pv', 'speicher'],
  pvLeistungKwp: 9.8,
  wechselrichterKva: 8,
  hausanschlussVorhanden: true,
};

describe('netz-anschluss-begleiten checklist', () => {
  it('asks only for the project type while it is unknown', () => {
    const result = evaluateChecklist({});
    expect(result.items.map((i) => i.id)).toEqual(['vorhaben']);
    expect(result.complete).toBe(false);
  });

  it('selects the items of a PV system with storage in processing order', () => {
    const result = evaluateChecklist(pvWithStorage);
    const ids = result.items.map((i) => i.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        'pv_leistung',
        'wechselrichter',
        'speicher',
        'einspeisung',
        'installateur',
      ])
    );
    expect(ids).not.toContain('lageplan');
    expect(ids).not.toContain('verbraucher_leistung');
    expect(result.done.map((i) => i.id)).toEqual(
      expect.arrayContaining(['vorhaben', 'pv_leistung', 'wechselrichter', 'hausanschluss'])
    );
    const orders = result.items.map((i) => i.order);
    expect([...orders].sort((a, b) => a - b)).toEqual(orders);
  });

  it('adds tenant items from the setup', () => {
    const setup = {
      extraChecklist: [{ id: 'portal', label: 'Anmeldung im Netzkundenportal', appliesTo: ['pv'] }],
    };
    const open = evaluateChecklist(pvWithStorage, setup).open.find((i) => i.id === 'sw_portal');
    expect(open).toMatchObject({ tenant: true, mandatory: true });
    const done = evaluateChecklist({ ...pvWithStorage, extra: { sw_portal: true } }, setup);
    expect(done.done.some((i) => i.id === 'sw_portal')).toBe(true);
  });
});

describe('netz-anschluss-begleiten rules', () => {
  it('computes the one-month deadline for small plants on an existing connection (§ 8 Abs. 7 EEG)', () => {
    const facts = { ...pvWithStorage, unterlagenVollstaendigDatum: '2027-02-01' };
    const finding = evaluateRules(facts, { today: '2027-02-10' }).find(
      (f) => f.ruleId === 'eeg_8_6_netzvertraeglichkeit'
    );
    expect(finding).toMatchObject({ dueDate: '2027-03-01', review: 'entwurf', severity: 'info' });
  });

  it('uses eight weeks above 30 kW and flags an overdue result as critical', () => {
    const facts = {
      vorhaben: ['pv'],
      pvLeistungKwp: 45,
      hausanschlussVorhanden: true,
      unterlagenVollstaendigDatum: '2027-01-04',
    };
    const finding = evaluateRules(facts, { today: '2027-03-15' }).find(
      (f) => f.ruleId === 'eeg_8_6_netzvertraeglichkeit'
    );
    expect(finding).toMatchObject({ dueDate: '2027-03-01', severity: 'kritisch' });
  });

  it('explains that the review period has not started while documents are missing', () => {
    const facts = { ...pvWithStorage, antragEingangsdatum: '2027-01-10' };
    const findings = evaluateRules(facts, { today: '2027-01-12', mandatoryOpen: 3 });
    expect(
      findings.find((f) => f.ruleId === 'eeg_8_6_netzvertraeglichkeit').dueDate
    ).toBeUndefined();
    expect(
      findings.find((f) => f.ruleId === 'reihenfolge_unterlagen_vor_pruefung').message
    ).toMatch(/3 Pflichtangaben/);
    expect(findings.find((f) => f.ruleId === 'eeg_8_5_zeitplan').dueDate).toBe('2027-02-10');
  });

  it('gives the MaStR registration deadline one month after commissioning', () => {
    const facts = { ...pvWithStorage, geplanteInbetriebnahme: '2027-05-15' };
    const finding = evaluateRules(facts, { today: '2027-01-01' }).find(
      (f) => f.ruleId === 'mastrv_5_registrierung'
    );
    expect(finding).toMatchObject({ dueDate: '2027-06-15', basis: '§ 5 Abs. 5 MaStRV' });
  });

  it('flags commissioning before registration as a critical sequence error', () => {
    const findings = evaluateRules({ ...pvWithStorage, bereitsInBetrieb: true });
    expect(findings[0]).toMatchObject({
      ruleId: 'reihenfolge_anmeldung_vor_betrieb',
      severity: 'kritisch',
    });
  });

  it('marks devices above 4.2 kW as controllable (§ 14a EnWG)', () => {
    const finding = evaluateRules({ vorhaben: ['wallbox'], wallboxKw: 11 }).find(
      (f) => f.ruleId === 'enwg_14a_steuerbar'
    );
    expect(finding).toMatchObject({ severity: 'warnung' });
    expect(evaluateRules({ vorhaben: ['wallbox'], wallboxKw: 3.7 })).toEqual([]);
  });

  it('warns when a tenant cut-off date falls before the planned commissioning', () => {
    const setup = {
      rules: [
        {
          id: 'beiblatt-2027',
          title: 'TAB-Beiblatt ab 01.01.2027',
          text: 'BKE-Zählerplätze, wenn das Stadtwerk Messstellenbetreiber ist.',
          validFrom: '2027-01-01',
          appliesTo: ['pv'],
        },
      ],
    };
    const facts = { ...pvWithStorage, geplanteInbetriebnahme: '2027-03-01' };
    const finding = evaluateRules(facts, { today: '2026-12-22', setup }).find(
      (f) => f.ruleId === 'sw_beiblatt-2027'
    );
    expect(finding.severity).toBe('warnung');
    expect(finding.message).toMatch(/gilt ab 2027-01-01/);
    expect(
      evaluateRules(
        { vorhaben: ['wallbox'], geplanteInbetriebnahme: '2027-03-01' },
        {
          today: '2026-12-22',
          setup,
        }
      )
    ).toEqual([]);
  });
});

describe('netz-anschluss-begleiten handover', () => {
  it('hands plants above the threshold to network planning, with a note', () => {
    const facts = { vorhaben: ['pv'], pvLeistungKwp: 99, flexiblerVertragThema: true };
    const handovers = evaluateHandover(facts, [], { roles: { netzplanung: 'NP' } });
    expect(handovers.map((h) => h.id)).toEqual([
      'leistung_ueber_schwelle',
      'flexibler_netzanschluss',
    ]);
    expect(handovers[0].departmentLabel).toBe('NP');
    const note = handoverNote({
      facts,
      checklist: evaluateChecklist(facts),
      findings: [],
      handovers,
    });
    expect(note).toMatch(/Übergabenotiz an: NP/);
    expect(note).toMatch(/PV-Modulleistung: 99 kWp/);
  });

  it('respects a lower tenant threshold and stays quiet below it', () => {
    const facts = { vorhaben: ['pv'], pvLeistungKwp: 20 };
    expect(evaluateHandover(facts, [], {})).toEqual([]);
    expect(evaluateHandover(facts, [], { params: { handoverThresholdKw: 15 } })).toHaveLength(1);
  });
});

describe('netz-anschluss-begleiten expertise', () => {
  it('starts junior and rises only with substantive, precise turns', () => {
    let state = initialExpertise();
    state = updateExpertise(state, { substance: 0, precision: 1, completeness: 1, judgement: 1 });
    expect(state).toMatchObject({ level: 'junior', turns: 0 });
    for (let i = 0; i < 6; i += 1)
      state = updateExpertise(state, {
        substance: 1,
        precision: 0.95,
        completeness: 0.9,
        judgement: 0.9,
      });
    expect(state.level).toBe('experte');
    expect(answerStyle(state)).toBe('experte');
  });

  it('keeps the level within the hysteresis band', () => {
    const state = { score: 0.47, level: 'fortgeschritten', turns: 3, preference: null };
    const next = updateExpertise(state, {
      substance: 1,
      precision: 0.35,
      completeness: 0.35,
      judgement: 0.35,
    });
    expect(next.score).toBeGreaterThan(0.4);
    expect(next.level).toBe('fortgeschritten');
  });

  it('lets an explicit preference win over the measured level', () => {
    const state = updateExpertise(
      { score: 0.9, level: 'experte', turns: 5 },
      { substance: 0.1, preference: 'mehr_erklaerung' }
    );
    expect(answerStyle(state)).toBe('junior');
    expect(answerStyle(updateExpertise(state, { preference: 'standard' }))).toBe('experte');
  });
});

describe('netz-anschluss-begleiten fact merge', () => {
  it('keeps known facts, adds new ones and records a changed value', () => {
    const { facts, changes } = mergeFacts(
      { vorhaben: ['pv'], pvLeistungKwp: 9.9 },
      { vorhaben: ['speicher'], pvLeistungKwp: 12, wechselrichterKva: null, name: 'x' }
    );
    expect(facts).toMatchObject({ vorhaben: ['pv', 'speicher'], pvLeistungKwp: 12 });
    expect(facts.name).toBeUndefined();
    expect(changes).toEqual([{ name: 'pvLeistungKwp', from: 9.9, to: 12 }]);
  });

  it('drops invalid values', () => {
    const { facts } = mergeFacts(
      {},
      {
        pvLeistungKwp: -3,
        geplanteInbetriebnahme: 'nächste Woche',
        einspeisung: 'irgendwie',
        vorhaben: ['pv', 'rakete'],
      }
    );
    expect(facts).toEqual({ vorhaben: ['pv'], extra: {} });
  });
});

describe('netz-anschluss-begleiten tenant setup', () => {
  it('normalises a valid setup and drops unknown fields', () => {
    const setup = sanitizeSetup(
      {
        enabled: true,
        tenantName: ' Stadtwerk Musterstadt ',
        knowledgeBaseIds: ['kb_1', 'kb_1'],
        rules: [{ id: 'r1', title: 'T', text: 'X', validFrom: '2027-01-01', appliesTo: ['pv'] }],
        roles: { netzplanung: 'NP' },
        params: { handoverThresholdKw: 15 },
        secret: 'x',
      },
      pkg
    );
    expect(setup).toMatchObject({
      enabled: true,
      tenantName: 'Stadtwerk Musterstadt',
      knowledgeBaseIds: ['kb_1'],
      roles: { netzplanung: 'NP' },
      params: { handoverThresholdKw: 15 },
    });
    expect(setup.rules[0]).toMatchObject({ review: 'entwurf', validUntil: null });
    expect(setup.secret).toBeUndefined();
  });

  it.each([
    [{ rules: [{ id: 'r', title: 'T', text: 'X', validFrom: '01.01.2027' }] }, /YYYY-MM-DD/],
    [{ rules: [{ id: 'r', title: 'T', text: 'X', appliesTo: ['rakete'] }] }, /allowed/],
    [{ params: { handoverThresholdKw: -1 } }, /handoverThresholdKw/],
    [{ params: { smallPlantKw: 10 } }, /not open/],
    [{ roles: { einkauf: 'x' } }, /unknown role/],
    [{ extraChecklist: [{ id: 'A B', label: 'x' }] }, /id/],
  ])('rejects invalid input %#', (input, message) => {
    expect(() => sanitizeSetup(input, pkg)).toThrow(message);
  });
});
