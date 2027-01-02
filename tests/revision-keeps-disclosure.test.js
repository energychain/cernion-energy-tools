'use strict';

// Gate G3 T4 replay, synthetic: a party read from the case documents in an upload turn without a
// recipient was restricted in the later reply turn and the disclosure review kept it out of the
// letter; the answer review after it rewrote the reply from the case documents and put the
// party's full name back into the letter.

const { reviewTurnReply } = require('../src/workbench-case-state');
const { createCaseState, keepDisclosure, withCaseDisclosure } = require('../src/case-state');

const caseDocument = {
  source: 'Vertragsliste.xlsx',
  retrievalSource: 'documents',
  value: 'Lieferant C GmbH (9900000000010) | 01.01.2026 - 30.09.2026 | Netznutzungsvertrag',
  metadata: { ownConversation: true },
};

function replyTurn() {
  // Upload turn: no recipient yet, the documents name the parties.
  let state = keepDisclosure(createCaseState(), {
    participants: ['Lieferant C GmbH', 'Eigene Organisation'],
  });
  // Reply turn: the person asks for an answer to Lieferant A.
  state = keepDisclosure(state, {
    disclosure: { external: true, recipient: 'Lieferant A', restricted: [] },
  });
  const own = { identifiers: ['9900000000003'], names: ['Eigene Organisation'] };
  const situation = withCaseDisclosure(
    { outputKind: 'correspondence', participants: [] },
    state,
    own
  );
  return { state, situation };
}

const letter = [
  'Sehr geehrte Damen und Herren,',
  'der Netznutzungsvertrag mit dem bisherigen Lieferanten endete am 30.09.2026.',
  'Mit freundlichen Grüßen\nEigene Organisation',
].join('\n\n');

function mockReview(revisedReply) {
  const llm = require('../src/llm-client');
  return jest.spyOn(llm, 'generateStructured').mockImplementation(async (schema, prompt) => {
    const input = JSON.parse(prompt);
    if ('reply' in input && input.instruction?.includes('invented_link'))
      return {
        issues: [{ kind: 'invented_specific', quote: 'endete', replacement: '' }],
        revisedReply,
        unbacked: [],
      };
    return { issues: [], revisedReply: '', unbacked: [], sections: [] };
  });
}

describe('a revision after the answer keeps the disclosure review', () => {
  test('the party read at upload is restricted in the later reply turn', () => {
    const { situation } = replyTurn();
    expect(situation.caseDisclosure.restricted).toEqual(['Lieferant C GmbH']);
  });

  test('a revision that names the restricted party again is kept out', async () => {
    const { state, situation } = replyTurn();
    const leaked = letter.replace(
      'dem bisherigen Lieferanten',
      'der Lieferant C GmbH für den Zeitraum vom 01.01.2026 bis zum 30.09.2026'
    );
    const spy = mockReview(leaked);
    const logger = { info: jest.fn(), warn: jest.fn() };
    try {
      const result = await reviewTurnReply({ responseText: letter, draft: true }, state, {
        tenantId: 't1',
        logger,
        evidence: [caseDocument],
        situation,
        outbound: true,
      });
      expect(result.responseText).not.toContain('Lieferant C');
      expect(result.responseText).toContain('endete am 30.09.2026');
      expect(logger.info).toHaveBeenCalledWith('Workbench answer revision kept out', {
        before: 0,
        after: 1,
      });
    } finally {
      spy.mockRestore();
    }
  });

  test('a revision that names no restricted party stands', async () => {
    const { state, situation } = replyTurn();
    const revised = letter.replace('endete am', 'endete nach den Unterlagen am');
    const spy = mockReview(revised);
    try {
      const result = await reviewTurnReply({ responseText: letter, draft: true }, state, {
        tenantId: 't1',
        evidence: [caseDocument],
        situation,
        outbound: true,
      });
      expect(result.responseText).toContain('endete nach den Unterlagen am');
    } finally {
      spy.mockRestore();
    }
  });

  // Connect replay of #460 (G1 T7): the review rewrote the finding's lead as "noch genauer zu
  // bewerten". The sentences the finding wrote stand; a revision dropping one is kept out.
  test('a revision that drops a sentence of the case finding is kept out', async () => {
    const { CASE_FINDING } = require('../src/workbench-case-finding');
    const { state, situation } = replyTurn();
    const lead = 'Die Ablehnung war richtig: Lieferant A ist laut Vertragsliste nicht zugeordnet.';
    const answer = `${lead}\n\nAls Nächstes antwortest du Lieferant A.`;
    const reply = { responseText: answer, [CASE_FINDING]: { answerLead: lead, letter: [] } };
    const llm = require('../src/llm-client');
    const spy = jest.spyOn(llm, 'generateStructured').mockImplementation(async (_schema, prompt) =>
      'reply' in JSON.parse(prompt)
        ? {
            issues: [
              {
                kind: 'overstated_evidence',
                excerpt: lead,
                fix: 'abschwächen',
                replacement: 'Ob die Ablehnung richtig war, ist noch genauer zu bewerten.',
              },
            ],
            revisedReply: '',
            unbacked: [],
          }
        : { issues: [], revisedReply: '', unbacked: [], sections: [] }
    );
    const logger = { info: jest.fn(), warn: jest.fn() };
    try {
      const result = await reviewTurnReply(reply, state, {
        tenantId: 't1',
        logger,
        evidence: [caseDocument],
        situation,
      });
      expect(result.responseText).toContain(lead);
      expect(result.responseText).not.toContain('genauer zu bewerten');
      expect(logger.info).toHaveBeenCalledWith('Workbench answer revision kept out', {
        finding: 1,
      });
    } finally {
      spy.mockRestore();
    }
  });
});
