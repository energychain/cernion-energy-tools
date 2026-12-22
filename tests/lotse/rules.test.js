'use strict';

const { evaluateChecklist } = require('../../src/lotse/checklist');
const { evaluateRules } = require('../../src/lotse/rules');
const { evaluateHandover, handoverNote } = require('../../src/lotse/handover');
const { updateExpertise, answerStyle, initialExpertise } = require('../../src/lotse/expertise');
const { mergeFacts } = require('../../src/lotse/understanding');
const { sanitizeProfile } = require('../../src/lotse/profile');

const pvWithStorage = {
  vorhaben: ['pv', 'speicher'],
  pvLeistungKwp: 9.8,
  wechselrichterKva: 8,
  hausanschlussVorhanden: true,
};

describe('Netzanschluss-Lotse checklist', () => {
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

  it('adds Stadtwerk items from the profile', () => {
    const profile = {
      extraChecklist: [{ id: 'portal', label: 'Anmeldung im Netzkundenportal', appliesTo: ['pv'] }],
    };
    const open = evaluateChecklist(pvWithStorage, profile).open.find((i) => i.id === 'sw_portal');
    expect(open).toMatchObject({ tenant: true, mandatory: true });
    const done = evaluateChecklist({ ...pvWithStorage, extra: { sw_portal: true } }, profile);
    expect(done.done.some((i) => i.id === 'sw_portal')).toBe(true);
  });
});

describe('Netzanschluss-Lotse rules', () => {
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

  it('warns when a Stadtwerk cut-off date falls before the planned commissioning', () => {
    const profile = {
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
    const finding = evaluateRules(facts, { today: '2026-12-22', profile }).find(
      (f) => f.ruleId === 'sw_beiblatt-2027'
    );
    expect(finding.severity).toBe('warnung');
    expect(finding.message).toMatch(/gilt ab 2027-01-01/);
    expect(
      evaluateRules(
        { vorhaben: ['wallbox'], geplanteInbetriebnahme: '2027-03-01' },
        {
          today: '2026-12-22',
          profile,
        }
      )
    ).toEqual([]);
  });
});

describe('Netzanschluss-Lotse handover', () => {
  it('hands plants above the threshold to network planning, with a note', () => {
    const facts = { vorhaben: ['pv'], pvLeistungKwp: 99, flexiblerVertragThema: true };
    const handovers = evaluateHandover(facts, [], {
      handover: { departments: { netzplanung: 'NP' } },
    });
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

  it('respects a lower Stadtwerk threshold and stays quiet below it', () => {
    const facts = { vorhaben: ['pv'], pvLeistungKwp: 20 };
    expect(evaluateHandover(facts, [], {})).toEqual([]);
    expect(evaluateHandover(facts, [], { handover: { thresholdKw: 15 } })).toHaveLength(1);
  });
});

describe('Netzanschluss-Lotse expertise', () => {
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

describe('Netzanschluss-Lotse fact merge', () => {
  it('keeps known facts, adds new ones and records a changed value', () => {
    const { facts, changes } = mergeFacts(
      { vorhaben: ['pv'], pvLeistungKwp: 9.9 },
      { vorhaben: ['speicher'], pvLeistungKwp: 12, wechselrichterKva: null, name: 'x' }
    );
    expect(facts).toMatchObject({ vorhaben: ['pv', 'speicher'], pvLeistungKwp: 12 });
    expect(facts.name).toBeUndefined();
    expect(changes).toEqual([{ key: 'pvLeistungKwp', from: 9.9, to: 12 }]);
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

describe('Netzanschluss-Lotse profile', () => {
  it('normalises a valid profile and drops unknown fields', () => {
    const profile = sanitizeProfile({
      enabled: true,
      stadtwerkName: ' Stadtwerk Musterstadt ',
      knowledgeBaseIds: ['kb_1', 'kb_1'],
      rules: [{ id: 'r1', title: 'T', text: 'X', validFrom: '2027-01-01', appliesTo: ['pv'] }],
      secret: 'x',
    });
    expect(profile).toMatchObject({
      enabled: true,
      stadtwerkName: 'Stadtwerk Musterstadt',
      knowledgeBaseIds: ['kb_1'],
    });
    expect(profile.rules[0]).toMatchObject({ review: 'entwurf', validUntil: null });
    expect(profile.secret).toBeUndefined();
  });

  it.each([
    [{ rules: [{ id: 'r', title: 'T', text: 'X', validFrom: '01.01.2027' }] }, /YYYY-MM-DD/],
    [{ rules: [{ id: 'r', title: 'T', text: 'X', appliesTo: ['rakete'] }] }, /erlaubt/],
    [{ handover: { thresholdKw: -1 } }, /thresholdKw/],
    [{ extraChecklist: [{ id: 'A B', label: 'x' }] }, /id/],
  ])('rejects invalid input %#', (input, message) => {
    expect(() => sanitizeProfile(input)).toThrow(message);
  });
});
