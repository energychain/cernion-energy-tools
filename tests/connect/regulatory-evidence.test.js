'use strict';

const {
  toAnswer,
  obligationText,
  regulatoryEvidenceTool,
} = require('../../src/connect/regulatory-evidence');

const AT = '2026-12-20T12:00:00.000Z';
const source = (role, value, quote = '', basis = 'source') => ({
  role,
  value,
  basis,
  statement: value,
  provenance: { source: 'willi-regulatorik.search', ref: 'https://example.test/x', quote },
});

describe('regulatory_evidence mapping', () => {
  test('deadlines keep their verbatim quote and make the answer "belegt"', () => {
    const answer = toAnswer(
      'paragraph_14a',
      { facts: [source('deadline', '1. Januar 2029', 'Bis zum 1. Januar 2029 …')] },
      AT
    );
    expect(answer).toMatchObject({
      status: 'belegt',
      thema: '§ 14a EnWG',
      fristen: [{ frist: '1. Januar 2029', beleg: 'Bis zum 1. Januar 2029 …' }],
      stand: AT,
    });
    expect(answer.hinweis).toMatch(/Keine Rechtsberatung/);
  });

  test('references without a deadline are only "teilweise_belegt"', () => {
    const answer = toAnswer(
      'mako',
      {
        facts: [source('reference', 'Artikel MaKo')],
        negatives: [{ searched: 'Frist zu MaKo', result: 'no_deadline_in_source' }],
      },
      AT
    );
    expect(answer.status).toBe('teilweise_belegt');
    expect(answer.fristen).toEqual([]);
    expect(answer.nicht_gefunden).toEqual([
      { gesucht: 'Frist zu MaKo', ergebnis: 'no_deadline_in_source' },
    ]);
  });

  test('model-only facts are never passed on as evidence', () => {
    const answer = toAnswer(
      'netzanschluss',
      {
        facts: [source('deadline', 'zwei Wochen', 'x', 'model')],
        negatives: [{ searched: 'Netzanschluss', result: 'no_hit' }],
      },
      AT
    );
    expect(answer.status).toBe('kein_beleg');
    expect(answer.fristen).toEqual([]);
  });

  test('an unreadable source is reported as such, not as "no deadline"', () => {
    expect(toAnswer('mako', { failed: 'timeout' }, AT).status).toBe('quelle_nicht_erreichbar');
    expect(toAnswer('mako', { openQuestions: [{ question: 'Quelle offen' }] }, AT).status).toBe(
      'quelle_nicht_erreichbar'
    );
  });

  test('the optional question narrows the obligation and is length-limited', () => {
    expect(obligationText('netzanschluss')).not.toContain('Konkret');
    const text = obligationText('netzanschluss', 'x'.repeat(400));
    expect(text).toContain('Konkret: ');
    expect(text.split('Konkret: ')[1]).toHaveLength(300);
  });

  test('the tool runs through core.runTool with module REG and rejects unknown topics', async () => {
    const seen = [];
    const core = {
      async runTool(token, opts) {
        seen.push(opts);
        return opts.execute({ tenantId: 'testwerk-nord' });
      },
    };
    const tool = regulatoryEvidenceTool(core, {
      callAction: async () => ({
        facts: [source('deadline', 'acht Wochen', 'binnen acht Wochen')],
      }),
      now: () => AT,
    });
    const answer = await tool.run('ccg_x', { thema: 'netzanschluss' }, { operationId: 's:1' });
    expect(answer.status).toBe('belegt');
    expect(seen[0]).toMatchObject({
      tool: 'regulatory_evidence',
      module: 'REG',
      operationId: 's:1',
    });
    expect((await tool.run('ccg_x', { thema: 'redispatch' })).status).toBe('ungueltige_anfrage');
    expect(seen).toHaveLength(1);
  });
});
