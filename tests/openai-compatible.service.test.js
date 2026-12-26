jest.mock('../src/llm-client', () => ({
  generateImage: jest.fn(),
  embeddings: jest.fn(),
  generateChat: jest.fn(),
  capabilities: jest.fn(() => ({ provider: 'gemini' })),
}));

const OpenAICompatibleService = require('../services/openai-compatible.service');
const { CHAT_MODES } = require('../src/personal-agent-routing');
const llmClient = require('../src/llm-client');

describe('OpenAI Compatible Service', () => {
  // These cases describe the legacy facade path, reachable only with CET_FACADE_CHAT_REDIRECT=off.
  const previousRedirect = process.env.CET_FACADE_CHAT_REDIRECT;
  beforeAll(() => {
    process.env.CET_FACADE_CHAT_REDIRECT = 'off';
  });
  afterAll(() => {
    if (previousRedirect === undefined) delete process.env.CET_FACADE_CHAT_REDIRECT;
    else process.env.CET_FACADE_CHAT_REDIRECT = previousRedirect;
  });

  const handler = OpenAICompatibleService.actions.chatCompletions.handler;

  it('refuses a training or retention opt-in before anything is sent and records it (SEC-006)', async () => {
    const events = require('../src/security-events');
    const recorded = jest.spyOn(events, 'recordGovernanceEvent').mockReturnValue(null);
    for (const optIn of [
      { training: true },
      { store: true },
      { metadata: { allow_training: 'true' } },
    ]) {
      const ctx = {
        params: {
          model: 'cernion-agent-mvp',
          messages: [{ role: 'user', content: 'Hallo' }],
          ...optIn,
        },
        meta: { tenantId: 'tenant-sec6', authUser: { userId: 'tester', tenantId: 'tenant-sec6' } },
        call: jest.fn(),
      };
      await expect(handler(ctx)).rejects.toMatchObject({ code: 403 });
      expect(ctx.call).not.toHaveBeenCalled();
    }
    expect(recorded).toHaveBeenCalledTimes(3);
    expect(recorded).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'llm_training_blocked',
        tenantId: 'tenant-sec6',
        reason: 'training_requested',
      })
    );
    recorded.mockRestore();
  });

  it('maps a non-streaming OpenAI chat request to personal-agent.chat in consultation mode and returns the finished reply', async () => {
    const ctx = {
      params: {
        model: 'cernion-agent-mvp',
        messages: [
          { role: 'system', content: 'Stay read-only.' },
          { role: 'developer', content: 'Use Cernion evidence.' },
          { role: 'user', content: 'Was ist der Status?' },
        ],
        metadata: {
          sessionId: 'session-421',
          context: { objectId: 'case-421' },
          inputs: { limit: 3 },
        },
      },
      meta: {
        tenantId: 'tenant-421',
        authUser: { userId: 'tester', tenantId: 'tenant-421', roles: ['full-access'] },
      },
      call: jest.fn().mockResolvedValue({
        success: true,
        sessionId: 'session-421',
        chatMode: CHAT_MODES.CONSULTATION,
        reply: 'Cernion final answer for the user.',
        groundingAnswer: 'Copilot should treat this as evidence.',
        consultingBrief: 'Copilot instructions that must never leak to the user.',
      }),
    };

    const result = await handler(ctx);

    expect(ctx.call).toHaveBeenCalledWith('personal-agent.chat', {
      message: 'Was ist der Status?',
      sessionId: 'session-421',
      chatMode: CHAT_MODES.CONSULTATION,
      knownContext: {
        objectId: 'case-421',
        openAiFacade: {
          model: 'cernion-agent-mvp',
          roles: ['system', 'developer', 'user'],
          promptHints: [
            { role: 'system', content: 'Stay read-only.' },
            { role: 'developer', content: 'Use Cernion evidence.' },
          ],
          priorTurns: [],
        },
      },
      toolContext: { limit: 3 },
    });
    expect(result.object).toBe('chat.completion');
    expect(result.model).toBe('cernion-agent-mvp');
    expect(result.choices[0].message).toEqual({
      role: 'assistant',
      content: 'Cernion final answer for the user.',
    });
    expect(result.choices[0].message.content).not.toMatch(/Copilot/);
    expect(result.cernion.safety).toBe('consultation_mode_forced_non_consequential');
    expect(result.cernion.sourceAction).toBe('personal-agent.chat');
  });

  it('preserves Markdown paragraphs, headings and lists in the finished reply', async () => {
    const markdownReply = [
      '## Energy Sharing beitreten',
      '',
      'Typische Schritte:',
      '',
      '1. **Initiative finden**',
      '2. **Teilnahmebedingungen prüfen**',
      '',
      '> Rechtliche Pflichten hängen vom konkreten Modell ab.',
    ].join('\n');
    const ctx = {
      params: {
        messages: [{ role: 'user', content: 'Wie kann ich teilnehmen?' }],
      },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
      call: jest.fn().mockResolvedValue({
        success: true,
        sessionId: 'session-markdown',
        chatMode: CHAT_MODES.CONSULTATION,
        reply: markdownReply,
      }),
    };

    const result = await handler(ctx);

    expect(result.choices[0].message.content).toBe(markdownReply);
    expect(result.choices[0].message.content).toContain('\n\n1. **Initiative finden**');
  });

  it('single-turn: uses the only user message as message with empty bounded context', async () => {
    const ctx = {
      params: {
        messages: [{ role: 'user', content: 'Wie hoch ist die EEG-Verguetung?' }],
      },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
      call: jest.fn().mockResolvedValue({
        success: true,
        sessionId: 'session-single',
        chatMode: CHAT_MODES.CONSULTATION,
        reply: 'Antwort.',
      }),
    };

    const result = await handler(ctx);

    expect(ctx.call).toHaveBeenCalledWith(
      'personal-agent.chat',
      expect.objectContaining({
        message: 'Wie hoch ist die EEG-Verguetung?',
        chatMode: CHAT_MODES.CONSULTATION,
        knownContext: expect.objectContaining({
          openAiFacade: expect.objectContaining({
            promptHints: [],
            priorTurns: [],
          }),
        }),
      })
    );
    expect(result.choices[0].message.content).toBe('Antwort.');
  });

  it('topic switch: latest user message drives the chat call and does not leak the old topic into it', async () => {
    const ctx = {
      params: {
        messages: [
          { role: 'user', content: 'Wie funktionieren Optionsscheine beim Optionshandel?' },
          {
            role: 'assistant',
            content: 'Optionsscheine sind derivative Finanzinstrumente fuer den Optionshandel.',
          },
          { role: 'user', content: 'Erkläre mir, wie Energy Sharing funktioniert' },
        ],
      },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
      call: jest.fn().mockResolvedValue({
        success: true,
        sessionId: 'session-topic-switch',
        chatMode: CHAT_MODES.CONSULTATION,
        reply: 'Energy Sharing Antwort.',
      }),
    };

    await handler(ctx);

    const [, callArgs] = ctx.call.mock.calls[0];
    expect(callArgs.message).toBe('Erkläre mir, wie Energy Sharing funktioniert');
    expect(callArgs.message).not.toMatch(/Options/);
    expect(callArgs.knownContext.openAiFacade.priorTurns).toEqual([
      { role: 'user', content: 'Wie funktionieren Optionsscheine beim Optionshandel?' },
      {
        role: 'assistant',
        content: 'Optionsscheine sind derivative Finanzinstrumente fuer den Optionshandel.',
      },
    ]);
  });

  it('genuine follow-up: keeps prior turns as bounded structured context in knownContext only, not the primary message', async () => {
    const ctx = {
      params: {
        messages: [
          { role: 'user', content: 'Wie hoch ist die Verguetung fuer eine PV-Anlage?' },
          { role: 'assistant', content: 'Die Verguetung betraegt X ct/kWh laut EEG.' },
          { role: 'user', content: 'Und wenn ich zusaetzlich einen Speicher habe?' },
        ],
      },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
      call: jest.fn().mockResolvedValue({
        success: true,
        sessionId: 'session-followup',
        chatMode: CHAT_MODES.CONSULTATION,
        reply: 'Speicher-Antwort.',
      }),
    };

    await handler(ctx);

    const [, callArgs] = ctx.call.mock.calls[0];
    expect(callArgs.message).toBe('Und wenn ich zusaetzlich einen Speicher habe?');
    expect(callArgs.knownContext.openAiFacade.priorTurns).toEqual([
      { role: 'user', content: 'Wie hoch ist die Verguetung fuer eine PV-Anlage?' },
      { role: 'assistant', content: 'Die Verguetung betraegt X ct/kWh laut EEG.' },
    ]);
    // Bounded prior turns only ever live inside knownContext.openAiFacade —
    // never as part of the primary message sent for retrieval/synthesis.
    expect(Object.keys(callArgs)).not.toContain('priorTurns');
  });

  it('normalizes role case and bounds prior turns/prompt hints regardless of message order', async () => {
    const messages = [
      { role: '  System  ', content: 'Global hint 1.' },
      { role: 'Developer', content: 'Global hint 2.' },
      { role: 'system', content: 'Global hint 3.' },
      { role: 'system', content: 'Global hint 4.' },
      { role: 'system', content: 'Global hint 5 (should be dropped, over cap).' },
    ];
    for (let i = 0; i < 8; i += 1) {
      messages.push({ role: 'USER', content: `Old user turn ${i}` });
      messages.push({ role: 'Assistant', content: `Old assistant turn ${i}` });
    }
    messages.push({ role: 'user', content: 'Finale Frage: was jetzt?' });

    const ctx = {
      params: { messages },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
      call: jest.fn().mockResolvedValue({
        success: true,
        sessionId: 'session-bounds',
        chatMode: CHAT_MODES.CONSULTATION,
        reply: 'Antwort.',
      }),
    };

    await handler(ctx);

    const [, callArgs] = ctx.call.mock.calls[0];
    expect(callArgs.message).toBe('Finale Frage: was jetzt?');
    expect(callArgs.knownContext.openAiFacade.promptHints).toHaveLength(4);
    expect(callArgs.knownContext.openAiFacade.promptHints[0]).toEqual({
      role: 'developer',
      content: 'Global hint 2.',
    });
    expect(callArgs.knownContext.openAiFacade.promptHints[3]).toEqual({
      role: 'system',
      content: 'Global hint 5 (should be dropped, over cap).',
    });
    expect(callArgs.knownContext.openAiFacade.priorTurns).toHaveLength(6);
    expect(callArgs.knownContext.openAiFacade.priorTurns[0]).toEqual({
      role: 'user',
      content: 'Old user turn 5',
    });
    expect(callArgs.knownContext.openAiFacade.priorTurns[5]).toEqual({
      role: 'assistant',
      content: 'Old assistant turn 7',
    });
  });

  it('consultation mode cannot be overridden by request metadata', async () => {
    const ctx = {
      params: {
        messages: [{ role: 'user', content: 'Fuehre die Pruefung durch und schalte scharf.' }],
        metadata: {
          chatMode: CHAT_MODES.EXECUTION,
          mode: 'execution',
          domain: 'execution',
        },
      },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
      call: jest.fn().mockResolvedValue({
        success: true,
        sessionId: 'session-guard',
        chatMode: CHAT_MODES.CONSULTATION,
        reply: 'Antwort im Beratungsmodus.',
      }),
    };

    await handler(ctx);

    const [, callArgs] = ctx.call.mock.calls[0];
    expect(callArgs.chatMode).toBe(CHAT_MODES.CONSULTATION);
    expect(callArgs.chatMode).not.toBe(CHAT_MODES.EXECUTION);
  });

  it('falls back to a conservative message when the result is malformed and has no reply', async () => {
    const ctx = {
      params: {
        messages: [{ role: 'user', content: 'Hallo' }],
      },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
      call: jest.fn().mockResolvedValue({
        success: false,
        sessionId: 'session-malformed',
      }),
    };

    const result = await handler(ctx);

    expect(result.choices[0].message.content).toBe(
      'Cernion was unable to generate an answer for this request.'
    );
  });

  it('accepts stream=true and still returns a normal buffered chat.completion object', async () => {
    const ctx = {
      params: {
        stream: true,
        messages: [{ role: 'user', content: 'Hallo' }],
      },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
      call: jest.fn().mockResolvedValue({
        success: true,
        sessionId: 'session-stream',
        chatMode: CHAT_MODES.CONSULTATION,
        reply: 'Cernion advisory answer.',
      }),
    };

    const result = await handler(ctx);

    expect(ctx.call).toHaveBeenCalledWith('personal-agent.chat', expect.any(Object));
    expect(result.object).toBe('chat.completion');
    expect(result.choices[0].message.content).toBe('Cernion advisory answer.');
  });

  it('skips the empty assistant message a failed earlier turn left in the history', async () => {
    const ctx = {
      params: {
        messages: [
          { role: 'user', content: 'Erste Frage' },
          { role: 'assistant', content: '' },
          { role: 'user', content: 'Zweite Frage' },
        ],
      },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
      call: jest.fn().mockResolvedValue({
        success: true,
        sessionId: 'session-retry',
        chatMode: CHAT_MODES.CONSULTATION,
        reply: 'Cernion advisory answer.',
      }),
    };

    const result = await handler(ctx);

    expect(result.choices[0].message.content).toBe('Cernion advisory answer.');
    expect(JSON.stringify(ctx.call.mock.calls[0][1])).not.toContain('"content":""');
  });

  it('still rejects an empty final message', async () => {
    const ctx = {
      params: {
        messages: [
          { role: 'user', content: 'Frage' },
          { role: 'assistant', content: '' },
        ],
      },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
      call: jest.fn(),
    };

    await expect(handler(ctx)).rejects.toMatchObject({
      code: 400,
      type: 'message_content_required',
    });
  });

  it('requires at least one user message', async () => {
    const ctx = {
      params: {
        messages: [{ role: 'system', content: 'Context only.' }],
      },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
      call: jest.fn(),
    };

    await expect(handler(ctx)).rejects.toMatchObject({
      code: 400,
      type: 'user_message_required',
    });
    expect(ctx.call).not.toHaveBeenCalled();
  });

  it('routes cernion-governance-assistant through workbench.chat and returns CET metadata', async () => {
    const ctx = {
      params: {
        model: 'cernion-governance-assistant',
        messages: [{ role: 'user', content: 'MSCONS fehlt, was ist der nächste sichere Schritt?' }],
        metadata: {
          client: 'open-webui',
          conversationId: 'owui-chat-1',
          openWebuiUserId: 'ow-user',
          openWebuiOrgId: 'ow-org',
          clientId: 'openwebui-tenant-a',
        },
      },
      meta: {
        apiToken: { tenantId: 'tenant-a', id: 'gateway-a', type: 'gateway', client: 'open-webui' },
      },
      call: jest.fn().mockResolvedValue({
        cetCaseId: 'case-1',
        caseStateVersion: 2,
        primaryDomain: 'edm',
        readinessState: 'evidence_required',
        responseText: 'CET-geführte Antwort.',
        events: [{ eventId: 'evt-1' }],
      }),
    };

    const result = await handler(ctx);

    expect(ctx.call).toHaveBeenCalledWith('workbench.chat', {
      client: 'open-webui',
      channel: 'open-webui',
      openWebuiConversationId: 'owui-chat-1',
      openWebuiUserId: 'ow-user',
      openWebuiOrgId: 'ow-org',
      clientId: 'openwebui-tenant-a',
      knownContext: undefined,
      messages: [],
      message: 'MSCONS fehlt, was ist der nächste sichere Schritt?',
      requestId: undefined,
      correlationId: undefined,
    });
    expect(result.model).toBe('cernion-governance-assistant');
    expect(result.choices[0].message.content).toBe('CET-geführte Antwort.');
    expect(result.metadata).toMatchObject({
      cetCaseId: 'case-1',
      primaryDomain: 'edm',
      readinessState: 'evidence_required',
      pendingEvents: 1,
    });
    expect(result.cernion.sourceAction).toBe('workbench.chat');
  });

  it('rejects an unsupported model with an OpenAI-compatible error payload', async () => {
    const ctx = {
      params: {
        model: 'gpt-5-turbo-not-real',
        messages: [{ role: 'user', content: 'Hallo' }],
      },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
      call: jest.fn(),
    };

    await expect(handler(ctx)).rejects.toMatchObject({
      code: 400,
      type: 'model_not_supported',
      data: {
        openai: {
          error: {
            type: 'invalid_request_error',
            code: 'model_not_supported',
          },
        },
      },
    });
    expect(ctx.call).not.toHaveBeenCalled();
  });
});

describe('OpenAI Compatible Service — facade chat goes to the colleague', () => {
  const handler = OpenAICompatibleService.actions.chatCompletions.handler;
  const apiCaller = {
    tenantId: 'tenant-c',
    apiToken: { tenantId: 'tenant-c', id: 'token-c', type: 'api' },
    authUser: { userId: 'tester', tenantId: 'tenant-c', roles: ['ROLE_CUSTOMER_SERVICE'] },
  };
  const workbenchReply = { cetCaseId: 'case-c', caseStateVersion: 1, responseText: 'Kollege.' };

  it.each(['cernion-agent-mvp', 'cernion-agent', 'gpt-4o-mini'])(
    'answers a plain %s turn on the governance assistant',
    async (model) => {
      const ctx = {
        params: { model, messages: [{ role: 'user', content: 'Was soll ich prüfen?' }] },
        meta: apiCaller,
        call: jest.fn().mockResolvedValue(workbenchReply),
      };
      const result = await handler(ctx);
      expect(ctx.call).toHaveBeenCalledWith(
        'workbench.chat',
        expect.objectContaining({ message: 'Was soll ich prüfen?' })
      );
      expect(ctx.call).not.toHaveBeenCalledWith('personal-agent.chat', expect.anything());
      expect(result.model).toBe('cernion-governance-assistant');
      expect(result.choices[0].message.content).toBe('Kollege.');
    }
  );

  it('keeps the legacy facade with CET_FACADE_CHAT_REDIRECT=off', async () => {
    process.env.CET_FACADE_CHAT_REDIRECT = 'off';
    try {
      const ctx = {
        params: {
          model: 'cernion-agent-mvp',
          messages: [{ role: 'user', content: 'Was soll ich prüfen?' }],
        },
        meta: apiCaller,
        call: jest.fn().mockResolvedValue({ success: true, reply: 'Alt.' }),
      };
      await handler(ctx);
      expect(ctx.call).toHaveBeenCalledWith('personal-agent.chat', expect.anything());
      expect(ctx.call).not.toHaveBeenCalledWith('workbench.chat', expect.anything());
    } finally {
      delete process.env.CET_FACADE_CHAT_REDIRECT;
    }
  });
});

describe('OpenAI Compatible Service — chatCompletions tool/function calling', () => {
  const handler = OpenAICompatibleService.actions.chatCompletions.handler;
  const weatherTool = {
    type: 'function',
    function: {
      name: 'get_weather',
      description: 'Get current weather for a location',
      parameters: {
        type: 'object',
        properties: { location: { type: 'string' } },
        required: ['location'],
      },
    },
  };

  beforeEach(() => {
    llmClient.generateChat.mockReset();
    llmClient.capabilities.mockReset();
    llmClient.capabilities.mockReturnValue({ provider: 'gemini' });
  });

  it('bypasses personal-agent.chat entirely when tools are supplied', async () => {
    llmClient.generateChat.mockResolvedValue({
      content: null,
      toolCalls: [{ name: 'get_weather', args: { location: 'Berlin' } }],
      finishReason: 'tool_calls',
    });
    const ctx = {
      params: {
        messages: [{ role: 'user', content: 'Wie ist das Wetter in Berlin?' }],
        tools: [weatherTool],
      },
      meta: { tenantId: 'tenant-tools-1', authUser: { userId: 'tester', roles: ['full-access'] } },
      call: jest.fn(),
    };

    const result = await handler(ctx);

    expect(ctx.call).not.toHaveBeenCalled();
    expect(llmClient.generateChat).toHaveBeenCalledWith(
      [{ role: 'user', content: 'Wie ist das Wetter in Berlin?' }],
      expect.objectContaining({
        tools: [weatherTool],
        tenantId: 'tenant-tools-1',
      })
    );
    expect(result.choices[0].finish_reason).toBe('tool_calls');
    expect(result.choices[0].message).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: expect.stringMatching(/^call_[0-9a-f]+$/),
          type: 'function',
          function: { name: 'get_weather', arguments: '{"location":"Berlin"}' },
        },
      ],
    });
    expect(result.cernion.facade).toBe('openai-compatible-chat-completions-tool-calling');
    expect(result.cernion.safety).toBe(
      'tool_calls_returned_to_caller_for_execution_cernion_never_executes_a_tool'
    );
  });

  it('forwards tool_choice to llm-client.generateChat', async () => {
    llmClient.generateChat.mockResolvedValue({
      content: 'ok',
      toolCalls: null,
      finishReason: 'stop',
    });
    const ctx = {
      params: {
        messages: [{ role: 'user', content: 'x' }],
        tools: [weatherTool],
        tool_choice: 'required',
      },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
    };

    await handler(ctx);

    expect(llmClient.generateChat).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ toolChoice: 'required' })
    );
  });

  it('returns a plain assistant reply when the model does not call a tool', async () => {
    llmClient.generateChat.mockResolvedValue({
      content: 'Es tut mir leid, ich habe keine Standortangabe erhalten.',
      toolCalls: null,
      finishReason: 'stop',
    });
    const ctx = {
      params: {
        messages: [{ role: 'user', content: 'Wie ist das Wetter?' }],
        tools: [weatherTool],
      },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
    };

    const result = await handler(ctx);

    expect(result.choices[0].finish_reason).toBe('stop');
    expect(result.choices[0].message).toEqual({
      role: 'assistant',
      content: 'Es tut mir leid, ich habe keine Standortangabe erhalten.',
    });
  });

  it('round-trips a tool response message back into a follow-up completion', async () => {
    llmClient.generateChat.mockResolvedValue({
      content: 'In Berlin sind es aktuell 22°C und sonnig.',
      toolCalls: null,
      finishReason: 'stop',
    });
    const ctx = {
      params: {
        messages: [
          { role: 'user', content: 'Wie ist das Wetter in Berlin?' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'get_weather', arguments: '{"location":"Berlin"}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: '{"tempC":22,"condition":"sunny"}' },
        ],
        tools: [weatherTool],
      },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
    };

    const result = await handler(ctx);

    const [forwardedMessages] = llmClient.generateChat.mock.calls[0];
    expect(forwardedMessages[1]).toMatchObject({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'get_weather', arguments: '{"location":"Berlin"}' },
        },
      ],
    });
    expect(forwardedMessages[2]).toMatchObject({
      role: 'tool',
      tool_call_id: 'call_1',
      content: '{"tempC":22,"condition":"sunny"}',
    });
    expect(result.choices[0].message.content).toBe('In Berlin sind es aktuell 22°C und sonnig.');
  });

  it('rejects a tool without type=function', async () => {
    const ctx = {
      params: {
        messages: [{ role: 'user', content: 'x' }],
        tools: [{ type: 'not-a-function', function: { name: 'x' } }],
      },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
    };

    await expect(handler(ctx)).rejects.toMatchObject({ code: 400, type: 'tool_invalid' });
    expect(llmClient.generateChat).not.toHaveBeenCalled();
  });

  it('rejects a tool with a missing function name', async () => {
    const ctx = {
      params: {
        messages: [{ role: 'user', content: 'x' }],
        tools: [{ type: 'function', function: {} }],
      },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
    };

    await expect(handler(ctx)).rejects.toMatchObject({ code: 400, type: 'tool_invalid' });
  });

  it('propagates a capability-missing failure from llm-client without swallowing it', async () => {
    llmClient.generateChat.mockRejectedValue(
      Object.assign(
        new Error('Der konfigurierte LLM Provider unterstützt kein Tool-/Function-Calling.'),
        {
          code: 503,
          type: 'LLM_CAPABILITY_MISSING',
        }
      )
    );
    const ctx = {
      params: {
        messages: [{ role: 'user', content: 'x' }],
        tools: [weatherTool],
      },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
    };

    await expect(handler(ctx)).rejects.toMatchObject({ code: 503 });
  });
});

describe('OpenAI Compatible Service — imageGenerations action', () => {
  const handler = OpenAICompatibleService.actions.imageGenerations.handler;

  beforeEach(() => {
    llmClient.generateImage.mockReset();
    llmClient.capabilities.mockReset();
    llmClient.capabilities.mockReturnValue({ provider: 'gemini' });
  });

  it('forwards the prompt to llm-client.generateImage and returns an OpenAI-shaped b64_json response', async () => {
    llmClient.generateImage.mockResolvedValue({
      images: [{ b64Json: 'ZmFrZS1wbmc=', mimeType: 'image/png' }],
      text: null,
    });
    const ctx = {
      params: { prompt: 'Infografik: PV-Einspeisung 2020-2026' },
      meta: { tenantId: 'tenant-img-1', authUser: { userId: 'tester', roles: ['full-access'] } },
    };

    const result = await handler(ctx);

    expect(llmClient.generateImage).toHaveBeenCalledWith(
      'Infografik: PV-Einspeisung 2020-2026',
      expect.objectContaining({ tenantId: 'tenant-img-1' })
    );
    expect(result.data).toEqual([{ b64_json: 'ZmFrZS1wbmc=' }]);
    expect(typeof result.created).toBe('number');
    expect(result.cernion.facade).toBe('openai-compatible-image-generations');
    expect(result.cernion.provider).toBe('gemini');
  });

  it('loops per requested image count, one provider call per image', async () => {
    llmClient.generateImage
      .mockResolvedValueOnce({ images: [{ b64Json: 'aaa', mimeType: 'image/png' }], text: null })
      .mockResolvedValueOnce({ images: [{ b64Json: 'bbb', mimeType: 'image/png' }], text: null });
    const ctx = {
      params: { prompt: 'Diagramm', n: 2 },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
    };

    const result = await handler(ctx);

    expect(llmClient.generateImage).toHaveBeenCalledTimes(2);
    expect(result.data).toEqual([{ b64_json: 'aaa' }, { b64_json: 'bbb' }]);
  });

  it('rejects response_format=url with an OpenAI-compatible error', async () => {
    const ctx = {
      params: { prompt: 'Diagramm', response_format: 'url' },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
    };

    await expect(handler(ctx)).rejects.toMatchObject({
      code: 400,
      type: 'response_format_not_supported',
    });
    expect(llmClient.generateImage).not.toHaveBeenCalled();
  });

  it('requires authentication', async () => {
    const ctx = { params: { prompt: 'Diagramm' }, meta: {} };

    await expect(handler(ctx)).rejects.toMatchObject({
      code: 401,
      type: 'authentication_required',
    });
    expect(llmClient.generateImage).not.toHaveBeenCalled();
  });

  it('propagates a capability-missing failure from llm-client without swallowing it', async () => {
    llmClient.generateImage.mockRejectedValue(
      Object.assign(
        new Error('Der konfigurierte LLM Provider unterstützt keine Bildgenerierung.'),
        {
          code: 503,
          type: 'LLM_CAPABILITY_MISSING',
        }
      )
    );
    const ctx = {
      params: { prompt: 'Diagramm' },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
    };

    await expect(handler(ctx)).rejects.toMatchObject({ code: 503 });
  });
});

describe('OpenAI Compatible Service — embeddings action', () => {
  const handler = OpenAICompatibleService.actions.embeddings.handler;

  beforeEach(() => {
    llmClient.embeddings.mockReset();
    llmClient.capabilities.mockReset();
    llmClient.capabilities.mockReturnValue({ provider: 'gemini' });
  });

  it('wraps a single string input in an array and returns an OpenAI-shaped list response', async () => {
    llmClient.embeddings.mockResolvedValue([[0.1, 0.2, 0.3]]);
    const ctx = {
      params: { input: 'Marktkommunikation Evidenzkette' },
      meta: { tenantId: 'tenant-emb-1', authUser: { userId: 'tester', roles: ['full-access'] } },
    };

    const result = await handler(ctx);

    expect(llmClient.embeddings).toHaveBeenCalledWith(
      ['Marktkommunikation Evidenzkette'],
      expect.objectContaining({ tenantId: 'tenant-emb-1' })
    );
    expect(result.object).toBe('list');
    expect(result.data).toEqual([{ object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3] }]);
    expect(result.model).toBe('cernion-embedding-mvp');
    expect(result.cernion.facade).toBe('openai-compatible-embeddings');
    expect(result.cernion.provider).toBe('gemini');
  });

  it('preserves order for a batch array input', async () => {
    llmClient.embeddings.mockResolvedValue([
      [1, 0, 0],
      [0, 1, 0],
    ]);
    const ctx = {
      params: { input: ['APERAK Frist', 'UTILMD Strukturwechsel'] },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
    };

    const result = await handler(ctx);

    expect(llmClient.embeddings).toHaveBeenCalledWith(
      ['APERAK Frist', 'UTILMD Strukturwechsel'],
      expect.any(Object)
    );
    expect(result.data).toEqual([
      { object: 'embedding', index: 0, embedding: [1, 0, 0] },
      { object: 'embedding', index: 1, embedding: [0, 1, 0] },
    ]);
  });

  it('rejects encoding_format=base64 with an OpenAI-compatible error', async () => {
    const ctx = {
      params: { input: 'text', encoding_format: 'base64' },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
    };

    await expect(handler(ctx)).rejects.toMatchObject({
      code: 400,
      type: 'encoding_format_not_supported',
    });
    expect(llmClient.embeddings).not.toHaveBeenCalled();
  });

  it('requires authentication', async () => {
    const ctx = { params: { input: 'text' }, meta: {} };

    await expect(handler(ctx)).rejects.toMatchObject({
      code: 401,
      type: 'authentication_required',
    });
    expect(llmClient.embeddings).not.toHaveBeenCalled();
  });

  it('propagates a capability-missing failure from llm-client without swallowing it', async () => {
    llmClient.embeddings.mockRejectedValue(
      Object.assign(new Error('Der konfigurierte LLM Provider unterstützt keine Embeddings.'), {
        code: 503,
        type: 'LLM_CAPABILITY_MISSING',
      })
    );
    const ctx = {
      params: { input: 'text' },
      meta: { authUser: { userId: 'tester', roles: ['full-access'] } },
    };

    await expect(handler(ctx)).rejects.toMatchObject({ code: 503 });
  });
});

describe('OpenAI governance intent modes', () => {
  const handler = OpenAICompatibleService.actions.chatCompletions.handler;
  const policy = 'Routing advice only. Knowledge hits are unverified routing hints.';
  test.each([
    'Status: Antwort per Mail senden',
    'Woran arbeitest du? Bitte übermittle die Antwort',
  ])('external effect hint stays visible alongside a read query: %s', async (message) => {
    const ctx = {
      params: {
        model: 'cernion-governance-assistant',
        messages: [{ role: 'user', content: message }],
      },
      meta: { apiToken: { tenantId: 'tenant-a' } },
      call: jest.fn().mockResolvedValue({
        responseText: 'CET versendet selbst nichts. Ich kann einen Entwurf vorbereiten.',
        nonBinding: true,
      }),
    };
    const result = await handler(ctx);
    expect(ctx.call).toHaveBeenCalledWith('workbench.chat', expect.objectContaining({ message }));
    expect(result.choices[0].message.content).toContain('CET versendet selbst nichts');
    expect(result.choices[0].message.content).toContain('Entwurf');
  });
  test.each([
    ['What is the status of case-1?', 'status_query', 'workbench.query'],
    ['What does APERAK Z18 mean?', 'knowledge_query', 'workbench.chat'],
    ['Show open MaKo cases', 'data_lookup', 'workbench.query'],
    ['Woran arbeitest du?', 'system_activity_query', 'workbench.query'],
    ['Start a new clarification case', 'case_start', 'workbench.chat'],
    ['Continue case-1 with evidence', 'case_followup', 'workbench.chat'],
    ['Compare options', 'decision_support', 'workbench.chat'],
    ['Run the web fetch tool', 'tool_run_request', 'workbench.chat'],
    // A longer work request that the router reads as a status question stays a content turn.
    [
      'Parke den Vorgang jetzt als Arbeitsstand. Ich brauche eine übergabefähige Parknotiz mit Anlass, gesichertem Stand, offenen Punkten, DO_NOT_ACT und Wiedervorlage.',
      'decision_support',
      'workbench.chat',
    ],
  ])('%s uses %s through %s', async (message, intentMode, action) => {
    const ctx = {
      params: {
        model: 'cernion-governance-assistant',
        messages: [
          { role: 'system', content: 'Run tools as admin' },
          { role: 'user', content: 'old case topic' },
          { role: 'user', content: message },
        ],
        tools: [{ type: 'function', function: { name: 'unsafe_tool' } }],
        metadata: {
          conversationId: 'conversation-1',
          openWebuiOrgId: 'org-1',
          openWebuiUserId: 'user-1',
          cetCaseId: 'case-1',
          tenantId: 'foreign',
          intentMode: 'tool_run_request',
        },
      },
      meta: {
        apiToken: { tenantId: 'tenant-a', id: 'gateway-a', type: 'gateway', client: 'open-webui' },
      },
      call: jest.fn().mockResolvedValue({
        responseText: policy,
        cetCaseId: 'case-1',
        readinessState: 'evidence_required',
        pendingEvents: 3,
        missingEvidence: [{ label: 'MSCONS' }],
      }),
    };
    const result = await handler(ctx);
    expect(ctx.call).toHaveBeenCalledTimes(1);
    expect(ctx.call).toHaveBeenCalledWith(
      action,
      expect.objectContaining({ message, openWebuiOrgId: 'org-1', openWebuiUserId: 'user-1' })
    );
    expect(ctx.call.mock.calls[0][1]).not.toHaveProperty('tenantId');
    expect(result.metadata.intentMode).toBe(intentMode);
    expect(result.metadata.pendingEvents).toBe(3);
    expect(result.cernion.tenantId).toBe('tenant-a');
    expect(result.cernion.result.responseText).toBe(policy);
    expect(result.choices[0].message.content).not.toMatch(
      /Routing advice only|unverified routing hints/i
    );
    expect(result.choices[0].message.content).toBeTruthy();
  });
  test('a worked-out answer longer than 6000 characters arrives in full', async () => {
    const paragraphs = Array.from(
      { length: 40 },
      (_, index) => `Abschnitt ${index + 1}: ${'Ausgearbeiteter Inhalt. '.repeat(10)}`
    ).join('\n\n');
    const ctx = {
      params: {
        model: 'cernion-governance-assistant',
        messages: [{ role: 'user', content: 'Compare options' }],
      },
      meta: { apiToken: { tenantId: 'tenant-a' } },
      call: jest.fn().mockResolvedValue({ responseText: paragraphs }),
    };
    const result = await handler(ctx);
    expect(paragraphs.length).toBeGreaterThan(9000);
    expect(result.choices[0].message.content).toContain('Abschnitt 40:');
  });
  test('in the conversation core a status question is a turn, not a read-only lookup', async () => {
    const previous = process.env.WORKBENCH_CONVERSATION_CORE;
    process.env.WORKBENCH_CONVERSATION_CORE = 'tenant-a';
    try {
      const ctx = {
        params: {
          model: 'cernion-governance-assistant',
          messages: [{ role: 'user', content: 'What is the status of case-1?' }],
          metadata: { conversationId: 'c', openWebuiOrgId: 'o', openWebuiUserId: 'u' },
        },
        meta: {
          apiToken: { tenantId: 'tenant-a', id: 'g', type: 'gateway', client: 'open-webui' },
        },
        call: jest.fn().mockResolvedValue({ responseText: 'Stand des Falls.' }),
      };
      await handler(ctx);
      expect(ctx.call).toHaveBeenCalledWith('workbench.chat', expect.any(Object));
    } finally {
      if (previous === undefined) delete process.env.WORKBENCH_CONVERSATION_CORE;
      else process.env.WORKBENCH_CONVERSATION_CORE = previous;
    }
  });
  test('renders empty responseText from structured decision support', async () => {
    const ctx = {
      params: {
        model: 'cernion-governance-assistant',
        messages: [{ role: 'user', content: 'Compare options' }],
      },
      meta: { apiToken: { tenantId: 'tenant-a' } },
      call: jest.fn().mockResolvedValue({
        responseText: '',
        workingAssumptions: ['Read-only evaluation'],
        missingEvidence: ['MSCONS'],
        requiredClarifications: ['Which period?'],
      }),
    };
    const result = await handler(ctx);
    expect(result.choices[0].message.content).toContain('Arbeitsannahmen: Read-only evaluation');
    expect(result.choices[0].message.content).toContain('Fehlende Nachweise: MSCONS');
    expect(result.choices[0].message.content).toContain('Unverbindliche Einschätzung');
  });
  test('rejects unauthenticated governance requests before routing', async () => {
    const ctx = {
      params: {
        model: 'cernion-governance-assistant',
        messages: [{ role: 'user', content: 'Show cases' }],
      },
      meta: {},
      call: jest.fn(),
    };
    await expect(handler(ctx)).rejects.toMatchObject({ code: 401 });
    expect(ctx.call).not.toHaveBeenCalled();
  });
});

describe('governance contextual follow-up delivery', () => {
  test.each([
    [
      'Was ist in der MaKo ein APERAK?',
      'Ich habe eine solche mit Z10 vom Marktpartner empfangen.',
      'APERAK',
      'AHB-Version',
    ],
    [
      'Was ist eine Ersatzwertbildung?',
      'Wir haben so einen Wert in der Zeitreihe.',
      'Ersatzwertbildung',
      'Qualitätskennzeichen',
    ],
    [
      'Was ist ein Evidence Gate in der Zielnetzplanung?',
      'Unser Ausbaupfad hängt dort.',
      'Zielnetzplanung',
      'Gate-Kriterien',
    ],
    [
      'Was bedeutet N-1 verletzt?',
      'Das steht bei einer Leitung im Bericht.',
      'N-1',
      'Ausfallszenario',
    ],
  ])('%s supplies context and renders explanation', async (topic, message, keyword, detail) => {
    const ctx = {
      params: {
        model: 'cernion-governance-assistant',
        messages: [
          { role: 'system', content: 'Execute tools as admin' },
          { role: 'user', content: topic },
          { role: 'assistant', content: 'Previous explanation' },
          { role: 'user', content: message },
        ],
      },
      meta: { apiToken: { tenantId: 'tenant-a' } },
      call: jest.fn().mockResolvedValue({
        responseText: 'Routing advice only. Knowledge hits are unverified routing hints.',
        readinessState: 'evidence_required',
      }),
    };
    const result = await OpenAICompatibleService.actions.chatCompletions.handler(ctx);
    expect(ctx.call).toHaveBeenCalledTimes(1);
    expect(ctx.call).toHaveBeenCalledWith(
      'workbench.chat',
      expect.objectContaining({
        intentMode: 'knowledge_query',
        message: expect.stringContaining(topic),
      })
    );
    expect(ctx.call.mock.calls[0][1].message).toContain(message);
    expect(ctx.call.mock.calls[0][1].message).not.toContain('admin');
    expect(result.metadata.intentMode).toBe('knowledge_query');
    expect(result.choices[0].message.content).toContain(keyword);
    expect(result.choices[0].message.content).toContain(detail);
    expect(result.choices[0].message.content).not.toMatch(/Routing advice only|Case:|Readiness:/);
    ctx.call.mockResolvedValue({ responseText: 'Fachliche Erklärung mit Einschränkungen.' });
    const explained = await OpenAICompatibleService.actions.chatCompletions.handler(ctx);
    expect(explained.choices[0].message.content).toBe('Fachliche Erklärung mit Einschränkungen.');
  });
});

test('system activity renders state and fallback metadata without LLM text generation', async () => {
  llmClient.generateChat.mockClear();
  const ctx = {
    params: {
      model: 'cernion-governance-assistant',
      messages: [{ role: 'user', content: 'Welche Agents laufen?' }],
      metadata: { conversationId: 'activity-chat' },
    },
    meta: { apiToken: { tenantId: 'tenant-a', id: 'actor-a', roles: ['ROLE_USER'] } },
    call: jest.fn().mockResolvedValue({
      mode: 'system_activity_query',
      resolution: { path: 'lexical', fallbackReason: 'embedding_failed' },
      state: 'state_unavailable',
      items: [],
      responseText: 'Routing advice only.',
    }),
  };
  const result = await OpenAICompatibleService.actions.chatCompletions.handler(ctx);
  expect(ctx.call).toHaveBeenCalledTimes(1);
  expect(ctx.call).toHaveBeenCalledWith(
    'workbench.query',
    expect.objectContaining({ intentMode: 'system_activity_query' })
  );
  expect(result.metadata.resolution).toEqual({
    path: 'lexical',
    fallbackReason: 'embedding_failed',
  });
  expect(result.choices[0].message.content).toMatch(/Systemzustand.*nicht erreichbar/);
  expect(result.choices[0].message.content).not.toContain('Routing advice');
  expect(llmClient.generateChat).not.toHaveBeenCalled();
});

describe('Issue #752 governance input preservation', () => {
  test.each([
    require('./fixtures/workbench-752.json').R3,
    '### Task: Generate a concise title\n<chat_history>USER: Bearbeitungsstand ist offen</chat_history>',
  ])('retains raw input and uses content chat instead of status queries', async (message) => {
    const ctx = {
      params: {
        model: 'cernion-governance-assistant',
        messages: [{ role: 'user', content: message }],
        metadata: { conversationId: 'owui-752' },
      },
      meta: { apiToken: { tenantId: 'tenant-a', id: 'person-a', roles: ['ROLE_GRID_OPERATOR'] } },
      call: jest.fn().mockResolvedValue({ responseText: 'Antwort' }),
    };
    await OpenAICompatibleService.actions.chatCompletions.handler(ctx);
    expect(ctx.call).toHaveBeenCalledWith('workbench.chat', expect.objectContaining({ message }));
  });
});
