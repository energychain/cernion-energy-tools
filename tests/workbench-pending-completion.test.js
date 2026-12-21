'use strict';

// Mitdenken 2.1 (synthetic): a turn delivered A–D of six ordered parts; E and F stayed pending.
// The background completion works out E and F, delivers them into the chat (E1) and the next turn
// does not repeat them.

const completion = require('../src/workbench-pending-completion');
const { resumePending } = require('../src/workbench-partial-delivery');
const { createCaseState, normalizeCaseState } = require('../src/case-state');
const chatDelivery = require('../src/chat-delivery');
const workbenchCaseState = require('../src/workbench-case-state');

const pendingPart = (title) => ({
  title,
  sections: [],
  columns: [],
  layout: 'paragraphs',
  whole: true,
});
const pending = {
  basis: 'Erstelle die Teile A bis F.',
  reason: 'time_budget_exceeded',
  turn: 3,
  parts: [pendingPart('E Widersprüche'), pendingPart('F Lücken')],
};
const stateAt = (turn, extra = {}) =>
  normalizeCaseState({ ...createCaseState(), turn, pendingParts: pending, ...extra });

const p = { tenantId: 'tenant-a', actorId: 'actor-alice' };
const envelope = {
  channel: 'open-webui',
  conversationId: 'chat-1',
  openWebuiOrgId: 'org-a',
  openWebuiUserId: 'owui-alice',
};

function fakeService(caseState) {
  const calls = [];
  const doc = { _id: 'turn', expiresAt: Date.now() + 60000, caseState };
  return {
    calls,
    doc,
    conversationsDb: {
      get: async () => ({ ...doc }),
      put: async (next) => {
        doc.caseState = next.caseState;
        return { ok: true };
      },
    },
    broker: {
      call: jest.fn(async (action, params) => {
        calls.push([action, params]);
        return {};
      }),
    },
  };
}

const completedText = '## E Widersprüche\n\nInhalt zu E.\n\n## F Lücken\n\nInhalt zu F.';

describe('background completion of pending parts', () => {
  test('a turn with parts pending is completable; without, or for an older turn, not', () => {
    expect(completion.completable(stateAt(3))).toBe(true);
    expect(completion.completable(stateAt(4))).toBe(false);
    expect(completion.completable(normalizeCaseState({ ...createCaseState(), turn: 3 }))).toBe(
      false
    );
  });

  test('E and F are worked out, kept for the next answer and delivered into the chat', async () => {
    const service = fakeService(stateAt(3));
    const complete = jest.fn(async (requestedOutput, { timeoutMs }) => {
      expect(requestedOutput.parts.map((item) => item.title)).toEqual([
        'E Widersprüche',
        'F Lücken',
      ]);
      expect(timeoutMs).toBe(completion.COMPLETION_TIMEOUT_MS);
      return { responseText: completedText, answerStatus: 'grounded' };
    });
    const merged = await completion.runCompletion(service, p, envelope, {
      caseState: stateAt(3),
      complete,
    });
    expect(merged.pendingParts).toBeNull();
    expect(merged.pendingCompletion).toBe(completedText);
    expect(merged.pendingCompletionTurn).toBe(3);
    expect(service.calls).toEqual([
      [
        'chat-deliveries.enqueue',
        expect.objectContaining({
          kind: 'pending_parts',
          conversationId: 'chat-1',
          text: `${chatDelivery.COMPLETION_LABEL} ${completedText}`,
          dedupKey: chatDelivery.deliveryKey('pending_parts', p, envelope, 3),
        }),
      ],
    ]);
    // The next turn ("mach weiter") does not work them out again.
    expect(resumePending({ followupKind: 'next_step' }, merged)).toBeNull();
  });

  test('a part the completion still lacks stays pending for the next turn', async () => {
    const service = fakeService(stateAt(3));
    const merged = await completion.runCompletion(service, p, envelope, {
      caseState: stateAt(3),
      complete: async () => ({
        responseText: '## E Widersprüche\n\nInhalt zu E.',
        answerStatus: 'grounded',
      }),
    });
    expect(merged.pendingParts.parts.map((item) => item.title)).toEqual(['F Lücken']);
    expect(
      resumePending({ followupKind: 'next_step' }, merged).parts.map((item) => item.title)
    ).toEqual(['F Lücken']);
  });

  test('a newer turn makes the completion obsolete: nothing stored, nothing delivered', async () => {
    const service = fakeService(stateAt(4, { pendingParts: null }));
    const merged = await completion.runCompletion(service, p, envelope, {
      caseState: stateAt(3),
      complete: async () => ({ responseText: completedText, answerStatus: 'grounded' }),
    });
    expect(merged).toBeNull();
    expect(service.calls).toEqual([]);
    expect(service.doc.caseState.pendingCompletion).toBe('');
  });

  test('a fallback or an answer without the pending parts is no completion', async () => {
    for (const reply of [
      { responseText: completedText, answerStatus: 'fallback' },
      { responseText: 'Allgemeiner Text ohne die Teile.', answerStatus: 'grounded' },
      { responseText: '', answerStatus: 'grounded' },
    ]) {
      const service = fakeService(stateAt(3));
      const merged = await completion.runCompletion(service, p, envelope, {
        caseState: stateAt(3),
        complete: async () => reply,
      });
      expect(merged).toBeNull();
      expect(service.doc.caseState.pendingParts).toEqual(pending);
      expect(service.calls).toEqual([]);
    }
  });

  test('outside Open WebUI the completion precedes the next answer once, labelled', async () => {
    const service = fakeService(stateAt(3));
    const merged = await completion.runCompletion(
      service,
      p,
      { channel: 'api', conversationId: 'c-1' },
      {
        caseState: stateAt(3),
        complete: async () => ({ responseText: completedText, answerStatus: 'grounded' }),
      }
    );
    expect(service.calls).toEqual([]);
    const next = { ...merged, turn: 4 };
    const { reply, caseState } = workbenchCaseState.withAddendum(
      { responseText: 'Antwort auf die neue Nachricht.' },
      next
    );
    expect(reply.responseText).toBe(
      `${chatDelivery.COMPLETION_LABEL} ${completedText}\n\nAntwort auf die neue Nachricht.`
    );
    expect(caseState.pendingCompletion).toBe('');
    // Two turns later it is no longer about the last answer.
    const late = workbenchCaseState.withAddendum(
      { responseText: 'Später.' },
      { ...merged, turn: 5 }
    );
    expect(late.reply.responseText).toBe('Später.');
  });

  test('a completion the chat received is not shown again; the next answer withdraws it', async () => {
    const held = stateAt(3, {
      pendingParts: null,
      pendingCompletion: completedText,
      pendingCompletionTurn: 3,
    });
    const cleared = chatDelivery.withoutDelivered(
      held,
      `${chatDelivery.COMPLETION_LABEL} ${completedText}`
    );
    expect(cleared.pendingCompletion).toBe('');
    expect(chatDelivery.withoutDelivered(held, 'anderer Text')).toBeNull();
    const service = fakeService(held);
    await chatDelivery.withdrawHeldDeliveries(service, p, envelope, held, {
      ...held,
      pendingCompletion: '',
    });
    expect(service.calls).toEqual([
      [
        'chat-deliveries.cancel',
        {
          tenantId: 'tenant-a',
          dedupKey: chatDelivery.deliveryKey('pending_parts', p, envelope, 3),
        },
      ],
    ]);
  });

  test('scheduled only when enabled, with a completion path and parts pending', async () => {
    const before = process.env.PENDING_COMPLETION;
    process.env.PENDING_COMPLETION = 'on';
    try {
      const complete = jest.fn(async () => ({
        responseText: completedText,
        answerStatus: 'grounded',
      }));
      const service = fakeService(stateAt(3));
      expect(
        workbenchCaseState.scheduleCompletion(service, p, envelope, {
          caseState: stateAt(4, { pendingParts: null }),
          complete,
        })
      ).toBeNull();
      expect(
        workbenchCaseState.scheduleCompletion(service, p, envelope, { caseState: stateAt(3) })
      ).toBeNull();
      await workbenchCaseState.scheduleCompletion(service, p, envelope, {
        caseState: stateAt(3),
        complete,
      });
      expect(complete).toHaveBeenCalledTimes(1);
      process.env.PENDING_COMPLETION = 'off';
      expect(
        workbenchCaseState.scheduleCompletion(service, p, envelope, {
          caseState: stateAt(3),
          complete,
        })
      ).toBeNull();
    } finally {
      if (before === undefined) delete process.env.PENDING_COMPLETION;
      else process.env.PENDING_COMPLETION = before;
    }
  });
});
