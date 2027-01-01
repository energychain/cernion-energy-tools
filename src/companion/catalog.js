'use strict';

// Application catalog of the CET Companion: what exploring an application taught about it. Per
// tenant and connection: the entries of its main menu (path of labels, whether an entry opens a
// view or starts an action, what happened when it was opened) and the views (masks) behind them
// (title, search criteria, buttons, result columns, the ways to reach them). Data only, no
// knowledge of a particular application; the companion reads screens and fills it.

const crypto = require('node:crypto');

const ENTRY_PREFIX = 'cme:';
const MASK_PREFIX = 'cmk:';
// "released" is noted when the person releases an entry; it is not sent as an opening.
const OPENING_RESULTS = Object.freeze([
  'opened',
  'dialog_cancelled',
  'not_opened',
  'failed',
  'closed',
]);
const MAX_PATH = 8;
const MAX_LABEL = 160;
const MAX_ITEMS = 30;
const MAX_EVENTS = 20;
const MAX_ROUTES = 5;
const MAX_LOG = 100;
const MAX_ROUTE_MASKS = 200;
const MAX_SEARCH_BY = 10;
// A run of six or more digits looks like an identifier value (meter point, contract, …). The
// catalog belongs to the connection and every person of the tenant sees it, so learned searches
// keep only labels; an item carrying such a run is dropped rather than stored. Format rule.
const VALUE_LIKE = /\d{6,}/u;

function clip(value, max = MAX_LABEL) {
  const text = String(value ?? '')
    .replace(/\s+/gu, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function hash(...parts) {
  return crypto.createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 32);
}

function normal(label) {
  return clip(label).toLowerCase();
}

/** A menu path as stored: labels clipped, empty ones dropped, at most MAX_PATH levels. */
function cleanPath(path) {
  return (Array.isArray(path) ? path : [])
    .map((label) => clip(label))
    .filter(Boolean)
    .slice(0, MAX_PATH);
}

function sameText(a, b) {
  return normal(a) === normal(b);
}

function samePath(a = [], b = []) {
  return a.length === b.length && a.every((label, i) => sameText(label, b[i]));
}

function entryId(tenantId, connectionKey, path) {
  const key = cleanPath(path).map(normal).join('\u0001');
  return `${ENTRY_PREFIX}${hash(tenantId, String(connectionKey).toLowerCase(), key)}`;
}

function maskId(tenantId, connectionKey, title) {
  return `${MASK_PREFIX}${hash(tenantId, String(connectionKey).toLowerCase(), normal(title))}`;
}

/** A menu entry as read from the screen, merged into what the catalog already holds. */
function mergeEntry(existing, incoming, { tenantId, connectionKey, now }) {
  const path = cleanPath(incoming.path);
  return {
    ...existing,
    _id: entryId(tenantId, connectionKey, path),
    type: 'catalog_entry',
    tenantId,
    connectionKey,
    path,
    kind: incoming.kind === 'group' ? 'group' : 'entry',
    // An entry once judged to start an action stays so: a later, laxer reading never opens it.
    // Only the person can release it as a view (releaseEntry).
    opens: entryOpens(existing, incoming),
    reason: clip(incoming.reason, 300) || existing?.reason || '',
    status: existing?.status || 'seen',
    events: existing?.events || [],
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
}

function entryOpens(existing, incoming) {
  if (incoming.kind === 'group') return null;
  if (existing?.releasedBy) return 'view';
  return strictestOpens(existing?.opens, incoming.opens || null);
}

/** The person says an entry only opens a view: from now on it may be opened while exploring. */
function releaseEntry(entry, { userId, now }) {
  return {
    ...entry,
    opens: 'view',
    releasedBy: userId || 'person',
    releasedAt: now,
    events: [...(entry.events || []), { at: now, result: 'released' }].slice(-MAX_EVENTS),
    updatedAt: now,
  };
}

// action beats unclear beats view; anything unknown counts as unclear.
function strictestOpens(before, after) {
  const rank = { view: 0, unclear: 1, action: 2 };
  const known = [before, after].filter((value) => value != null);
  if (!known.length) return 'unclear';
  return known
    .map((value) => (value in rank ? value : 'unclear'))
    .reduce((a, b) => (rank[b] > rank[a] ? b : a), 'view');
}

/** Notes one opening of an entry (or why it was not opened) on the entry. */
function noteOpening(entry, { result, note, maskTitle, now }) {
  const event = {
    at: now,
    result,
    ...(note ? { note: clip(note, 300) } : {}),
    ...(maskTitle ? { mask: clip(maskTitle) } : {}),
  };
  const status = result === 'closed' ? entry.status : result;
  return { ...entry, status, events: [...(entry.events || []), event].slice(-MAX_EVENTS) };
}

function cleanCriteria(criteria) {
  return (
    (Array.isArray(criteria) ? criteria : [])
      .slice(0, MAX_ITEMS)
      // "Datum:" and "Datum" are the same criterion.
      .map((item) => {
        const label = clip(item?.label);
        return {
          label: label.endsWith(':') ? label.slice(0, -1).trimEnd() : label,
          input: clip(item?.input, 20) || 'other',
        };
      })
      .filter((item) => item.label)
  );
}

function cleanLabels(values, max = MAX_ITEMS) {
  return (Array.isArray(values) ? values : [])
    .map((value) => clip(value))
    .filter(Boolean)
    .slice(0, max);
}

/** One learned search of a view: which field and button found an identifier kind. No values. */
function cleanSearch(item) {
  const search = {
    idKind: clip(item?.idKind, 40),
    field: clip(item?.field),
    button: clip(item?.button),
    buttonColour: clip(item?.buttonColour, 20) || null,
    resultColumns: cleanLabels(item?.resultColumns),
    worked: item?.worked === true,
    at: clip(item?.at, 40) || null,
  };
  const labels = [
    search.idKind,
    search.field,
    search.button,
    search.buttonColour,
    ...search.resultColumns,
  ];
  if (!search.idKind || !search.field) return null;
  return labels.some((label) => label && VALUE_LIKE.test(label)) ? null : search;
}

/** Learned searches merged: the newest per identifier kind and field, at most MAX_SEARCH_BY. */
function mergeSearchBy(existing = [], incoming = []) {
  const key = (search) => `${normal(search.idKind)}\u0000${normal(search.field)}`;
  const byKey = new Map(existing.map((search) => [key(search), search]));
  for (const item of Array.isArray(incoming) ? incoming : []) {
    const search = cleanSearch(item);
    if (!search) continue;
    byKey.delete(key(search));
    byKey.set(key(search), search);
  }
  return [...byKey.values()].slice(-MAX_SEARCH_BY);
}

function addRoute(routes, route) {
  if (routes.some((known) => known.via === route.via && samePath(known.path, route.path))) {
    return routes;
  }
  return [...routes, route].slice(-MAX_ROUTES);
}

/** A view as described after opening it, merged with what the catalog knew about it. */
function mergeMask(existing, mask, { tenantId, connectionKey, path, via, searchTerm, now }) {
  const title = clip(mask.title);
  let routes = existing?.routes || [];
  if (via === 'search' && searchTerm) {
    routes = addRoute(routes, { via: 'search', path: [clip(searchTerm)] });
  } else if (path?.length) {
    routes = addRoute(routes, { via: 'menu', path: cleanPath(path) });
  }
  return {
    ...existing,
    _id: maskId(tenantId, connectionKey, title),
    type: 'catalog_mask',
    tenantId,
    connectionKey,
    title,
    kind: clip(mask.kind, 20) || existing?.kind || 'other',
    criteria: mask.criteria?.length ? cleanCriteria(mask.criteria) : existing?.criteria || [],
    buttons: mask.buttons?.length ? cleanLabels(mask.buttons) : existing?.buttons || [],
    columns: mask.columns?.length ? cleanLabels(mask.columns) : existing?.columns || [],
    features: mask.features?.length ? cleanLabels(mask.features, 8) : existing?.features || [],
    summary: clip(mask.summary, 500) || existing?.summary || '',
    searchBy: mergeSearchBy(existing?.searchBy, mask.searchBy),
    routes,
    opened: (existing?.opened || 0) + 1,
    createdAt: existing?.createdAt || now,
    lastSeenAt: now,
  };
}

function publicEntry(doc) {
  return {
    id: doc._id.slice(ENTRY_PREFIX.length),
    path: doc.path,
    kind: doc.kind,
    opens: doc.opens,
    reason: doc.reason,
    status: doc.status,
    ...(doc.releasedBy ? { released: true } : {}),
    lastEvent: doc.events?.at(-1) || null,
    updatedAt: doc.updatedAt,
  };
}

function publicMask(doc) {
  return {
    id: doc._id.slice(MASK_PREFIX.length),
    title: doc.title,
    kind: doc.kind,
    criteria: doc.criteria,
    buttons: doc.buttons,
    columns: doc.columns,
    features: doc.features,
    summary: doc.summary,
    searchBy: doc.searchBy || [],
    routes: doc.routes,
    opened: doc.opened,
    lastSeenAt: doc.lastSeenAt,
  };
}

/** Every opening noted on the entries, newest first: the exploration log. */
function openingLog(entries) {
  return entries
    .flatMap((doc) => (doc.events || []).map((event) => ({ path: doc.path, ...event })))
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, MAX_LOG);
}

/** The catalog as the companion and the person see it. */
function view(entryDocs, maskDocs) {
  const byPath = (a, b) => a.path.join(' › ').localeCompare(b.path.join(' › '), 'de');
  const entries = entryDocs.map(publicEntry).sort(byPath);
  return {
    entries,
    masks: maskDocs.map(publicMask).sort((a, b) => a.title.localeCompare(b.title, 'de')),
    // Entries that were not opened because they may start something: for the person to look at.
    forPerson: entries.filter((entry) => entry.kind === 'entry' && entry.opens !== 'view'),
    log: openingLog(entryDocs),
  };
}

const SCREEN_EFFECTS = Object.freeze(['reads', 'writes', 'unknown']);
const MAX_SCREEN_BUTTONS = 30;

// Labels only: a label carrying an identifier-like run of digits is left out (format rule).
const labelOnly = (value, max) => {
  const label = clip(value, max);
  return label && !VALUE_LIKE.test(label) ? label : '';
};

/**
 * The view the person shows right now, as the catalog knows it, for a turn in their case: title,
 * menu route, what the view is for, its search criteria, columns and learned searches, and the
 * buttons with colour and effect as the companion judged them. CET does not read colours itself;
 * whether a button writes is the companion's judgement for this application. No data values.
 */
function screenView(maskDoc, screen = {}) {
  const title = labelOnly(screen.maskTitle || maskDoc?.title);
  if (!title) return null;
  const route = (maskDoc?.routes || []).find((item) => item.via === 'menu');
  const menuPath = cleanPath(screen.menuPath?.length ? screen.menuPath : route?.path)
    .map((label) => labelOnly(label))
    .filter(Boolean);
  const buttons = (Array.isArray(screen.buttons) ? screen.buttons : [])
    .map((button) => ({
      label: labelOnly(button?.label),
      colour: clip(button?.colour, 20) || null,
      effect: SCREEN_EFFECTS.includes(button?.effect) ? button.effect : 'unknown',
    }))
    .filter((button) => button.label)
    .slice(0, MAX_SCREEN_BUTTONS);
  return {
    title,
    menuPath,
    known: Boolean(maskDoc),
    kind: maskDoc?.kind || null,
    summary: maskDoc?.summary ? labelOnly(maskDoc.summary, 500) : '',
    criteria: (maskDoc?.criteria || []).map((item) => labelOnly(item.label)).filter(Boolean),
    columns: (maskDoc?.columns || []).map((label) => labelOnly(label)).filter(Boolean),
    searchBy: (maskDoc?.searchBy || []).map((item) => ({
      idKind: item.idKind,
      field: item.field,
      button: item.button || null,
    })),
    buttons: buttons.length
      ? buttons
      : (maskDoc?.buttons || [])
          .map((label) => ({ label: labelOnly(label), colour: null, effect: 'unknown' }))
          .filter((button) => button.label),
  };
}

const ROUTE_SCHEMA = {
  type: 'object',
  properties: {
    maskTitle: { type: 'string' },
    reason: { type: 'string' },
  },
  required: ['maskTitle'],
};

/** Asks which known view a goal like "öffne die Übertragungen" means. */
function buildRoutePrompt(goal, masks) {
  const list = masks
    .slice(0, MAX_ROUTE_MASKS)
    .map((mask) => {
      const what = [
        mask.summary,
        mask.criteria?.length ? `sucht nach ${mask.criteria.map((c) => c.label).join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('; ');
      const detail = what ? ` – ${what}` : '';
      return `- „${mask.title}“${detail}`;
    })
    .join('\n');
  return [
    'Eine Person möchte in einer Anwendung eine bestimmte Ansicht öffnen. Bekannt sind diese Ansichten:',
    list,
    `Wunsch der Person: ${clip(goal, 1000)}`,
    'Welche Ansicht ist gemeint? Antworte in "maskTitle" mit ihrem Titel wörtlich wie in der Liste (ohne Anführungszeichen) und mit einem kurzen Satz in "reason". Ist keine davon gemeint oder ist es nicht eindeutig, ist "maskTitle" leer.',
  ].join('\n');
}

const QUOTES = '„“”"';

// The view the model named, by its title; the model names the view, it does not count.
function readRoute(data, masks) {
  let wanted = clip(data?.maskTitle).toLowerCase();
  while (wanted && QUOTES.includes(wanted.charAt(0))) wanted = wanted.slice(1);
  while (wanted && QUOTES.includes(wanted.at(-1))) wanted = wanted.slice(0, -1);
  const mask = wanted
    ? masks.slice(0, MAX_ROUTE_MASKS).find((item) => item.title.toLowerCase() === wanted)
    : null;
  return { mask: mask || null, reason: clip(data?.reason, 300) };
}

module.exports = {
  SCREEN_EFFECTS,
  ENTRY_PREFIX,
  MASK_PREFIX,
  OPENING_RESULTS,
  MAX_PATH,
  ROUTE_SCHEMA,
  buildRoutePrompt,
  cleanPath,
  entryId,
  maskId,
  mergeEntry,
  mergeMask,
  mergeSearchBy,
  noteOpening,
  openingLog,
  publicEntry,
  publicMask,
  readRoute,
  screenView,
  releaseEntry,
  strictestOpens,
  view,
};
