'use strict';

const { parseOpenWebUIContext } = require('../src/openwebui-context');
const { backgroundTask, answerBackgroundTask } = require('../src/workbench-background-task');

// Iserlohn T5 practice run (2026-12-16): Open WebUI put its RAG task template in front of the
// file context and the person's message after it, without a user_query tag.
const TEMPLATE =
  '### Task:\nRespond to the user query using the provided context, incorporating inline citations.\n\n### Output:\nProvide a clear and direct response.\n';

describe('Open WebUI RAG template and background tasks', () => {
  test("the person's message after the context is the question, not the task template", () => {
    const parsed = parseOpenWebUIContext(
      `${TEMPLATE}\n<context>\n<source id="1" name="T02.txt">Synthetischer Inhalt</source>\n</context>\n\nBitte korrigiere deine Antwort gezielt.`
    );
    expect(parsed.question).toBe('Bitte korrigiere deine Antwort gezielt.');
    expect(parsed.documents.map((doc) => doc.name)).toEqual(['T02.txt']);
  });

  test('a question in front of the context and a user_query tag keep working', () => {
    expect(
      parseOpenWebUIContext('Frage vorab\n<context><source id="1">x</source></context>').question
    ).toBe('Frage vorab');
    expect(
      parseOpenWebUIContext(
        `${TEMPLATE}<context><source id="1">x</source></context><user_query>Was steht drin?</user_query>`
      ).question
    ).toBe('Was steht drin?');
  });

  test('the retrieval query task gets no queries, without a model call or a turn', async () => {
    const message =
      '### Task:\nAnalyze the chat history to determine the necessity of generating search queries, in the given language.\n### Output:\nJSON format: { "queries": ["query1", "query2"] }\n<chat_history>\nUSER: Synthetische Frage\n</chat_history>';
    expect(backgroundTask(message)).toBe('queries');
    expect(await answerBackgroundTask(message, 'tenant-x')).toEqual({
      state: 'background_task',
      responseText: '{"queries":[]}',
    });
  });
});
