'use strict';

/**
 * Cernion Connect specialist tool `regulatory_evidence` (module REG, lead
 * use case: regulatory deadlines for Netzanschluss, §14a EnWG and market
 * communication).
 *
 * It does not build its own search or deadline logic: it asks the existing
 * domain pack `micro-agent.regulierung` to expand one obligation. That pack
 * reads Willi-Regulatorik and accepts a deadline only when the quoted passage
 * occurs verbatim in the source and holds the value. This module only maps
 * the pack's finding to a compact, cited answer for ChatGPT/Claude.
 */

const { z } = require('zod');

const TOOL_NAME = 'regulatory_evidence';
const MODULE = 'REG';
const EXPAND_ACTION = 'micro-agent.regulierung.expand';
const EXPAND_TIMEOUT_MS = 8000;
const QUESTION_MAX = 300;
const SOURCE_LIMIT = 5;

const TOPICS = {
  netzanschluss: {
    label: 'Netzanschluss',
    query:
      'Fristen beim Netzanschluss: Netzanschlussbegehren, Antwort- und Umsetzungsfristen des Netzbetreibers',
  },
  paragraph_14a: {
    label: '§ 14a EnWG',
    query:
      'Fristen nach § 14a EnWG: steuerbare Verbrauchseinrichtungen, Netzorientierte Steuerung, Festlegung der Bundesnetzagentur',
  },
  mako: {
    label: 'Marktkommunikation',
    query:
      'Fristen der Marktkommunikation: Festlegungen der Bundesnetzagentur, Prozess- und Formatumstellungen, Umsetzungstermine',
  },
};

const NOTICE =
  'Belegte Auskunft aus regulatorischen Fachartikeln (Willi-Regulatorik). Keine Rechtsberatung, ' +
  'keine Einreichung oder Meldung. Maßgeblich ist der verlinkte Originaltext.';

const clip = (value, max) => String(value ?? '').slice(0, max);

function obligationText(topic, question) {
  const extra = clip(question, QUESTION_MAX).trim();
  return extra ? `${TOPICS[topic].query}. Konkret: ${extra}` : TOPICS[topic].query;
}

// The pack records a search that ran as a fact or a negative; a source that
// could not be read leaves neither, only an open question (or a failure).
function sourceUnavailable(finding) {
  if (finding.failed) return true;
  return !(finding.facts || []).length && !(finding.negatives || []).length;
}

/**
 * Maps a normalized micro-agent finding to the tool answer. Only facts with
 * a source (basis 'source') are passed on; deadlines keep their verbatim quote.
 */
function toAnswer(topic, finding, at) {
  const facts = (finding.facts || []).filter((fact) => fact.basis === 'source');
  const fristen = facts
    .filter((fact) => fact.role === 'deadline')
    .map((fact) => ({
      frist: fact.value,
      beleg: fact.provenance.quote,
      quelle: fact.provenance.ref,
    }));
  const quellen = facts
    .filter((fact) => fact.role === 'reference')
    .slice(0, SOURCE_LIMIT)
    .map((fact) => ({ titel: fact.value, verweis: fact.provenance.ref }));
  let status = 'kein_beleg';
  if (fristen.length) status = 'belegt';
  else if (quellen.length) status = 'teilweise_belegt';
  else if (sourceUnavailable(finding)) status = 'quelle_nicht_erreichbar';
  return {
    status,
    thema: TOPICS[topic].label,
    fristen,
    quellen,
    nicht_gefunden: (finding.negatives || []).map((n) => ({
      gesucht: n.searched,
      ergebnis: n.result,
    })),
    offene_fragen: (finding.openQuestions || []).map((q) => q.question),
    hinweis: NOTICE,
    stand: at,
  };
}

function regulatoryEvidenceTool(core, { callAction, now = () => new Date().toISOString() }) {
  return {
    name: TOOL_NAME,
    title: 'Regulatorische Fristen mit Beleg',
    description:
      'Liefert regulatorische Fristen zu Netzanschluss, § 14a EnWG oder Marktkommunikation, jeweils mit ' +
      'wörtlichem Beleg und Quellenverweis. Nennt ausdrücklich, wenn keine Frist belegt werden konnte. ' +
      'Fachabruf des Moduls Regulierung: zählt gegen das Kontingent, wenn ein Beleg geliefert wird.',
    inputSchema: {
      thema: z
        .enum(Object.keys(TOPICS))
        .describe('netzanschluss, paragraph_14a oder mako (Marktkommunikation)'),
      frage: z
        .string()
        .max(QUESTION_MAX)
        .optional()
        .describe(
          'Optionale Präzisierung, z. B. „Wallbox über 4,2 kW“ oder „Formatumstellung Oktober“'
        ),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async run(token, args, { operationId } = {}) {
      const topic = args.thema;
      if (!TOPICS[topic]) return { status: 'ungueltige_anfrage', hinweis: 'Unbekanntes Thema.' };
      return core.runTool(token, {
        tool: TOOL_NAME,
        module: MODULE,
        operationId,
        execute: async ({ tenantId }) => {
          const finding = await callAction(
            EXPAND_ACTION,
            {
              object: {
                objectId: 'CC1',
                kind: 'reg.obligation',
                value: obligationText(topic, args.frage),
                label: TOPICS[topic].label,
                provenance: { origin: 'message', quote: clip(args.frage, QUESTION_MAX) },
              },
              context: { tenantId },
            },
            { timeout: EXPAND_TIMEOUT_MS }
          );
          return toAnswer(topic, finding || {}, now());
        },
      });
    },
  };
}

module.exports = { regulatoryEvidenceTool, toAnswer, obligationText, TOPICS, TOOL_NAME };
