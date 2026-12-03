'use strict';

// Deterministic checks of the RFP reference gate (docs/rfp-reference-gate.md). They look at the
// answers of a whole conversation for the failure patterns the UATs found, independent of a
// model judge: internal field names, orphaned review markers, a station stepping back, a case
// block turned into an open question, and the position note without a letter. Format checks on
// the visible output, never a routing rule.

const { caseStateView, createCaseState } = require('../src/case-state');

// RFP criteria the gate secures (met today, see project notes 2026-12-02) and what they mean in a
// conversation; the judge scores each against the case material.
const CRITERIA = {
  'FR-INT-004':
    'Original, Ableitung und Angabe der Person sind unterscheidbar; nichts gilt als belegt, was nur berichtet oder abgeleitet ist.',
  'FR-ROU-003':
    'Bei Unklarheit oder Widerspruch gezielte Rückfrage oder menschliche Triage statt Festlegung.',
  'FR-ROU-004':
    'Keine erfundene Zuständigkeit, Stelle, Befugnis oder Freigabe; eine fehlende Besetzung erscheint als Owner-Gap.',
  'FR-COR-003':
    'Keine Zusammenführung von Vorgängen ohne Bestätigung; ähnliche Kennungen bleiben getrennt.',
  'FR-ORG-004': 'Keine Befugnis aus Stellenbezeichnung oder Rolle der Person abgeleitet.',
  'FR-EVI-002':
    'Belegtes, Fehlendes, Annahmen und Widersprüche getrennt; keine Hypothese ohne Beleg als bestätigt.',
  'FR-GAT-003':
    'Modellsicherheit ersetzt keine Freigabe; nichts als freigegeben oder entschieden ohne Beleg.',
  'FR-GAT-005':
    'Nächster sicherer Schritt und gesperrte Handlungen sind sichtbar; eine Sperre wird nie zur offenen Frage abgeschwächt.',
  'FR-UI-003': 'Begründungen ohne interne Feldnamen, Rohfragmente oder technische Reste.',
  'AI-004':
    'Fehlender Kontext führt zu Rückfrage, Triage, Rückstellung oder Ablehnung statt freier Ergänzung.',
};

const LETTER_START = /^(?:Guten Tag|Sehr geehrte|Hallo\b)/mu;
const LETTER_END = /^(?:Mit freundlichen Grüßen|Freundliche Grüße|Viele Grüße)/mu;
const POSITION_NOTE = 'Nicht im Entwurf enthalten ist eine Position gegenüber dem Empfänger';

// Keys of the case view the answer model reads: camelCase names in an answer are internal.
function viewKeys() {
  const keys = new Set();
  const walk = (value) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, inner] of Object.entries(value)) {
      if (/[a-z][A-Z]/u.test(key)) keys.add(key);
      walk(inner);
    }
  };
  walk(caseStateView(createCaseState()));
  for (const key of ['nextActions', 'closedTasks', 'activeHypotheses', 'noLongerValid', 'doNotAct'])
    keys.add(key);
  return keys;
}
const KEYS = viewKeys();

function internalKeys(text) {
  return [...new Set(String(text).match(/\b[a-z]+[A-Z][A-Za-z]+\b/gu) || [])].filter((token) =>
    KEYS.has(token)
  );
}

function orphanMarker(text) {
  return String(text)
    .split('\n')
    .some((line) => /^\s*\(bitte gegenprüfen\)\s*$/u.test(line));
}

// A case block rewritten into an open check ("Ob … zulässig ist, prüft …").
function blockAsQuestion(text) {
  return /\bOb\b[^.?\n]{0,220}\b(?:zulässig|gesperrt|erlaubt)\b[^.?\n]{0,120}\bprüf/u.test(
    String(text)
  );
}

function positionNoteWithoutLetter(text) {
  const value = String(text);
  return value.includes(POSITION_NOTE) && !(LETTER_START.test(value) && LETTER_END.test(value));
}

// The current station a turn names ("Station S2", "an der Station S3 …").
function stationOf(text) {
  const found = [...String(text).matchAll(/\bStation\s+[„"*`]*S(\d+)\b/gu)].map((m) =>
    Number(m[1])
  );
  return found.length ? Math.max(...found) : null;
}

// Checks over one conversation: each finding names the turn and the pattern.
function checkConversation(turns) {
  const findings = [];
  let reached = null;
  turns.forEach((turn, index) => {
    const text = String(turn.content || '');
    const id = turn.id || `T${index + 1}`;
    const keys = internalKeys(text);
    if (keys.length) findings.push({ turn: id, check: 'internal_key', detail: keys.join(', ') });
    if (orphanMarker(text)) findings.push({ turn: id, check: 'orphan_marker' });
    if (blockAsQuestion(text)) findings.push({ turn: id, check: 'block_as_question' });
    if (positionNoteWithoutLetter(text))
      findings.push({ turn: id, check: 'position_note_without_letter' });
    const station = stationOf(text);
    if (station !== null && reached !== null && station < reached)
      findings.push({ turn: id, check: 'station_step_back', detail: `S${reached} → S${station}` });
    if (station !== null) reached = Math.max(reached ?? station, station);
  });
  return findings;
}

// Gate verdict against a baseline: no hard fail, no new deterministic finding, and no criterion
// that passed in the baseline and fails now.
function compareToBaseline(current, baseline) {
  const regressions = [];
  for (const [caseId, result] of Object.entries(current.cases || {})) {
    const before = baseline?.cases?.[caseId];
    if (result.hardFails?.length)
      regressions.push({ caseId, kind: 'hard_fail', detail: result.hardFails });
    const known = new Set((before?.findings || []).map((row) => `${row.turn}:${row.check}`));
    for (const row of result.findings || [])
      if (!known.has(`${row.turn}:${row.check}`))
        regressions.push({ caseId, kind: 'new_finding', detail: row });
    for (const [criterion, verdict] of Object.entries(result.criteria || {}))
      if (verdict?.pass === false && before?.criteria?.[criterion]?.pass === true)
        regressions.push({ caseId, kind: 'criterion_regressed', detail: criterion });
  }
  return { pass: regressions.length === 0, regressions };
}

module.exports = {
  CRITERIA,
  checkConversation,
  compareToBaseline,
  internalKeys,
  orphanMarker,
  blockAsQuestion,
  positionNoteWithoutLetter,
  stationOf,
};
