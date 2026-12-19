'use strict';

jest.mock('../src/llm-client', () => ({
  generateStructured: jest.fn(),
  generateText: jest.fn(),
  generateChat: jest.fn(),
}));
const llm = require('../src/llm-client');
const { answer } = require('../src/workbench-understanding');
const { renderCaseMemory } = require('../src/workbench-case-search');
const { generateCommunicationFixture } = require('../scripts/generate-workbench-874-fixtures');

const fixture = generateCommunicationFixture();
beforeEach(() => jest.clearAllMocks());

// COR-004 rerun 19.12. (synthetic): "Notizen, Aufgaben und Originalreferenzen von Fall F-362" is a
// requested form that is no case overview; the named case's hit was cut to its last conclusion,
// so the notes taken over on the merge never reached the answer.
const NOTE = 'Telefonische Bestätigung durch SYN-Lieferant-5 zur Gutschrift SYN-GS-7.';
const CONCLUSION = 'Rechnungsklärung zu SYN-VG-8830 ist in Bearbeitung.';
const record = {
  notes: [{ id: 'n1', content: NOTE, source: 'Telefonnotiz', copiedFrom: 'F-361' }],
  tasks: [{ id: 't1', action: 'Lieferschein SYN-LS-3 anfordern', copiedFrom: '' }],
};
const memory = { lastSafeConclusion: CONCLUSION, situation: CONCLUSION };
const caseHit = {
  source: 'cases',
  id: 'case-syn-362',
  value: renderCaseMemory({ memory, record }, 'F-362'),
  metadata: {
    name: 'Fall F-362',
    caseId: 'case-syn-362',
    displayRef: 'F-362',
    caseRecord: record,
    caseMemory: memory,
  },
};
const requestedOutput = (message) => ({
  requested: true,
  basis: message,
  kind: 'internal',
  parts: [
    {
      title: '',
      sections: ['Notizen', 'Aufgaben', 'Originalreferenzen'],
      columns: [],
      layout: 'sections',
    },
  ],
  subjects: [],
  constraints: [],
  forbiddenTerms: [],
});

async function promptsFor(message) {
  llm.generateText.mockResolvedValue('{}');
  llm.generateStructured.mockResolvedValue({});
  llm.generateChat.mockResolvedValue({ content: '{}' });
  await answer({
    tenantId: fixture.tenantId,
    message,
    situation: fixture.situation(message, { requestedOutput: requestedOutput(message) }),
    retrieval: { evidence: [caseHit] },
  }).catch(() => null);
  return JSON.stringify([
    ...llm.generateText.mock.calls,
    ...llm.generateStructured.mock.calls,
    ...llm.generateChat.mock.calls,
  ]);
}

test('a case named by its number keeps its notes and tasks for a requested form', async () => {
  const prompts = await promptsFor(
    'Zeig mir alle Notizen, Aufgaben und Originalreferenzen von Fall F-362.'
  );
  expect(prompts).toContain('Telefonische Bestätigung');
  expect(prompts).toContain('Lieferschein SYN-LS-3 anfordern');
});

test('a case found by content only still contributes its last conclusion only', async () => {
  const prompts = await promptsFor('Zeig mir Notizen, Aufgaben und Originalreferenzen dazu.');
  expect(prompts).not.toContain('Telefonische Bestätigung');
});
