test('a message of several sentences is no correction command', () => {
  const { isCorrectionTurn } = require('../src/workbench-corrections');
  expect(
    isCorrectionTurn(
      'Der Fachbereich meldet zurück: Der Scan gehört zu LOC-SYN-8326 und zum Vorgang 018. Zielvorgang 017 betrifft LOC-SYN-8327. Bitte verarbeite die Korrektur vollständig.'
    )
  ).toBe(false);
  expect(isCorrectionTurn('Rückgängig')).toBe(true);
});

describe('a confirmation without a pending correction belongs to the conversation', () => {
  const { handleCorrectionTurn } = require('../src/workbench-corrections');
  const turn = (memory, userRequest = 'Mach bitte weiter.') => {
    const saved = [];
    const store = {
      getTurnMemory: async () => (memory ? { memory } : null),
      saveTurnMemory: async (record) => saved.push(record),
    };
    const ctx = {
      params: {},
      meta: {
        authUser: { tenantId: 'tenant-syn', id: 'actor-syn', roles: ['ROLE_USER'] },
        tenantId: 'tenant-syn',
      },
      call: async () => {
        throw new Error('no service call expected');
      },
    };
    const envelope = { userRequest, channel: 'open-webui', conversationId: 'conv-syn' };
    return handleCorrectionTurn(ctx, envelope, store, { intent: { type: 'confirm' } });
  };

  test('no pending correction: the content turn reads it, no dead end', async () => {
    await expect(turn(null)).resolves.toBeNull();
    await expect(turn({})).resolves.toBeNull();
  });

  test('a pending correction with open candidates still asks for a unique one', async () => {
    const result = await turn({
      pending: { type: 'function', candidates: [{ functionId: 'fn-a' }] },
    });
    expect(result).toEqual({
      mode: 'correction',
      responseText: 'Es liegt keine eindeutig aufgelöste Korrektur zur Bestätigung vor.',
    });
  });
});
