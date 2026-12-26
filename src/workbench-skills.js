'use strict';

/**
 * Skills in the chat turn (docs/skills/contract.md section 4, epic #172, issue #176).
 *
 * Per turn: the skill index proposes candidates by meaning (description, optionally Domain
 * Packs); a clearly best candidate is loaded directly, otherwise the fast model picks none, one
 * or a few from name and description. Loaded skills stay active in the case state until the
 * subject changes, so a follow-up keeps its procedure. Skills are procedural knowledge for the
 * answer, never evidence of the case; the answer names the skill it follows.
 *
 * No signal words: selection rests on graded similarity and the model's judgement.
 */

const fs = require('node:fs');
const path = require('node:path');

const MAX_ACTIVE = 3;
const CANDIDATES = 5;
const BODY_CHARS = 12000;
const REFERENCE_CHARS = 8000;
const ORIGIN_LABELS = Object.freeze({
  tenant: 'Vorgabe des Unternehmens',
  global: 'Skill dieser Instanz',
  registry: 'STROMDAO Skill',
});

const SKILL_RULES = Object.freeze([
  'skills nennt die Vorgehensbeschreibungen (Skills), die zu diesem Anliegen ausgewählt wurden; ihre Abschnitte stehen in evidence mit dem Titel Skill <name> v<version>. Folge ihrem Vorgehen, ihren Zuständigkeiten, Fristen und Eskalationen, soweit sie die Situation der Person treffen, stütze diese Aussagen auf die Skill-Abschnitte in evidence. Nenne Skills im Antworttext nicht mit Namen oder Version (auch nicht als Quelle in Klammern): welche Skills genutzt wurden, steht automatisch am Ende der Antwort.',
  'Fragt die Person, wie sie vorgehen soll oder was als Nächstes zu tun ist, ist das passende Vorgehen aus dem Skill der Inhalt der Antwort: gib die zutreffenden Schritte, Fristen, Zuständigkeiten und Eskalationen konkret im Antworttext (interpretation) wieder, nicht nur als nextSteps und nicht als bloßen Verweis auf den Skill.',
  'Ein Skill ist Vorgehenswissen, kein Beleg für den einzelnen Fall: Tatsachen des Falls kommen weiter nur aus den übrigen Quellen in evidence, dem Fallstand und den Angaben der Person.',
  'Widerspricht ein Skill einer Regel aus evidence, die neuer ist als sein validFrom oder ihm sonst entgegensteht, sage das ausdrücklich und folge nicht stillschweigend der älteren Regel.',
  'Ein Skill mit origin tenant ist die Vorgabe dieses Unternehmens und geht einem allgemeinen Skill zum selben Thema vor.',
  'Passt ein Skill erkennbar nicht zur Situation, übergehe ihn, statt die Situation an ihn anzupassen.',
]);

const SELECTION_SCHEMA = {
  type: 'object',
  properties: {
    selected: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['name'],
      },
    },
  },
  required: ['selected'],
};

const SELECTION_INSTRUCTION =
  'Wähle aus candidates die Skills (Vorgehensbeschreibungen), die für die Bearbeitung des Anliegens der Person tatsächlich anzuwenden sind. Ein Skill passt nur, wenn seine Beschreibung die Situation der Person trifft; gemeinsame Wörter genügen nicht. Rolle, Team und Prozess der Beschreibung müssen zu Anliegen und concern passen; ein Skill für ein anderes Team oder einen anderen Ablauf passt nicht, auch wenn er ähnliche Vorgänge nennt. Wähle zuerst den einen am besten passenden Skill und weitere nur, wenn sie einen anderen Teil derselben Arbeit abdecken. Wähle keinen, wenn keiner passt, und höchstens maxSelected. Antworte mit den Namen aus candidates.';

function settings(env = process.env) {
  const number = (value, fallback) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  return {
    enabled: String(env.WORKBENCH_SKILLS || 'on').toLowerCase() !== 'off',
    // Calibrated with scripts/eval-skill-selection.js on the configured provider (2026-12-12):
    // related questions scored 0.69-0.88, unrelated ones 0.56-0.61.
    minScore: number(env.WORKBENCH_SKILL_MIN_SCORE, 0.65),
    directScore: number(env.WORKBENCH_SKILL_DIRECT_SCORE, 0.82),
    directMargin: number(env.WORKBENCH_SKILL_DIRECT_MARGIN, 0.1),
  };
}

const refOf = (skill) => ({
  scope: skill.scope,
  tenantId: skill.tenantId || null,
  name: skill.name,
  version: skill.version,
});
const keyOf = (skill) =>
  skill.scope === 'tenant'
    ? `tenant/${skill.tenantId}/${skill.name}`
    : `${skill.scope}/${skill.name}`;

// Domain Pack ids whose function domains name one of the turn's domains (spelling-tolerant).
let packDomains = null;
function packsByFunctionDomain() {
  if (!packDomains) {
    packDomains = [];
    const dir = path.join(__dirname, 'micro-agents', 'packs');
    try {
      for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.json'))) {
        const pack = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
        packDomains.push({
          pack: pack.pack || file.slice(0, -5),
          domains: (pack.functionDomains || []).map(normalizeDomain),
        });
      }
    } catch {
      packDomains = [];
    }
  }
  return packDomains;
}
function normalizeDomain(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
function turnDomains(situation = {}) {
  const wanted = new Set(
    [
      situation.primaryDomain,
      ...(situation.hypotheses || [])
        .filter((item) => item?.kind === 'domain')
        .map((item) => item.id || item.value || item.label),
    ]
      .map(normalizeDomain)
      .filter(Boolean)
  );
  if (!wanted.size) return [];
  return packsByFunctionDomain()
    .filter((entry) => entry.domains.some((domain) => wanted.has(domain)))
    .map((entry) => entry.pack);
}

/** A tenant skill with cet-overrides replaces the named global skill inside its tenant. */
function applyOverrides(candidates, visible = []) {
  const overriding = new Map(
    visible
      .filter((skill) => skill.scope === 'tenant' && skill.overrides)
      .map((skill) => [skill.overrides, skill])
  );
  const out = [];
  const seen = new Set();
  for (const candidate of candidates) {
    const replacement = candidate.scope !== 'tenant' ? overriding.get(candidate.name) : null;
    const chosen = replacement ? { ...replacement, score: candidate.score } : candidate;
    const key = keyOf(chosen);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(chosen);
  }
  return out;
}

function bodyOf(skillMd) {
  const text = String(skillMd || '');
  if (!text.startsWith('---\n')) return text;
  const lines = text.split('\n');
  const close = lines.indexOf('---', 1);
  return close === -1 ? text : lines.slice(close + 1).join('\n');
}

/** The view of a loaded skill the answer model sees. */
const titleOf = (skill) => `Skill ${skill.name} v${skill.version}`;

/** The skill's sections and reference files within the budgets, as titled parts. */
function partsOf(skill) {
  const { sectionsOf } = require('./skills/skill-index');
  const sections = sectionsOf({ name: skill.name, body: bodyOf(skill.skill).slice(0, BODY_CHARS) })
    .map((section) => ({
      title: section.heading || 'Vorgehen',
      text: section.text.slice(section.text.indexOf('\n') + 1).trim(),
    }))
    .filter((part) => part.text);
  let budget = REFERENCE_CHARS;
  const references = [];
  for (const ref of skill.references || []) {
    if (ref.text.length > budget) break;
    budget -= ref.text.length;
    references.push({ title: ref.path, text: ref.text.trim() });
  }
  return [...sections, ...references];
}

/** The view of a loaded skill the answer model sees next to its sections in evidence. */
function promptView(skill) {
  return {
    name: skill.name,
    version: skill.version,
    title: titleOf(skill),
    origin: skill.scope,
    originLabel: ORIGIN_LABELS[skill.scope] || skill.scope,
    description: skill.description,
    ...(skill.validFrom ? { validFrom: skill.validFrom } : {}),
    sections: partsOf(skill).map((part) => part.title),
  };
}

/**
 * Evidence hits for the loaded skills: one per section and reference file, citable like other
 * sources and classed as company knowledge (a delivered procedure, like the company's method).
 */
function skillEvidence(loaded = []) {
  return loaded.flatMap((skill) =>
    partsOf(skill).map((part, index) => ({
      source: titleOf(skill),
      title: titleOf(skill),
      value: part.text,
      retrievalSource: 'skills',
      metadata: {
        sourceId: `skill:${keyOf(skill)}@${skill.version}`,
        sectionId: `skill-part-${index + 1}`,
        sectionTitle: part.title,
        documentTitle: titleOf(skill),
        // Read whole like the company method, so the answer review and the authority gate see
        // the procedure the answer cites (otherwise they struck it as an unsupported rule).
        keepWhole: true,
        skillScope: skill.scope,
        score: 1,
      },
    }))
  );
}

async function chooseWithModel({ candidates, message, concern, tenantId, broker, llm }) {
  const { answerProviderSchema, toFacadeSchema } = require('./workbench-understanding');
  const raw = await llm.generateStructured(
    toFacadeSchema(answerProviderSchema(SELECTION_SCHEMA)),
    JSON.stringify({
      instruction: SELECTION_INSTRUCTION,
      maxSelected: MAX_ACTIVE,
      message: String(message || '').slice(0, 1500),
      concern: String(concern || '').slice(0, 600),
      candidates: candidates.map((c) => ({ name: c.name, description: c.description })),
    }),
    { phase: 'skill_selection', tenantId, broker, timeoutMs: 4500, maxRetries: 0, temperature: 0 }
  );
  const names = new Set(
    ((raw?.data || raw)?.selected || []).map((item) => String(item?.name || '').trim())
  );
  return candidates.filter((candidate) => names.has(candidate.name)).slice(0, MAX_ACTIVE);
}

const isMissingService = (error) =>
  error?.name === 'ServiceNotFoundError' || error?.type === 'SERVICE_NOT_FOUND';

// Skills active in the case stay while the subject continues, or while the search still finds
// them; a skill no longer visible (retired, removed) drops out.
function keptSkills(previous, visible, candidates, situation) {
  const visibleKeys = new Set(visible.map(keyOf));
  const candidateKeys = new Set(candidates.map(keyOf));
  const continues = Boolean(situation.followupKind) && situation.followupKind !== 'none';
  return (previous?.activeSkills || [])
    .filter((skill) => visibleKeys.has(keyOf(skill)))
    .filter((skill) => continues || candidateKeys.has(keyOf(skill)))
    .slice(0, MAX_ACTIVE);
}

// A clearly best candidate is taken directly; otherwise the fast model picks from the candidates.
async function chooseFresh({
  fresh,
  room,
  ranked,
  config,
  message,
  situation,
  tenantId,
  ctx,
  llm,
}) {
  if (room <= 0 || !fresh.length) return { chosen: [], decidedBy: 'none' };
  const [best, second] = fresh;
  const clear =
    !ranked &&
    best.score >= config.directScore &&
    best.score - (second?.score ?? 0) >= config.directMargin;
  if (clear) return { chosen: [best], decidedBy: 'score' };
  try {
    const chosen = await chooseWithModel({
      candidates: fresh.slice(0, CANDIDATES),
      message,
      concern: situation.concern,
      tenantId,
      broker: ctx.broker,
      llm,
    });
    return { chosen: chosen.slice(0, room), decidedBy: 'model' };
  } catch (error) {
    ctx.broker?.logger?.warn?.(`Skill selection failed: ${error.message}`);
    return { chosen: [], decidedBy: 'model_failed' };
  }
}

// The model decides again over the carried skills the search still returns and the fresh ones; if it
// fails, the carried skills stay as before and nothing new is added.
async function recheckCarried({ recheck, fresh, room, message, situation, tenantId, ctx, llm }) {
  try {
    const chosen = await chooseWithModel({
      candidates: [...recheck, ...fresh].slice(0, CANDIDATES + MAX_ACTIVE),
      message,
      concern: situation.concern,
      tenantId,
      broker: ctx.broker,
      llm,
    });
    return { chosen: chosen.slice(0, room), decidedBy: 'model_recheck' };
  } catch (error) {
    ctx.broker?.logger?.warn?.(`Skill selection failed: ${error.message}`);
    return { chosen: recheck.slice(0, room), decidedBy: 'model_failed' };
  }
}

/**
 * Selects and loads the skills for one turn.
 *
 * @param {object} input
 * @param {object} input.ctx          Moleculer context of the turn
 * @param {object} input.meta         call meta of the turn
 * @param {string} input.tenantId
 * @param {string} input.message      the person's message
 * @param {object} input.situation    understanding of the turn
 * @param {object} [input.previous]   previous case state (activeSkills)
 * @returns {Promise<{skills: object[], evidence: object[], active: object[], newlyActivated: object[], trace: object}>}
 */
async function selectTurnSkills({
  ctx,
  meta,
  tenantId,
  message,
  situation = {},
  previous = null,
  llm = require('./llm-client'),
  env = process.env,
}) {
  const started = Date.now();
  const config = settings(env);
  const empty = (status, extra = {}) => ({
    ...noSkills(status),
    trace: { source: 'skills', status, hitCount: 0, ms: Date.now() - started, ...extra },
  });
  if (!config.enabled) return empty('skipped');
  const call = (action, params) => ctx.call(action, params, { meta });

  let result;
  let visible;
  const query = [message, situation.concern].filter(Boolean).join('\n').slice(0, 1500);
  try {
    [result, visible] = await Promise.all([
      call('skill-index.search', {
        text: query,
        tenantId,
        domains: turnDomains(situation),
        limit: CANDIDATES,
      }),
      call('skills.visibleFor', { tenantId }),
    ]);
  } catch (error) {
    return isMissingService(error)
      ? empty('skipped')
      : empty('unavailable', { error: error.message });
  }
  if (!visible.length) return empty('missing');

  const candidates = applyOverrides(result?.candidates || [], visible);
  const ranked = result?.mode === 'lexical';
  const eligible = ranked ? candidates : candidates.filter((c) => c.score >= config.minScore);
  const carried = keptSkills(previous, visible, candidates, situation);
  const carriedKeys = new Set(carried.map(keyOf));
  // K9: a carried skill the search returns again is chosen anew together with the fresh
  // candidates, so a loose pick of an earlier turn does not stay for the whole case. A carried skill
  // the search does not return ("und jetzt?") stays with its procedure.
  const recheck = candidates.filter((c) => carriedKeys.has(keyOf(c)));
  const recheckKeys = new Set(recheck.map(keyOf));
  const kept = carried.filter((skill) => !recheckKeys.has(keyOf(skill)));
  const fresh = eligible.filter((c) => !carriedKeys.has(keyOf(c)));
  const { chosen, decidedBy } = recheck.length
    ? await recheckCarried({
        recheck,
        fresh,
        room: MAX_ACTIVE - kept.length,
        message,
        situation,
        tenantId,
        ctx,
        llm,
      })
    : await chooseFresh({
        fresh,
        room: MAX_ACTIVE - kept.length,
        ranked,
        config,
        message,
        situation,
        tenantId,
        ctx,
        llm,
      });

  const loaded = (
    await Promise.all(
      [...kept, ...chosen].map((skill) =>
        call('skills.forUse', {
          scope: skill.scope,
          name: skill.name,
          ...(skill.tenantId ? { tenantId: skill.tenantId } : {}),
          forTenantId: tenantId,
        }).catch(() => null)
      )
    )
  ).filter(Boolean);
  const newKeys = new Set(chosen.map(keyOf).filter((key) => !carriedKeys.has(key)));
  return {
    skills: loaded.map(promptView),
    evidence: skillEvidence(loaded),
    active: loaded.map(refOf),
    newlyActivated: loaded.filter((skill) => newKeys.has(keyOf(skill))).map(refOf),
    trace: {
      source: 'skills',
      status: loaded.length ? 'available' : 'missing',
      hitCount: loaded.length,
      ms: Date.now() - started,
      mode: result?.mode || 'none',
      decidedBy,
      kept: kept.length + chosen.filter((c) => carriedKeys.has(keyOf(c))).length,
      candidates: candidates.map((c) => ({ id: keyOf(c), score: c.score })),
    },
  };
}

/** The result of a turn without skills. */
function noSkills(status = 'skipped') {
  return {
    skills: [],
    evidence: [],
    active: [],
    newlyActivated: [],
    trace: { source: 'skills', status, hitCount: 0, ms: 0 },
  };
}

/** Names every used skill with origin and version, once, at the end of the answer. */
function attributionNote(skills = []) {
  if (!skills.length) return '';
  const items = skills.map(
    (skill) => `${skill.name} v${skill.version} (${ORIGIN_LABELS[skill.origin] || skill.origin})`
  );
  return `${items.length === 1 ? 'Genutzter Skill' : 'Genutzte Skills'}: ${items.join('; ')}`;
}

const escapePattern = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
const SKILL_REFERENCE = 'der hinterlegten Vorgehensbeschreibung';
const ATTRIBUTION_PREFIXES = ['Genutzter Skill:', 'Genutzte Skills:'];
// Mentions this close together ("A v1 und B v1", "A v1, B v1") read as one reference.
const JOINED_GAP = 5;
const CITATION_PREFIX = 24;

// Spans of the exact identifiers of the given skills ("Skill <name> v<version>", optionally
// followed by the origin label in parentheses), adjacent mentions merged.
function mentionSpans(text, skills) {
  const origins = Object.values(ORIGIN_LABELS).map(escapePattern).join('|');
  const mention = new RegExp(
    skills
      .map(
        (skill) =>
          String.raw`(?:Skills?\s+)?${escapePattern(skill.name)}\s+v${escapePattern(skill.version)}(?!\d)(?:\s*\((?:${origins})\))?`
      )
      .join('|'),
    'gu'
  );
  const spans = [];
  for (const match of text.matchAll(mention)) {
    const span = { start: match.index, end: match.index + match[0].length };
    const last = spans.at(-1);
    const gap = last ? text.slice(last.end, span.start) : '';
    if (last && gap.length <= JOINED_GAP && !/[.;:!?()\n]/u.test(gap)) last.end = span.end;
    else spans.push(span);
  }
  return spans;
}

// A parenthesis that holds nothing but a short lead-in and the mention is the mention's citation.
function citation(text, span) {
  const open = text.lastIndexOf('(', span.start);
  const lead = open < 0 ? '' : text.slice(open + 1, span.start);
  const close = span.end + (text.slice(span.end).length - text.slice(span.end).trimStart().length);
  if (open < 0 || text[close] !== ')' || lead.length > CITATION_PREFIX || /[()\n]/u.test(lead))
    return null;
  let start = open;
  while (start > 0 && /[ \t]/u.test(text[start - 1])) start -= 1;
  return { start, end: close + 1 };
}

/**
 * Skill identifiers the answer names in its text despite the rule give way to a neutral
 * reference, a parenthesis that only cites a skill goes; the attribution at the end names every
 * used skill (user decision 19.12. after the Zweitprüfer replay: "Nach Skill rollen-aufgaben-… v1
 * liegt …" in the body). A format rule on the exact identifiers of this turn's skills.
 */
function withoutSkillNames(responseText = '', skills = []) {
  const text = String(responseText || '');
  if (!text || !skills.length) return text;
  const body = text
    .split('\n')
    .filter((line) => !ATTRIBUTION_PREFIXES.some((prefix) => line.trim().startsWith(prefix)))
    .join('\n');
  let result = '';
  let at = 0;
  for (const span of mentionSpans(body, skills)) {
    if (span.start < at) continue;
    const cited = citation(body, span);
    result += cited ? body.slice(at, cited.start) : body.slice(at, span.start) + SKILL_REFERENCE;
    at = cited ? cited.end : span.end;
  }
  return (result + body.slice(at)).replace(/\n{3,}/gu, '\n\n').trim();
}

/** Announces skills that became active in this conversation (counted once per conversation). */
function announceActivations(broker, { newlyActivated = [], tenantId, conversationId }) {
  for (const skill of newlyActivated) {
    broker?.emit?.('skills.activated', { ...skill, forTenantId: tenantId, conversationId });
  }
}

module.exports = {
  SKILL_RULES,
  applyOverrides,
  announceActivations,
  attributionNote,
  withoutSkillNames,
  noSkills,
  promptView,
  selectTurnSkills,
  skillEvidence,
  settings,
  turnDomains,
};
