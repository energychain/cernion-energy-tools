'use strict';

const { assertNoTraining, trainingExclusion } = require('../src/llm-training-guard');

describe('no training on production data (SEC-006)', () => {
  it('names how the exclusion is ensured per provider', () => {
    expect(trainingExclusion('ollama', {}).mode).toBe('local');
    expect(trainingExclusion('openai', {}).mode).toBe('request_option');
    expect(trainingExclusion('gemini', {}).mode).toBe('unverified');
    expect(
      trainingExclusion('gemini', {
        LLM_TRAINING_EXCLUSION: 'contract',
        LLM_TRAINING_EXCLUSION_REF: 'AVV 2026-11',
      })
    ).toEqual({ mode: 'contract', reference: 'AVV 2026-11' });
  });

  it('refuses a call that asks for training and reports it', () => {
    const emit = jest.fn(() => Promise.resolve());
    for (const flag of [{ training: true }, { allowTraining: 'true' }])
      expect(() =>
        assertNoTraining('openai', { ...flag, tenantId: 't', broker: { emit } }, {})
      ).toThrow(expect.objectContaining({ code: 403, type: 'LLM_TRAINING_BLOCKED' }));
    expect(emit).toHaveBeenCalledWith(
      'governance.event',
      expect.objectContaining({ kind: 'llm_training_blocked', reason: 'training_requested' })
    );
  });

  it('refuses an unverified provider only in strict mode', () => {
    expect(assertNoTraining('gemini', {}, {}).mode).toBe('unverified');
    expect(() => assertNoTraining('gemini', {}, { LLM_NO_TRAINING_STRICT: 'true' })).toThrow(
      expect.objectContaining({ code: 403 })
    );
    expect(
      assertNoTraining(
        'gemini',
        {},
        { LLM_NO_TRAINING_STRICT: 'true', LLM_TRAINING_EXCLUSION: 'contract' }
      ).mode
    ).toBe('contract');
  });
});
