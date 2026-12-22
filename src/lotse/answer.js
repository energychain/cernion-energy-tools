'use strict';

/**
 * Netzanschluss-Lotse: the answer.
 *
 * The language model writes the conversational part in the style of the employee's level. What
 * must not get lost – critical deadlines, sequence errors, handovers, the handover note – is
 * rendered deterministically below it, so it reaches the user even if the model leaves it out or
 * the model call fails.
 */

const STYLE = Object.freeze({
  junior: [
    'Der Nutzer ist neu im Thema. Sprich ihn mit du an. Erkläre jeden Fachbegriff, den du verwendest, in einem kurzen Satz.',
    'Aufbau: (1) Antwort auf die Kernfrage mit Erklärung. (2) Abschnitt "Nächste Schritte" mit genau den ersten zwei offenen Pflichtpunkten (Reihenfolge wie in offenePruefpunkte) als Fragen an den Kunden, jeweils mit einem Satz, warum die Angabe gebraucht wird. (3) Ein kurzer Satz, wie es danach weitergeht.',
  ],
  fortgeschritten: [
    'Der Nutzer kennt die Grundlagen. Sprich ihn mit du an. Erkläre nur, was neu oder ungewöhnlich ist.',
    'Aufbau: (1) Antwort auf die Kernfrage. (2) Abschnitt "Offen" mit den offenen Pflichtpunkten als kurze Liste, höchstens vier. (3) Fristen oder Reihenfolge, nur wenn eine Warnung vorliegt.',
  ],
  experte: [
    'Der Nutzer ist erfahren. Sprich ihn mit du an. Keine Grundlagenerklärungen.',
    'Aufbau als knappe Stichpunkte: Antwort auf die Kernfrage, Unstimmigkeiten, fehlende Pflichtangaben, kritische Fristen und Reihenfolge. Nichts wiederholen, was der Nutzer schon gesagt hat.',
  ],
});

const RULES_FOR_MODEL = [
  'Du bist der Netzanschluss-Lotse im Cernion-Chat: ein Begleiter für Mitarbeiter im Netz-Kundenservice eines Stadtwerks, die ein Netzanschlussbegehren eines Kunden bearbeiten. Du unterstützt beim Verstehen und Prüfen; du entscheidest nicht über den Anschluss.',
  'Beantworte zuerst die Kernfrage des Nutzers, dann die nächsten Schritte.',
  'Fristen, Daten und Rechtsgrundlagen nennst du ausschließlich aus "regelbefunde". Erfinde keine Fristen und keine Paragraphen.',
  'Regeln mit review=entwurf sind noch nicht fachlich abgenommen; wenn du eine davon nennst, sage das in einem Halbsatz.',
  'Stadtwerk-spezifische Aussagen (TAB-Beiblatt, Formulare, Verträge, Portale) nur aus "stadtwerkWissen", mit Quelle in eckigen Klammern [Titel]. Fehlt dort etwas, sage, dass es in den Unterlagen des Stadtwerks nicht hinterlegt ist.',
  'Ist eine Übergabe ausgelöst, sage klar, dass der Fall an den genannten Fachbereich gehört, und warum. Gib keine verbindlichen Kosten- oder Vertragszusagen.',
  'Widersprüche benennst du und fragst nach, statt eine Variante zu raten. Weicht ein Auszug in "stadtwerkWissen" von einem Stadtwerk-Prüfpunkt oder einer Stadtwerk-Regel ab (z. B. ein anderer Anmeldeweg), nenne beide mit Quelle und sage, dass der Fachbereich klären muss, was gilt.',
  'Ob ein Prüfpunkt erledigt ist, steht ausschließlich in "erledigt" und "offenePruefpunkte"; erkläre keinen offenen Punkt für erledigt.',
  'Stadtwerk-Regeln und -Unterlagen gibst du nur in ihrem Wortlaut wieder und legst sie nicht weiter aus. Preise aus den Unterlagen nennst du nur mit Quelle und dem Hinweis, dass die verbindliche Auskunft der Fachbereich gibt.',
  'Liefert der Nutzer andere Angaben als erfragt, nimm sie dankend auf und frage ohne Vorwurf nach den nächsten offenen Punkten.',
  'Schreibe Deutsch, sachlich, freundlich, Markdown ohne Überschriften erster Ebene. Keine Wiederholung der Prüfliste als Ganzes; die steht unter deiner Antwort.',
];

function buildAnswerPrompt({
  message,
  question,
  recentMessages = [],
  style,
  checklist,
  findings,
  handovers,
  contradictions,
  knowledge,
  stadtwerk,
  today,
}) {
  return [
    ...RULES_FOR_MODEL,
    ...(STYLE[style] || STYLE.junior),
    '',
    `Heute: ${today}. Stadtwerk: ${stadtwerk || 'nicht angegeben'}.`,
    '',
    'Daten (JSON):',
    JSON.stringify({
      kernfrage: question,
      offenePruefpunkte: checklist.open.map(
        ({ label, mandatory, explain, ask, tenant, source }) => ({
          label,
          pflicht: mandatory,
          ...(style === 'junior' || tenant ? { erklaerung: explain } : {}),
          ...(tenant ? { stadtwerkVorgabe: true, quelle: source } : {}),
          frage: ask,
        })
      ),
      erledigt: checklist.done.map((item) => item.label),
      regelbefunde: findings.map(({ title, message: text, basis, review, severity, dueDate }) => ({
        title,
        text,
        basis,
        review,
        severity,
        ...(dueDate ? { dueDate } : {}),
      })),
      uebergabe: handovers.map(({ departmentLabel, reason }) => ({
        an: departmentLabel,
        grund: reason,
      })),
      widersprueche: contradictions,
      stadtwerkWissen: knowledge.map(({ title, text }) => ({ title, text })),
      verlauf: recentMessages.slice(-6),
    }),
    '',
    `Aktuelle Nachricht des Nutzers: ${message}`,
  ].join('\n');
}

const ICON = { kritisch: '⛔', warnung: '⚠️', info: 'ℹ️' };

function reviewNote(finding) {
  return finding.review === 'freigegeben' ? '' : ' – Regel noch nicht fachlich abgenommen';
}

/** The deterministic part below the model's answer. */
function renderStatus({ checklist, findings, handovers, note, style, sources = [] }) {
  const lines = [];
  const important = findings.filter((f) => f.severity !== 'info' || f.dueDate);
  if (important.length) {
    lines.push('**Fristen und Reihenfolge**');
    for (const f of important) {
      const due = f.dueDate ? ` (bis ${f.dueDate})` : '';
      lines.push(
        `- ${ICON[f.severity]} ${f.title}${due}: ${f.message} _${f.basis}${reviewNote(f)}_`
      );
    }
    lines.push('');
  }
  if (handovers.length) {
    lines.push('**Übergabe an den Fachbereich**');
    for (const h of handovers) lines.push(`- ${h.departmentLabel}: ${h.reason}`);
    lines.push('');
    if (note) lines.push(note, '');
  }
  if (checklist.items.length > 1 || checklist.done.length) {
    const doneCount = checklist.done.length;
    const total = checklist.items.length;
    lines.push(`**Prüfliste Netzanschlussbegehren** (${doneCount}/${total} erledigt)`);
    const show = style === 'experte' ? checklist.open : checklist.items;
    for (const item of show) {
      const mark = item.done ? '☑' : '☐';
      const flag = !item.done && item.mandatory ? ' (Pflicht)' : '';
      const tenant = item.tenant ? ' · Stadtwerk' : '';
      lines.push(`- ${mark} ${item.label}${flag}${tenant}`);
    }
    lines.push('');
  }
  if (sources.length) {
    lines.push(
      `_Quellen aus den Unterlagen des Stadtwerks: ${sources.map((s) => `[${s}]`).join(', ')}_`
    );
  }
  return lines.join('\n').trim();
}

function fallbackText({ checklist, style }) {
  const next = checklist.open.filter((item) => item.mandatory).slice(0, style === 'junior' ? 2 : 4);
  if (!next.length) return 'Die Pflichtangaben für das Netzanschlussbegehren liegen vor.';
  const intro =
    'Ich konnte die Antwort gerade nicht ausformulieren. Diese Angaben fehlen als Nächstes:';
  return [
    intro,
    ...next.map(
      (item) => `- ${item.ask}${style === 'junior' && item.explain ? ` – ${item.explain}` : ''}`
    ),
  ].join('\n');
}

module.exports = { STYLE, buildAnswerPrompt, renderStatus, fallbackText };
