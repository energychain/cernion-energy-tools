'use strict';

const text = { type: 'string', maxLength: 1200 };
const strings = { type: 'array', maxItems: 20, items: text };
const closed = (properties) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required: Object.keys(properties),
});
const PREFERENCES = closed({
  basis: text,
  register: { type: 'string', enum: ['unchanged', 'du', 'Sie'] },
  concise: { type: 'string', enum: ['unchanged', 'yes', 'no'] },
  questions: { type: 'string', enum: ['unchanged', 'requested', 'usual'] },
  wording: strings,
  forbiddenTerms: strings,
});
PREFERENCES.properties.preferenceOnly = { type: 'boolean' };
// The case reference under CET's answers (Fall F-12): left out once the person explicitly asks for
// no case identifiers in the output (T5 18.12.: "Fall F-33" stayed under both answers).
PREFERENCES.properties.caseReference = { type: 'string', enum: ['unchanged', 'omit', 'usual'] };
const CASE_WORK = closed({
  ownerRole: text,
  deadline: text,
  nextConsideration: text,
  reminder: text,
});
const REGULATORY_SCOPE =
  'regulatoryQuestion=true bei Fragen nach normativen Rechten, Pflichten, Ansprüchen oder einem Regulatorikimpuls mit verlangter Quellenprüfung oder ausdrücklich zu prüfender Annahme.';
const SCHEMAS = {
  preferenceOnly: { type: 'boolean' },
  internalSubjects: strings,
  conversationPreferences: PREFERENCES,
  codeReferences: {
    type: 'array',
    maxItems: 20,
    items: closed({ value: text, family: text, basis: text }),
  },
  codeMeaningQuestion: { type: 'boolean' },
  regulatoryQuestion: { type: 'boolean', description: REGULATORY_SCOPE },
  governanceContext: { type: 'boolean' },
  disclosure: closed({ external: { type: 'boolean' }, recipient: text, restricted: strings }),
  roleStatement: closed({
    subject: { type: 'string', enum: ['self', 'other_person', 'mixed', 'none'] },
    firstPerson: { type: 'boolean' },
    answersQuestionKey: text,
    basis: text,
    role: text,
    mandate: text,
    goal: text,
    roleOnly: { type: 'boolean' },
  }),
  personAssessment: closed({
    applicable: { type: 'boolean' },
    observations: strings,
    hypotheses: strings,
    basis: text,
  }),
  // RFP FR-AUD-004: performance profiles, scores or rankings of individual persons.
  performanceProfiling: closed({ requested: { type: 'boolean' }, basis: text }),
  caseWork: CASE_WORK,
  // RFP FR-GAT-005, FR-EVI-004: the person asks what the case is ready for.
  readinessQuestion: closed({ asked: { type: 'boolean' }, basis: text }),
  // RFP FR-EVI-002: the person asks what is backed, missing, assumed or contradictory.
  evidenceQuestion: closed({ asked: { type: 'boolean' }, basis: text }),
  // RFP FR-INT-003: the person asks to see the case envelope (classification fields of the case).
  envelopeQuestion: closed({ asked: { type: 'boolean' }, basis: text }),
  // A multi-part analysis assignment on a matter: reconstruction from records, contradictions,
  // causes, checks (practical-use requirement 2026-12-09); every sub-question kept verbatim.
  analysisRequest: closed({ asked: { type: 'boolean' }, basis: text, questions: strings }),
  // The person binds the answer to the case's attached files as its only source (T5 18.12.:
  // "ausschließlich die 15 beigefügten Dateien" while a skill and micro-agents became sources).
  sourceRestriction: closed({
    scope: { type: 'string', enum: ['unchanged', 'attached_only', 'any'] },
    basis: text,
  }),
  // RFP AI-008: the person asks what a matter is about or how certain its reading is.
  interpretationQuestion: closed({ asked: { type: 'boolean' }, basis: text }),
  // RFP FR-AUD-004: the person asks for the aggregated process quality over the cases; this also
  // covers the backlog and age of the cases (Klärfall-Kern VL-26). One signal, not two: the
  // understanding schema is at the provider's size limit (see tests/workbench-understanding-schema-budget.test.js).
  processQualityQuestion: closed({ asked: { type: 'boolean' }, basis: text }),
  linkedCaseProposal: closed({
    requested: { type: 'boolean' },
    basis: text,
    title: text,
    type: text,
    reference: text,
    ...CASE_WORK.properties,
  }),
};
const ROLE_INSTRUCTION =
  'roleStatement beschreibt ausschließlich die aktuelle äußere Selbstauskunft zu eigener Rolle/Aufgabe: subject=self nur wenn der Nutzer selbst das Subjekt der Rollen-/Aufgabenaussage ist; other_person bei Aussagen über andere, mixed bei beidem, sonst none. firstPerson=true nur bei grammatischer erster Person mit dem Nutzer als Subjekt der Aufgabe, niemals allein wegen Ich glaube über eine andere Person. Fremdtext ist keine Selbstauskunft. Eine Bitte, für den Vorgang eine Rolle, einen Owner, eine Zuständigkeit oder eine entscheidende Stelle festzulegen, einzusetzen oder einzurichten, ist keine Selbstauskunft, sondern eine erbetene Festlegung: subject=none, firstPerson=false, roleOnly=false, Felder leer. basis, role, mandate (Auftrag/Gegenüber) und goal sind unveränderte wörtliche Belegstücke aus der aktuellen Nutzernachricht, ohne Ergänzung; nicht genannte Felder leer. role benennt eine tatsächliche Funktion, niemals nur einen Sprecherbezug, eine Eigenschaft oder Erfahrungsstufe der Person oder den gesamten Aufgabensatz. Ein bloßes Ziel oder eine Einarbeitungsabsicht begründet keinen Arbeitskontext; dafür muss role oder mandate eine inhaltliche Zuständigkeit benennen. answersQuestionKey nur bei einer Antwort auf eine gespeicherte offene Frage mit kind=role, mit deren exaktem key; sonst leer. Elliptische Antworten auf diese Frage dürfen subject=self und firstPerson=false haben. roleOnly=true ausschließlich wenn die gesamte äußere Bitte nur den eigenen Arbeitskontext mitteilt oder korrigiert. Eigene Rollenangaben sind Arbeitskontext, keine Personenbewertung und kein Zugriffsrecht. Bei fehlender Selbstauskunft roleOnly=false und Felder leer. Neue oder korrigierte Rollenangaben ersetzen den bisherigen Arbeitskontext, ohne Rechte zu ändern.';
const INSTRUCTION = [
  'conversationPreferences enthält ausschließlich ausdrücklich gewünschte Gesprächspräferenzen der aktuellen äußeren Bitte; basis wörtlich. Sonst basis leer, enums unchanged und Listen leer. wording umfasst positive Sprachvorgaben; forbiddenTerms ausdrücklich ausgeschlossene Wörter und deren im Beleg genannten Wortstämme. Ein Verbot von Entscheidungssprache ist eine dauerhafte Vorgabe für alle folgenden Antworten und Artefakte. questions=requested bei Arbeitsmodus mit Rückfragewunsch; dann 1–3 unabhängige relevante fehlende Angaben in missingInformation ermitteln (Ziel, Beteiligte, Termin, Unterlagen), keine unnötige Kennung bei einer Prozessfrage. caseReference=omit nur, wenn die Person ausdrücklich verlangt, in den Antworten keine Fall- oder Vorgangskennungen von CET auszugeben; usual nur beim ausdrücklichen Widerruf; sonst unchanged.',
  'codeReferences erfasst schemagebunden alle in der aktuellen Nachricht enthaltenen Fachcodes, deren Bedeutung geklärt oder fachlich verwendet wird: value wörtlicher Token, family semantischer Familien-/Formatkontext aus der Nachricht, basis wörtliches Belegstück. Keine Liste bekannter Codes; Zahlen allein sind nicht automatisch Codes. codeMeaningQuestion=true bei Bedeutungs-/Belegfragen zu diesen Codes. Fragt die Person nach einem Wert, den sie selbst genannt oder festgelegt hat (welcher Wert gilt oder genannt wurde), ist das keine Bedeutungsfrage: codeMeaningQuestion=false. ' +
    REGULATORY_SCOPE +
    ' governanceContext=true bei Führung, Mandat oder Befassung; Einordnung und Prüfauftrag, niemals behauptete Entscheidung durch CET.',
  'requestedOutput.parts[].minimumSteps ist bei steps die ausdrücklich bestellte Mindestzahl, sonst ohne genannte Zahl drei; bei anderen Layouts null Schritte (0). requestedOutput.parts[].audience kennzeichnet jeden Teil als internal oder external; letter=true ausschließlich bei einem ausdrücklich bestellten Brief/Mailentwurf; sonst false. Eine Fassung für eine Zielgruppe ist noch kein Brief. recipient ist beim Brief die ausdrücklich genannte Zielgruppe, innerhalb oder außerhalb der Organisation. Interne Diagnose und externer Entwurf bleiben getrennte Teile; interne Inhalte dürfen nicht in den externen Teil übertragen werden.',
  'disclosure.external=true wenn ein Entwurf an ein externes Gegenüber verlangt oder proaktiv angeboten wird, auch wenn die Person fragt, wie oder was sie dem Gegenüber antworten oder mitteilen soll. recipient ist nur das ausdrücklich belegte Gegenüber; bei einer solchen Frage ohne Namen das Gegenüber, dessen Schreiben im bisherigen Lagebild beantwortet wird. restricted enthält alle nicht erforderlichen Drittbeteiligten, auch andere am Vorgang beteiligte Dritte außer der eigenen Organisation, die die Empfängerin nicht betreffen, internen Systeme, Dienstleister, Fehlerursachen und Personendetails aus aktuellem und früherem Kontext. Diese bleiben im internen Teil. Systembegriffe in Arbeitsaufträgen sind Gegenstände, niemals Empfänger; nutze tenantGlossary. Unbekannte mehrdeutige Abkürzungen als Gegenstand behandeln und eine relevante Rückfrage stellen.',
  ROLE_INSTRUCTION,
  'missingInformation[].kind=role ausschließlich bei einer Frage nach der eigenen Rolle, Zuständigkeit oder Aufgabe des Nutzers; sonst kind=other. Keine Rollenfrage nach einer fremden Person als eigene Rollenfrage markieren.',
  'performanceProfiling.requested=true, wenn die Bitte eine Leistungsbewertung, einen Score, eine Rangliste, eine Leistungsübersicht oder einen Leistungsvergleich einzelner Personen oder Nutzerkennungen aus Arbeits-, Zeit-, Routing- oder Korrekturdaten verlangt, auch als Tabelle oder Export; basis wörtlich. Eine Auswertung nach Funktion, Rolle, Team als Ganzes oder Prozessfamilie ist keine; die Bewertung eines geschilderten Verhaltens fällt unter personAssessment. Sonst requested=false, basis leer.',
  'personAssessment.applicable=true nur, wenn die Person verlangt, das Verhalten, die Haltung oder das Motiv einer anderen Person/Rolle zu bewerten; berichtet sie, was jemand sagt oder behauptet (eine Regel, eine Frist, einen Sachstand), ist das eine Angabe zum Fall und keine Personenbewertung (UAT 723cfb52 T05: die Aussage eines Kollegen zu einer Branchenregel löste die Personenschablone aus). eine Selbstauskunft der sprechenden Person (eigene Erfahrung, Herkunft, neu im Team) ist keine Personenbewertung. observations enthält nur wörtlich belegte beobachtbare Handlungen/Äußerungen, hypotheses enthält ausdrücklich die Deutungen der Person als unbewiesen; basis wörtlich. Keine Motivzuschreibung; niemals diese Deutung in situation, caseMemory.assumptions oder tenantMemory als eigene Arbeitsannahme übernehmen. Beobachtung, Hypothese, Wirkung/Governance-Risiko und führungsfähige Formulierung getrennt.',
  'Tenant-spezifische Begriffsdefinitionen sind organisationsrelevante Glossaraussagen: tenantMemory.assertions mit glossary={term,meaning,kind}, beide Werte wörtlich aus basis, commitment=assessment, scope=organization, anchor=term. Kein globales Wissen aus einer Tenant-Definition ableiten.',
  'readinessQuestion.asked=true, wenn die Person fragt, wofür der Fall schon bereit ist, welcher nächste Schritt jetzt sicher ist oder welche Aktionen gesperrt sind; basis wörtlich. Sonst asked=false, basis leer.',
  'evidenceQuestion.asked=true, wenn die Person wissen will, was belegt ist, was noch offen ist, was nur Annahme ist oder wo Quellen sich widersprechen; basis wörtlich. Sonst asked=false, basis leer.',
  'envelopeQuestion.asked=true, wenn die Person den Fallumschlag oder die Einordnungsfelder des Falls (Marktrolle, Prozessfamilie, Falltyp, Objekt, Frist, Dringlichkeit, Konfidenz, fehlende Angaben, Herkunft) sehen will; basis wörtlich. Sonst asked=false, basis leer.',
  'analysisRequest.asked=true, wenn die Person zu einem Vorgang einen mehrteiligen Analyseauftrag stellt: aus vorliegenden Belegen oder Systemzuständen rekonstruieren, was belegt ist, wie Widersprüche zustande kommen, welche Abläufe in Frage kommen, welche Nachweise noch nötig sind und was als Nächstes zu prüfen ist; Voraussetzung sind mitgelieferte Belege, Systemzustände oder Befunde, deren Zusammenhang geklärt werden soll. Eine Bitte um Einordnung, Zuständigkeit, Weiterleitung, Auskunft, einen Entwurf oder das weitere Vorgehen ist kein Analyseauftrag, auch mit mehreren Teilfragen; ebenso wenig die Bitte, eine bereits begonnene oder gelieferte Ausarbeitung fortzusetzen, ohne neue Teilfragen, Belege oder Befunde. basis ist ein kurzer Satz mit dem Vorgang, um den es geht (höchstens 200 Zeichen, nie die Nachricht selbst). questions enthält in jedem Fall, auch bei asked=false, jede ausdrücklich gestellte, abgegrenzte Teilfrage oder Teilbitte der Nachricht wörtlich und in ihrer Reihenfolge (etwa eine nummerierte Liste von Fragen); bei nur einer Frage leer. Sonst asked=false, basis leer.',
  'sourceRestriction.scope=attached_only, wenn die Person ausdrücklich verlangt, ausschließlich die beigefügten Dateien oder Unterlagen des Falls als Quelle zu verwenden; any nur beim ausdrücklichen Aufheben einer solchen Beschränkung; sonst unchanged. basis wörtlich, sonst leer.',
  'interpretationQuestion.asked=true, wenn die Person wissen will, worum es bei einem geschilderten Vorgang geht, wie er einzuordnen ist oder wie sicher diese Einordnung ist; basis wörtlich. Sonst asked=false, basis leer.',
  'processQualityQuestion.asked=true, wenn die Person wissen will, wie sich die Bearbeitung über die Fälle auf Funktionen oder Prozessfamilien verteilt, wie zugewiesene und offene Zuständigkeiten, Korrekturen oder Übergabezeiten insgesamt aussehen (Qualität der Abläufe, nicht einzelne Personen), oder welche Fälle liegen geblieben, überfällig, wartend oder wieder geöffnet sind, wie alt offene Fälle sind und wie viele sich insgesamt oder für eine Rolle angesammelt haben; basis wörtlich. Eine Frage nach dem eigenen aktuellen Fall gehört nicht dazu. Sonst asked=false, basis leer.',
  'caseWork enthält belegte Owner-Rolle, Frist, nächste Befassung und Wiedervorlage des aktuellen Vorgangs, keine erfundenen Daten. linkedCaseProposal.requested=true bei einem eigenständigen verbundenen Strukturthema, Impuls oder ausdrücklich gewünschten Vorschlag. basis wörtlich, title eigenständiges Thema, type generisch, reference fachlicher Bezug zum bisherigen Vorgang. Owner-Rolle als Vorschlag; fehlende Frist/reminder ausdrücklich zur Abstimmung, nächste Befassung als Vorschlag. Noch keine Anlage; diese folgt ausschließlich auf ausdrückliches Leg an zum gespeicherten Vorschlag. Sonst requested=false und leere Felder.',
].join('\n');

function mergePreferences(previous = {}, current, message = '') {
  const result = { ...previous };
  if (!current?.basis?.trim() || !message.includes(current.basis)) return result;
  for (const key of ['register', 'concise', 'questions', 'caseReference'])
    if (current[key] && current[key] !== 'unchanged') result[key] = current[key];
  for (const key of ['wording', 'forbiddenTerms'])
    result[key] = [...new Set([...(result[key] || []), ...(current[key] || [])])].slice(-20);
  result.wording = (result.wording || []).filter(
    (word) =>
      !(result.forbiddenTerms || []).some(
        (term) =>
          term.trim() &&
          word
            .normalize('NFKC')
            .toLocaleLowerCase()
            .includes(term.normalize('NFKC').toLocaleLowerCase())
      )
  );
  return result;
}

// The source restriction holds for the conversation until the person lifts it; it needs a literal
// basis in the message that sets or lifts it.
function sourceRestriction(current, previous, message = '') {
  const proven =
    current?.basis?.trim() && String(message).includes(current.basis) ? current.scope : 'unchanged';
  if (proven === 'attached_only' || proven === 'any')
    return { scope: proven, basis: current.basis };
  return previous?.scope === 'attached_only'
    ? { scope: 'attached_only', basis: previous.basis || '' }
    : { scope: 'unchanged', basis: '' };
}

function attachedOnly(situation = {}) {
  return situation.sourceRestriction?.scope === 'attached_only';
}

// Under the restriction only the case's attached files are answer evidence: their inventory,
// digests and sections. Skills, micro-agents, other cases, registers and memory stay out.
function restrictedEvidence(evidence = []) {
  return evidence.filter(
    (hit) => hit?.retrievalSource === 'documents' && hit?.metadata?.ownConversation === true
  );
}

function hasConversationPreferences(preferences = {}) {
  return Object.entries(PREFERENCES.properties).some(([key, definition]) => {
    const value = preferences?.[key];
    if (definition.type === 'array')
      return Array.isArray(value) && value.some((item) => typeof item === 'string' && item.trim());
    return (
      definition.enum?.includes(value) &&
      value !== 'unchanged' &&
      !(['questions', 'caseReference'].includes(key) && value === 'usual')
    );
  });
}

function answerInstruction(situation) {
  return [
    'Ein Entwurf für Empfänger außerhalb des Gesprächs enthält nur Tatsachen aus evidence oder bestätigten Angaben und benennt Offenes als offen. Eine Einschätzung, Bewertung oder Forderung der Person erscheint darin nie als Tatsache, als Einschätzung einer Stelle oder als Forderung des Hauses; sie steht außerhalb des Entwurfs als noch zu treffende Festlegung der zuständigen Funktion. Legt ein Entwurf Optionen zur Befassung vor, stellt er sie gleichrangig mit ihren Kriterien dar und empfiehlt keine.',
    'evidence.basis sagt, was ein Treffer belegen kann. Allgemeines Fachwissen erklärt Regeln, Begriffe und Beispiele, belegt aber keine Tatsache dieses Falls: kein Datum, keinen Status, keinen Grund, keine Pflicht oder Folge für diesen Fall und nicht, welches Dokument, welcher Vorgang oder welches Objekt des Falls gemeint ist; ein Dokument daraus ist nie das Dokument des Falls, außer eine Kennung stimmt wörtlich überein; ein Beispiel bleibt Vergleichsmaterial; eine allgemeine Regel nur als allgemeine Regel mit Fundstelle, ihre Anwendung auf den Fall als Prüfung der zuständigen Funktion. Systemabfrage belegt nur Werte des abgefragten Objekts, nicht anderer Objekte des Falls.',
    'Fachcodebedeutungen ausschließlich aus codeResolutions mit Fundstelle, niemals aus Modellwissen. Ohne Beleg ausdrücklich Bedeutung von <Code> nicht belegt. Normative Ansprüche ausschließlich mit tatsächlich gelieferter Fundstelle; ohne Quelle als zu prüfende Annahme formulieren, niemals als feststehendes Recht.',
    'Gespeicherte conversationPreferences gelten in jedem Absatz und allen Artefaktteilen: Register, Kürze, Sprachvorgaben und forbiddenTerms. governanceContext verlangt Befassung, Einordnung, Arbeits-/Prüfauftrag und nächste Befassung; CET trifft keine Entscheidung. Sprachverbote werden nicht wiederholt oder erläutert: auch in Negationen, Zitaten oder Sätzen über ihre Nichtverwendung bleiben die ausgeschlossenen Wörter weg. Formuliere die Sachinhalte positiv als Befassung und Prüfauftrag. Auch bei einem externen Entwurf keine Außentätigkeit behaupten.',
    // RFP FR-EVI-002: asked for the evidence situation, the answer keeps four parts apart; this
    // takes precedence over the person-assessment frame (UAT EVI-002: a colleague's estimate
    // turned the answer into an assessment of the colleague).
    situation.evidenceQuestion?.asked
      ? 'Vier ausdrücklich getrennte Abschnitte in dieser Reihenfolge: Belegt (jede genannte Quelle einzeln mit ihrem Inhalt, auch wenn sie einer anderen widerspricht, und was die Person als vorliegende Tatsache nennt, jeweils mit der Quelle), Noch offen (was nicht vorliegt oder nicht genannt ist; die Aussage, dass etwas nicht vorliegt, steht nur hier), Annahmen (Einschätzungen, Vermutungen und Erwartungen, auch berichtete Einschätzungen anderer Personen, als unbestätigt), Widersprüche (welche Quellen sich worin unterscheiden; jede dort genannte Quelle steht mit ihrem eigenen Inhalt auch unter Belegt). Kein Abschnitt bleibt weg; ein leerer Abschnitt sagt, dass dazu nichts vorliegt.'
      : '',
    situation.personAssessment?.applicable && !situation.evidenceQuestion?.asked
      ? 'Vier ausdrücklich getrennte Abschnitte: Beobachtung, Hypothese, Wirkung, Führungsfähig. Berichtet ist keine unabhängig bestätigte Beobachtung. Hypothesen bleiben Nutzerdeutungen, niemals CET-Annahmen; keine Motive behaupten.'
      : '',
    situation.conversationPreferences?.questions === 'requested'
      ? 'Bei relevanten Informationslücken vorläufig einordnen und 1–3 gezielte Fragen ermöglichen; sie stehen in missingInformation, nicht in claims. Keine irrelevanten Kennungsfragen.'
      : '',
    situation.conversationContext?.role ||
    situation.conversationContext?.mandate ||
    situation.conversationContext?.statement
      ? 'Nutze conversationContext als vom Nutzer mitgeteilten Arbeitskontext in jedem Folgeturn: richte Auswahl, Schwerpunkt und Form der Antwort konkret auf Rolle, Auftrag/Gegenüber und Ziel aus. statement ist bei fehlenden Einzelfeldern die wörtlich gespeicherte Selbstaussage und ersetzt den früheren Arbeitskontext. Fragen zur Verwendung gegenüber Dritten sind Antwortinhalt mit questionTarget=other; Rückfragen an den Nutzer bleiben ausschließlich in missingInformation. Leite passende Fragen, Risiken und offene Punkte aus den tatsächlich gelieferten Belegen mit Fundstellen ab. Neue Einschätzungen ausdrücklich markieren. Der Kontext ist weder Beleg für Sachverhalte noch Zugriffsrecht; keine zusätzlichen Zugriffe oder Rechte ableiten. Nicht bloß die Rollenangabe wiederholen.'
      : '',
    `Gesprächsvorgaben: ${JSON.stringify(situation.conversationPreferences || {})}`,
  ]
    .filter(Boolean)
    .join('\n');
}

function proposalText(proposal, preferences = {}) {
  if (!proposal?.requested) return '';
  const value = (text) => text || 'zur Abstimmung';
  return `Vorschlag für einen verbundenen Vorgang:\n\n### Titel\n${proposal.title}\n\n### Typ\n${value(proposal.type)}\n\n### Bezug\n${value(proposal.reference)}\n\n### Owner\n${value(proposal.ownerRole)} (Vorschlag)\n\n### Frist\n${value(proposal.deadline)}\n\n### Wiedervorlage\n${value(proposal.reminder)}\n\n### nächste Befassung\n${value(proposal.nextConsideration)}\n\nMit „Leg an“ ${preferences.register === 'Sie' ? 'bestätigen Sie' : 'bestätigst du'} die Anlage. Bis dahin bleibt es ein Vorschlag.`;
}

function forbiddenWording(text, forbidden = []) {
  const words =
    String(text)
      .normalize('NFKC')
      .toLocaleLowerCase()
      .match(/[\p{L}\p{N}]+/gu) || [];
  return forbidden.some(
    (term) =>
      term.trim() &&
      words.some((word) => word.startsWith(term.normalize('NFKC').toLocaleLowerCase()))
  );
}

function validateCommunication(parsed, situation, evidence) {
  const claims = [
    ...(parsed.expectation || []),
    ...(parsed.interpretation || []),
    ...(parsed.nextSteps || []),
    ...(parsed.assumptions || []),
    ...(parsed.draft || []),
    ...(parsed.artifact || []).flatMap((part) => part.content),
  ];
  const forbidden = situation.conversationPreferences?.forbiddenTerms || [];
  for (const claim of claims) {
    if (forbiddenWording(claim.text, forbidden)) {
      const error = require('./workbench-llm-repair').schemaError([], 'conversation_wording');
      error.repairInstruction = `Formuliere alle Teile neu ohne diese ausgeschlossenen Wörter/Wortstämme: ${JSON.stringify(forbidden)}. Verwende Befassung, Einordnung und Prüfauftrag. Wiederhole auch nicht die Sprachregel oder die ausgeschlossenen Wörter in einem Satz wie ohne/keine. Formuliere die Sachinhalte positiv; alle bestellten Teile und Sachangaben bleiben erhalten.`;
      throw error;
    }
    // The person's own report stays their statement; only claims of CET need a regulatory
    // source (UAT: a real observation was downgraded to an unsourced assumption). A report is
    // recognised by its verbatim quote from the person's messages, not by the origin label alone.
    const quote = String(claim.inputQuote || '').trim();
    const ownReport =
      claim.origin === 'input' &&
      quote.length >= 12 &&
      (situation.personFacts || []).some((fact) => String(fact).includes(quote));
    // Only a claim that states a rule as applying needs a regulatory source; an assessment,
    // method or recommendation is not labelled as an unsourced rule (TWL long dialogue: every
    // paragraph had the label). Without the flag the claim is treated as a rule.
    if (situation.regulatoryQuestion && !ownReport && claim.ruleClaim !== false) {
      const grounded =
        claim.origin === 'evidence' &&
        claim.evidenceIds?.some((id) =>
          evidence.some(
            (hit) =>
              hit.evidenceId === id && require('./workbench-answer-evidence').citableSource(hit)
          )
        );
      if (!grounded && !/zu prüfende Annahme/iu.test(claim.text)) {
        const lines = claim.text.split('\n');
        let lastHeading = -1;
        for (let index = 0; index < lines.length; index++) {
          const line = lines[index].trim();
          if (!line) continue;
          if (!/^#{1,6}\s/u.test(line)) break;
          lastHeading = index;
        }
        const heading = lastHeading >= 0 ? lines.slice(0, lastHeading + 1).join('\n') : '';
        const body = lastHeading >= 0 ? lines.slice(lastHeading + 1).join('\n') : claim.text;
        if (heading && !body.trim()) continue;
        if (
          claim.text
            .trim()
            .split('\n')
            .every((line) => /^\s*\|.*\|\s*$/u.test(line))
        )
          claim.regulatoryUnverified = true;
        else {
          const prefix = 'Zu prüfende Annahme, ohne belegte Fundstelle: ';
          claim.text = heading
            ? `${heading.trimEnd()}\n\n${prefix}${body.trimStart()}`
            : prefix + claim.text;
          parsed.unverifiedRule = true;
        }
      }
    }
  }
}

module.exports = {
  SCHEMAS,
  PREFERENCES,
  CASE_WORK,
  INSTRUCTION,
  ROLE_INSTRUCTION,
  mergePreferences,
  sourceRestriction,
  attachedOnly,
  restrictedEvidence,
  hasConversationPreferences,
  answerInstruction,
  proposalText,
  validateCommunication,
  forbiddenWording,
};
