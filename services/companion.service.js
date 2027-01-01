'use strict';

/**
 * CET Companion Service
 *
 * Server side of the CET Companion, a supervised assistant that runs next to an application
 * window the user shares in the browser (usually a RemoteApp over RDP). The companion client
 * (separate repository) owns the RDP session, shows every proposed step to the user and only
 * sends input after the user confirms it. This service never touches the remote application:
 * it reads screenshots through the LLM facade, stores the building blocks the user taught
 * together with the screen states they start and end in, and keeps a step journal.
 *
 * A block (Baustein) is a short sequence of steps that starts in one named screen state and
 * ends in another. Blocks fit together where one block's end state is the next one's start
 * state. States and blocks belong to one connection (connectionKey), because a block for one
 * system is not valid for another. A state is stored as a name plus visible, stable features,
 * never as a screenshot and without the data shown on screen.
 *
 * Off unless COMPANION_ENABLED=true. Screenshots go to the vision provider
 * (LLM_VISION_PROVIDER, otherwise LLM_PROVIDER) and are not stored.
 *
 * A flow (Ablauf) runs blocks of one connection in a fixed order, always their active versions.
 * It must run by hand three times in a row with every step confirmed and nothing corrected; the
 * person then confirms (approveFlow) and only then may it run automatically with the pauses of
 * the latest run. Flows approved after a single run before this rule keep their approval for
 * these block versions. Input values are never stored.
 *
 * A case conversation may start an approved flow without asking (createJob, called by the case
 * turn): the person's companion claims the job, runs the flow automatically and hands the
 * downloaded files into the case; the case chat then hears how it went. The input values the
 * case named stay on the job only until it is finished.
 *
 * Exploring an application fills its catalog (per connection): the entries of its main menu,
 * whether each opens a view or starts an action, every opening, and the views behind them with
 * their search criteria and the ways to reach them. "Open view X" then needs no recording.
 *
 * Persistence: PouchDB at data/companion/ (doc prefixes cb: blocks, cs: states, cf: flows,
 * cr: flow runs, cj: journal, cjb: jobs, cme: catalog menu entries, cmk: catalog views).
 *
 * Actions:
 *   analyze         POST   /api/companion/screen/analyze
 *   createBlock     POST   /api/companion/blocks
 *   listBlocks      GET    /api/companion/blocks
 *   getBlock        GET    /api/companion/blocks/:id
 *   deleteBlock     DELETE /api/companion/blocks/:id
 *   activateBlock   POST   /api/companion/blocks/:id/activate
 *   markReturnPath  POST   /api/companion/blocks/:id/return-path
 *   mergeState      POST   /api/companion/states/:id/merge
 *   addStateVariant POST   /api/companion/states/:id/variants
 *   forgetVariants  POST   /api/companion/states/:id/variants/forget
 *   compareBlocks   POST   /api/companion/blocks/compare
 *   listStates      GET    /api/companion/states
 *   deleteState     DELETE /api/companion/states/:id
 *   createFlow      POST   /api/companion/flows
 *   listFlows       GET    /api/companion/flows
 *   getFlow         GET    /api/companion/flows/:id
 *   deleteFlow      DELETE /api/companion/flows/:id
 *   markFlowReadOnly POST  /api/companion/flows/:id/read-only
 *   approveFlow     POST   /api/companion/flows/:id/approve
 *   startFlowRun    POST   /api/companion/flows/:id/runs
 *   finishFlowRun   POST   /api/companion/flows/:id/runs/:runId/finish
 *   listFlowRuns    GET    /api/companion/flows/:id/runs
 *   recordRunEvents POST   /api/companion/flows/:id/runs/:runId/events
 *   catalogEntries  POST   /api/companion/catalog/entries
 *   catalogOpening  POST   /api/companion/catalog/openings
 *   releaseEntry    POST   /api/companion/catalog/entries/release
 *   getCatalog      GET    /api/companion/catalog
 *   forgetCatalog   DELETE /api/companion/catalog
 *   routeToMask     POST   /api/companion/catalog/route
 *   recordStep      POST   /api/companion/sessions/:sessionId/steps
 *   listSteps       GET    /api/companion/sessions/:sessionId/steps
 *   createJob       (internal: a case turn queues an approved flow)
 *   nextJob         GET    /api/companion/jobs/next
 *   addJobFile      POST   /api/companion/jobs/:jobId/files
 *   finishJob       POST   /api/companion/jobs/:jobId/finish
 *   screenTurn      POST   /api/companion/cases/:caseId/screen-turns
 *   reportJobStall  POST   /api/companion/jobs/:jobId/stalled
 */

const crypto = require('node:crypto');
const { MoleculerClientError, MoleculerError } = require('moleculer').Errors;
const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { getTenantId } = require('../src/tenant-context');
const llm = require('../src/llm-client');
const screen = require('../src/companion/screen');
const compare = require('../src/companion/compare');
const flows = require('../src/companion/flows');
const jobs = require('../src/companion/jobs');
const catalog = require('../src/companion/catalog');
const runEvents = require('../src/companion/run-events');

// What each analyze task needs besides the image; [task, missing(params), message, code].
const ANALYZE_NEEDS = [
  ['next_step', (p) => !p.goal, 'next_step needs a goal.', 'GOAL_REQUIRED'],
  ['locate', (p) => !p.target, 'locate needs a target.', 'TARGET_REQUIRED'],
  ['instruct', (p) => !p.instruction, 'instruct needs the instruction.', 'INSTRUCTION_REQUIRED'],
  ['verify', (p) => !p.expectation, 'verify needs an expectation.', 'EXPECTATION_REQUIRED'],
  [
    'fill_fields',
    (p) => !p.values?.length,
    'fill_fields needs the case values.',
    'VALUES_REQUIRED',
  ],
  [
    'describe_point',
    (p) => !p.point || p.point.x >= p.screen.width || p.point.y >= p.screen.height,
    'describe_point needs a point on the screen.',
    'POINT_REQUIRED',
  ],
];

function checkAnalyzeParams(p) {
  for (const [task, missing, message, code] of ANALYZE_NEEDS) {
    if (p.task === task && missing(p)) throw new MoleculerClientError(message, 422, code);
  }
}

const OPENAPI_TAG = 'Companion';
const BLOCK_PREFIX = 'cb:';
const STATE_PREFIX = 'cs:';
const JOURNAL_PREFIX = 'cj:';
const FLOW_PREFIX = 'cf:';
const RUN_PREFIX = 'cr:';
const MAX_FLOW_BLOCKS = 30;
const MAX_RUNS_LISTED = 50;
// Flows one case may start together as a group of jobs (createJob group).
const MAX_GROUP = 5;
// Vision answers of one run (see finishFlowRun).
const VISION_COUNT = { type: 'number', integer: true, min: 0, max: 100000, convert: true };
const VISION_MS = { type: 'number', min: 0, max: 600000, convert: true, optional: true };
const RUN_EVENT_INDEX = {
  type: 'number',
  integer: true,
  min: 0,
  max: 999,
  convert: true,
  optional: true,
};
const ABANDON_SWEEP_MS = 5 * 60 * 1000;
const RUN_EVENT_MS = { type: 'number', min: 0, max: 86400000, convert: true, optional: true };
// How long one screen reading may take: below the minute a proxy in front of CET waits.
const VISION_CALL_MS = 55 * 1000;

// The vision call ran out of time (the client's own limit or the HTTP request's).
function visionTimedOut(err) {
  return (
    err?.code === 'ECONNABORTED' ||
    err?.code === 'ETIMEDOUT' ||
    String(err?.message || '').startsWith('LLM timeout after')
  );
}
// PouchDB find returns 25 documents unless a limit is given.
const FIND_LIMIT = 10000;
const MAX_IMAGE_BASE64 = 14 * 1024 * 1024;
// A screen turn without a question of the person: what the view shows and the next step there.
const SCREEN_TURN_QUESTION =
  'Das ist der Bildschirm, den ich gerade in diesem Fall vor mir habe. Was siehst du, was bedeutet es für den Fall, und was ist der nächste Schritt?';
// The case chat takes at most 4000 characters per message (chat-deliveries).
const SCREEN_TURN_MIRROR_MAX = 4000;
const MAX_STEPS = 100;
const STEP_KINDS = Object.freeze([
  'proposed',
  'confirmed',
  'rejected',
  'executed',
  'user_took_over',
  'failed',
  'note',
]);
const SESSION_ID = { type: 'string', pattern: /^[A-Za-z0-9_-]{8,64}$/ };
const CONNECTION_KEY = { type: 'string', min: 1, max: 300, trim: true };
const MAX_FEATURES = 8;
// Further ways a state was seen (e.g. a main page with or without its task list): learned when
// the user confirms a state that was not recognised. Only view features, never data values.
const MAX_VARIANTS = 3;
const CATALOG_LABEL = { type: 'string', min: 1, max: 160, trim: true };
const CATALOG_PATH = { type: 'array', min: 1, max: catalog.MAX_PATH, items: CATALOG_LABEL };
const CATALOG_LABELS = {
  type: 'array',
  optional: true,
  max: 30,
  items: { type: 'string', max: 160 },
};
const CONNECTION_QUERY = {
  name: 'connectionKey',
  in: 'query',
  required: true,
  schema: { type: 'string', example: 'rds.example.test / ||Abrechnung' },
};
const FEATURE_LIST = {
  type: 'array',
  max: MAX_FEATURES,
  items: { type: 'string', max: 200 },
};
const STATE_FIELDS = {
  name: { type: 'string', min: 1, max: 120, trim: true },
  features: {
    type: 'array',
    optional: true,
    max: MAX_FEATURES,
    items: { type: 'string', max: 200 },
  },
  description: { type: 'string', optional: true, max: 500 },
};
// A block's start or end: an existing state (id) or a new one (name, features, description).
const STATE_REF = {
  type: 'object',
  props: {
    id: { type: 'uuid', optional: true },
    name: { ...STATE_FIELDS.name, optional: true },
    features: STATE_FIELDS.features,
    description: STATE_FIELDS.description,
  },
};

function enabled() {
  return String(process.env.COMPANION_ENABLED || '').toLowerCase() === 'true';
}

function nowIso() {
  return new Date().toISOString();
}

function actorOf(ctx) {
  const userId = ctx.meta?.authUser?.userId || ctx.meta?.apiToken?.userId || null;
  if (!ctx.meta?.authUser && !ctx.meta?.apiToken) {
    throw new MoleculerClientError('Authentication required.', 401, 'AUTH_REQUIRED');
  }
  return userId;
}

// The caller as the case store sees them: tenant, person, roles and clearance. A companion
// token need not carry an energy role; it reaches only the person's own cases (checked by the
// callers), with the case store's tenant and clearance checks.
function casePrincipal(ctx) {
  const { tenantId, userId } = guard(ctx);
  if (!tenantId || !userId)
    throw new MoleculerClientError('A token of a CET person is required.', 403, 'PERSON_REQUIRED');
  const auth = ctx.meta?.authUser || ctx.meta?.apiToken || {};
  return {
    tenantId,
    actorId: userId,
    roles: require('../src/auth-role-helpers').extractCallerRoles(ctx),
    clearance: Array.isArray(auth.sensitivityFlags) ? auth.sensitivityFlags : [],
  };
}

function guard(ctx) {
  if (!enabled()) {
    throw new MoleculerClientError('Companion is not enabled.', 404, 'COMPANION_DISABLED');
  }
  return { tenantId: getTenantId(ctx), userId: actorOf(ctx) };
}

const BLOCK_STEP = {
  type: 'object',
  props: {
    action: {
      type: 'object',
      props: {
        type: { type: 'enum', values: screen.ACTION_TYPES.filter((t) => t !== 'none') },
        key: { type: 'string', optional: true, max: 40 },
        text: { type: 'string', optional: true, max: 500 },
        replace: { type: 'boolean', optional: true },
        variable: { type: 'string', optional: true, pattern: /^[A-Za-z]\w{0,39}$/ },
        direction: { type: 'enum', values: ['up', 'down'], optional: true },
        // scroll: the element to scroll to; replay scrolls until it is visible.
        until: { type: 'string', optional: true, max: 300 },
      },
    },
    target: { type: 'string', optional: true, max: 300 },
    // Position and screen size when the step was recorded; replay passes it to locate as `near`.
    hint: {
      type: 'object',
      optional: true,
      props: {
        x: { type: 'number', integer: true, min: 0, convert: true },
        y: { type: 'number', integer: true, min: 0, convert: true },
        width: { type: 'number', integer: true, min: 1, convert: true },
        height: { type: 'number', integer: true, min: 1, convert: true },
      },
    },
    note: { type: 'string', optional: true, max: 500 },
    // A button's colour when the step was recorded; a replay that finds another colour asks.
    colour: { type: 'enum', values: screen.COLOURS, optional: true },
  },
};

function publicState(doc) {
  return {
    id: doc._id.slice(STATE_PREFIX.length),
    connectionKey: doc.connectionKey,
    name: doc.name,
    features: doc.features || [],
    variants: doc.variants || [],
    description: doc.description || '',
  };
}

function cleanFeatures(features) {
  return (features || []).map((feature) => feature.trim()).filter(Boolean);
}

// Same features regardless of order and case: the same way of seeing a state.
function featureKey(features) {
  return cleanFeatures(features)
    .map((feature) => feature.toLowerCase())
    .sort()
    .join('\n');
}

// Adds feature lists to a state's variants: no duplicates (also not of its own features),
// the newest MAX_VARIANTS are kept.
function withVariants(doc, lists) {
  const seen = new Set([featureKey(doc.features)]);
  const variants = [];
  for (const list of [...(doc.variants || []), ...lists]) {
    const clean = cleanFeatures(list);
    const key = featureKey(clean);
    if (!clean.length || seen.has(key)) continue;
    seen.add(key);
    variants.push(clean);
  }
  return variants.slice(-MAX_VARIANTS);
}

function publicBlock(doc, states = new Map()) {
  const stateOf = (id) => {
    const state = states.get(id);
    return state ? publicState(state) : { id, name: null, features: [], description: '' };
  };
  return {
    id: doc._id.slice(BLOCK_PREFIX.length),
    connectionKey: doc.connectionKey,
    name: doc.name,
    description: doc.description || '',
    start: stateOf(doc.startStateId),
    end: stateOf(doc.endStateId),
    steps: doc.steps,
    variables: doc.variables || [],
    // Blocks recorded before versions existed are version 1 and active.
    version: doc.version || 1,
    active: doc.active !== false,
    // A return path (Rückweg) works from any screen of the connection and ends in its end state.
    fromAnywhere: doc.fromAnywhere === true,
    createdBy: doc.createdBy || null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

// Names are compared without case, quote marks, punctuation and extra spaces: a stray quote
// mark typed into a state name must not split one screen state into two.
function nameKey(name) {
  return String(name)
    .toLocaleLowerCase('de')
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function sameName(a, b) {
  return nameKey(a) === nameKey(b);
}

// Versions of one block: same connection, same name (case-insensitive).
function versionsOf(blocks, name) {
  return blocks
    .filter((doc) => sameName(doc.name, name))
    .sort((a, b) => (b.version || 1) - (a.version || 1));
}

function validateBlockSteps(steps) {
  const variables = new Set();
  for (const [index, step] of steps.entries()) {
    const { action } = step;
    const needsTarget = ['click', 'double_click', 'right_click'].includes(action.type);
    if (needsTarget && !String(step.target || '').trim()) {
      throw new MoleculerClientError(
        `Step ${index + 1}: a click needs a target description.`,
        422,
        'INVALID_BLOCK'
      );
    }
    if (action.type === 'key' && !screen.normalizeKey(action.key)) {
      throw new MoleculerClientError(`Step ${index + 1}: key not allowed.`, 422, 'INVALID_BLOCK');
    }
    if (action.type === 'type') {
      if (Boolean(action.text) === Boolean(action.variable)) {
        throw new MoleculerClientError(
          `Step ${index + 1}: typing needs either text or a variable.`,
          422,
          'INVALID_BLOCK'
        );
      }
      if (action.variable) variables.add(action.variable);
    }
  }
  return [...variables];
}

module.exports = {
  name: 'companion',

  // REST paths below are relative to /api/companion (without this, the gateway would prefix
  // the service name a second time).
  settings: { rest: '/companion' },

  mixins: [
    createPouchDbLifecycleMixin({
      dbPathEnvVar: 'COMPANION_DB_PATH',
      defaultDbPath: './data/companion',
      indexes: [
        ['tenantId', 'type'],
        ['tenantId', 'sessionId'],
        // running flow runs of all tenants, for the abandoned-run sweep
        ['type', 'status'],
      ],
    }),
  ],

  // Every few minutes: runs that logged steps and then went silent for 30 minutes are marked
  // abandoned; a job they carried out fails, and its case chat hears where the run stood.
  started() {
    this.abandonTimer = setInterval(() => {
      this.sweepAbandonedRuns().catch((err) =>
        this.logger.warn(`Companion abandoned-run sweep failed: ${err.message}`)
      );
    }, ABANDON_SWEEP_MS);
    this.abandonTimer.unref?.();
  },

  stopped() {
    clearInterval(this.abandonTimer);
  },

  actions: {
    analyze: {
      rest: 'POST /screen/analyze',
      params: {
        task: { type: 'enum', values: screen.TASKS },
        image: { type: 'string', min: 16, max: MAX_IMAGE_BASE64 },
        mimeType: { type: 'enum', values: ['image/png', 'image/jpeg', 'image/webp'] },
        screen: {
          type: 'object',
          props: {
            width: { type: 'number', integer: true, min: 16, max: 8192, convert: true },
            height: { type: 'number', integer: true, min: 16, max: 8192, convert: true },
          },
        },
        goal: { type: 'string', optional: true, max: 1000 },
        target: { type: 'string', optional: true, max: 300 },
        instruction: { type: 'string', optional: true, max: 1000 },
        expectation: { type: 'string', optional: true, max: 1500 },
        purpose: { type: 'enum', values: ['click', 'type', 'scroll'], optional: true },
        point: {
          type: 'object',
          optional: true,
          props: {
            x: { type: 'number', integer: true, min: 0, convert: true },
            y: { type: 'number', integer: true, min: 0, convert: true },
          },
        },
        near: {
          type: 'object',
          optional: true,
          props: {
            x: { type: 'number', integer: true, min: 0, convert: true },
            y: { type: 'number', integer: true, min: 0, convert: true },
          },
        },
        history: { type: 'array', optional: true, max: 50, items: { type: 'string', max: 300 } },
        // capture_state: the connection's known states, so a screen seen before is recognised.
        knownStates: {
          type: 'array',
          optional: true,
          max: 60,
          items: {
            type: 'object',
            props: {
              id: { type: 'string', max: 64 },
              name: { type: 'string', max: 120 },
              features: { ...FEATURE_LIST, optional: true },
              variants: { type: 'array', optional: true, max: MAX_VARIANTS, items: FEATURE_LIST },
            },
          },
        },
        // instruct: a block is being recorded, so "fertig" can mean ending it.
        blockOpen: { type: 'boolean', optional: true },
        // menu_entries: the opened menu path, and the views wanted first.
        path: {
          type: 'array',
          optional: true,
          max: catalog.MAX_PATH,
          items: { type: 'string', max: 160 },
        },
        targets: { type: 'array', optional: true, max: 20, items: { type: 'string', max: 160 } },
        menu: { type: 'string', optional: true, max: 200 },
        // read_values: the fields or columns asked for most.
        wanted: { type: 'array', optional: true, max: 20, items: { type: 'string', max: 160 } },
        // fill_fields: the values of the person's case to assign to input fields.
        values: {
          type: 'array',
          optional: true,
          max: 20,
          items: {
            type: 'object',
            props: {
              kind: { type: 'string', optional: true, max: 80 },
              entity: { type: 'string', optional: true, max: 200 },
              value: { type: 'string', min: 1, max: 120 },
            },
          },
        },
      },
      openapi: {
        summary: 'Read a shared application screen and propose one step (CET Companion)',
        description:
          "Reads a screenshot of the window the user shares in the CET Companion. Tasks: describe (summary, text, operable elements), locate (find a described element), describe_point (name the element under a click, for recording blocks), capture_state (name the current screen state with stable features and match it against the connection's known states; no data values), next_step (propose exactly one input step toward a goal), instruct (classify a chat message as instruction, goal, question, block_start, block_end or block_next (end the recorded block and begin the next where it ends); for an instruction return exactly the steps it names, as target descriptions), verify (check that an expectation such as a field value is visible), fill_fields (find the input fields the given case values belong in, by their labels; the companion offers to enter them), menu_entries (read the entries of the application's main menu below the given path, or where a collapsed menu unfolds; judge for each entry whether it opens a view, starts an action or is unclear), describe_mask (an opened view: an open dialog and how to cancel it, title, search criteria, buttons, result columns, the close cross of its tab inside the application, recognisable features, the colour of each button (buttonColours); no data), read_values (what an opened view shows, value by value: labelled fields, the visible rows of its list with their columns, a status message, its buttons with their colour; each value keeps its place as provenance; a longer list is read in parts). locate and describe_point also name a button's colour. The service never executes input; every proposed step needs the user's confirmation in the companion. The screenshot goes to the vision provider and is not stored.",
        tags: [OPENAPI_TAG],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['task', 'image', 'mimeType', 'screen'],
                properties: {
                  task: { type: 'string', enum: screen.TASKS, example: 'locate' },
                  image: { type: 'string', format: 'byte', description: 'Base64 screenshot' },
                  mimeType: {
                    type: 'string',
                    enum: ['image/png', 'image/jpeg', 'image/webp'],
                    example: 'image/png',
                  },
                  screen: {
                    type: 'object',
                    properties: {
                      width: { type: 'integer', example: 1280 },
                      height: { type: 'integer', example: 800 },
                    },
                  },
                  goal: { type: 'string', example: 'Öffne die Vertragssuche.' },
                  target: { type: 'string', example: "Menüpunkt 'Vertrag' in der Menüleiste" },
                  instruction: {
                    type: 'string',
                    description: 'describe: question; instruct: the chat message',
                    example: 'Fülle das Feld Zählpunkt mit 12345 aus',
                  },
                  purpose: {
                    type: 'string',
                    enum: ['click', 'type', 'scroll'],
                    description:
                      'locate: type = find the input field itself, not its label; scroll = a point inside the scrollable content. describe_point: scroll = describe the scrolled area, not the entry under the point.',
                  },
                  expectation: {
                    type: 'string',
                    description: 'verify only: what should be visible',
                    example: 'Im Feld „Zählpunkt“ steht genau „12345“.',
                  },
                  point: {
                    type: 'object',
                    properties: { x: { type: 'integer' }, y: { type: 'integer' } },
                  },
                  near: {
                    type: 'object',
                    description: 'locate only: where the element was when recorded (a hint)',
                    properties: { x: { type: 'integer' }, y: { type: 'integer' } },
                  },
                  history: { type: 'array', items: { type: 'string' } },
                  knownStates: {
                    type: 'array',
                    description: 'capture_state only: known states of the connection',
                    items: {
                      type: 'object',
                      properties: {
                        id: { type: 'string' },
                        name: { type: 'string', example: 'Abrechnung: Vertragssuche' },
                        features: { type: 'array', items: { type: 'string' } },
                        variants: {
                          type: 'array',
                          description: 'further feature lists the state was seen with',
                          items: { type: 'array', items: { type: 'string' } },
                        },
                      },
                    },
                  },
                  blockOpen: {
                    type: 'boolean',
                    description: 'instruct only: a block is currently being recorded',
                  },
                  path: {
                    type: 'array',
                    description:
                      'menu_entries only: labels of the menu groups opened so far (empty: top level)',
                    items: { type: 'string' },
                    example: ['Marktkommunikation'],
                  },
                  menu: {
                    type: 'string',
                    description:
                      'menu_entries only: which menu is meant when the application has several',
                    example: 'das eingeklappte Menü am linken Rand',
                  },
                  targets: {
                    type: 'array',
                    description: 'menu_entries only: views to explore first',
                    items: { type: 'string' },
                  },
                  wanted: {
                    type: 'array',
                    description: 'read_values only: fields or columns to read in any case',
                    items: { type: 'string' },
                    example: ['Marktlokation', 'Gültig ab'],
                  },
                  values: {
                    type: 'array',
                    description:
                      'fill_fields only: values of the case (GET /cases/{caseId}/values) to assign to input fields',
                    items: {
                      type: 'object',
                      properties: {
                        kind: { type: 'string', example: 'Marktlokations-ID' },
                        entity: { type: 'string' },
                        value: { type: 'string' },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const p = ctx.params;
        checkAnalyzeParams(p);
        const bytes = Buffer.from(p.image, 'base64');
        const size = screen.pngSize(bytes);
        if (size && (size.width !== p.screen.width || size.height !== p.screen.height)) {
          throw new MoleculerClientError(
            'screen size does not match the image.',
            422,
            'SCREEN_SIZE_MISMATCH'
          );
        }
        const mode = screen.coordinateMode();
        const prompt = screen.buildPrompt(p.task, p, p.screen, mode);
        const startedAt = Date.now();
        let raw;
        try {
          raw = await llm.describeImage({ data: bytes, mimeType: p.mimeType }, prompt, {
            tenantId,
            logger: this.logger,
            maxTokens: screen.maxTokens(p.task),
            // Below the time a proxy in front of CET waits, and not repeated: a second try
            // would outlast it.
            timeoutMs: VISION_CALL_MS,
            maxRetries: 1,
          });
        } catch (err) {
          if (err instanceof MoleculerError) throw err;
          if (visionTimedOut(err)) {
            this.logger.warn('companion: vision call timed out', { task: p.task });
            throw new MoleculerError('Vision model did not answer in time.', 504, 'VISION_TIMEOUT');
          }
          this.logger.warn('companion: vision provider failed', {
            task: p.task,
            status: err.response?.status ?? err.status ?? null,
            code: err.code ?? null,
            message: String(err.message || '').slice(0, 200),
          });
          throw new MoleculerError('Vision provider failed.', 502, 'VISION_FAILED');
        }
        const result = screen.interpret(p.task, raw, p.screen, mode, p);
        if (!result.ok || result.cut) {
          // Length only, never the content (screen data): shows whether the output limit was hit.
          this.logger.warn('companion: vision answer unreadable or cut off', {
            task: p.task,
            chars: String(raw || '').length,
            maxTokens: screen.maxTokens(p.task),
            cut: Boolean(result.cut),
          });
        }
        if (!result.ok) {
          throw new MoleculerError('Vision model answer was unreadable.', 502, result.error);
        }
        const { ok: _ok, ...body } = result;
        return { task: p.task, ...body, ms: Date.now() - startedAt };
      },
    },

    createBlock: {
      rest: 'POST /blocks',
      params: {
        connectionKey: CONNECTION_KEY,
        name: { type: 'string', min: 1, max: 120, trim: true },
        description: { type: 'string', optional: true, max: 2000 },
        start: STATE_REF,
        end: STATE_REF,
        steps: { type: 'array', min: 1, max: MAX_STEPS, items: BLOCK_STEP },
        fromAnywhere: { type: 'boolean', optional: true },
      },
      openapi: {
        summary: 'Save a building block the user taught the CET Companion',
        description:
          'A block is a short list of steps between a start and an end screen state of one connection. Start and end are either an existing state (id) or a new one (name, features, description); a new state whose name already exists for the connection reuses that state, so blocks fit together through shared states. Steps carry target descriptions, not screen positions; typed values are literal text or a named variable asked for when the block runs. Passwords and screenshots are never stored. Blocks are not edited: saving under an existing name of the connection adds a new, inactive version (previousId names the active one to compare with); POST /blocks/compare compares two versions and POST /blocks/:id/activate makes one active. fromAnywhere marks a return path (Rückweg) that works from any screen, e.g. back to the main page; a new version keeps the mark of the previous one unless fromAnywhere is given.',
        tags: [OPENAPI_TAG],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['connectionKey', 'name', 'start', 'end', 'steps'],
                properties: {
                  connectionKey: { type: 'string', example: 'rds.example.test / ||Abrechnung' },
                  name: { type: 'string', example: 'Vertragssuche öffnen' },
                  description: {
                    type: 'string',
                    example: 'Öffnet die Vertragssuche über das Menü Vertrag.',
                  },
                  start: {
                    type: 'object',
                    example: { name: 'Abrechnung: Startseite', features: ['Menüleiste'] },
                  },
                  end: { type: 'object', example: { id: '0f9c2a1e-3b7d-4c55-9d1e-2a6b8c4d5e6f' } },
                  steps: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['action'],
                      properties: {
                        action: { type: 'object', example: { type: 'click' } },
                        target: { type: 'string', example: "Menü 'Vertrag'" },
                        hint: {
                          type: 'object',
                          example: { x: 350, y: 160, width: 1280, height: 800 },
                        },
                        colour: {
                          type: 'string',
                          enum: screen.COLOURS,
                          description: "a button's colour when recorded",
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId, userId } = guard(ctx);
        const { connectionKey } = ctx.params;
        const steps = ctx.params.steps.map((step) => ({
          ...step,
          action: {
            ...step.action,
            ...(step.action.key ? { key: screen.normalizeKey(step.action.key) } : {}),
          },
        }));
        const variables = validateBlockSteps(steps);
        const start = await this.resolveState(ctx.params.start, {
          tenantId,
          connectionKey,
          userId,
        });
        const end = await this.resolveState(ctx.params.end, { tenantId, connectionKey, userId });
        // Recording a block again under its name adds a version instead of a second block. The
        // active version stays active until the user has compared and chosen.
        const versions = versionsOf(
          await this.findDocs(tenantId, 'block', connectionKey),
          ctx.params.name
        );
        const previous = versions.find((doc) => doc.active !== false) || versions[0] || null;
        const at = nowIso();
        const doc = {
          _id: `${BLOCK_PREFIX}${crypto.randomUUID()}`,
          type: 'block',
          tenantId,
          connectionKey,
          name: ctx.params.name,
          description: ctx.params.description || '',
          startStateId: start._id.slice(STATE_PREFIX.length),
          endStateId: end._id.slice(STATE_PREFIX.length),
          steps,
          variables,
          version: versions.length ? (versions[0].version || 1) + 1 : 1,
          active: versions.length === 0,
          fromAnywhere: ctx.params.fromAnywhere ?? previous?.fromAnywhere === true,
          createdBy: userId,
          createdAt: at,
          updatedAt: at,
        };
        await this.db.put(doc);
        return {
          ...publicBlock(
            doc,
            new Map([
              [doc.startStateId, start],
              [doc.endStateId, end],
            ])
          ),
          previousId: previous ? previous._id.slice(BLOCK_PREFIX.length) : null,
        };
      },
    },

    listBlocks: {
      rest: 'GET /blocks',
      params: { connectionKey: { ...CONNECTION_KEY, optional: true } },
      openapi: {
        summary: "List the tenant's CET Companion blocks, optionally of one connection",
        description:
          'Every version is listed with version, active and the number of versions of its name; a companion shows the active ones.',
        tags: [OPENAPI_TAG],
        parameters: [
          {
            name: 'connectionKey',
            in: 'query',
            required: false,
            schema: { type: 'string', example: 'rds.example.test / ||Abrechnung' },
          },
        ],
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const { connectionKey } = ctx.params;
        const [blocks, states] = await Promise.all([
          this.findDocs(tenantId, 'block', connectionKey),
          this.findDocs(tenantId, 'state', connectionKey),
        ]);
        const byId = new Map(states.map((doc) => [doc._id.slice(STATE_PREFIX.length), doc]));
        return {
          blocks: blocks
            .map((doc) => ({
              ...publicBlock(doc, byId),
              versions: blocks.filter(
                (other) =>
                  other.connectionKey === doc.connectionKey && sameName(other.name, doc.name)
              ).length,
            }))
            .sort((a, b) => a.name.localeCompare(b.name, 'de') || b.version - a.version),
        };
      },
    },

    getBlock: {
      rest: 'GET /blocks/:id',
      params: { id: { type: 'uuid' } },
      openapi: {
        summary: 'Get one CET Companion block with its start and end state',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const doc = await this.loadOwned(BLOCK_PREFIX, ctx.params.id, tenantId);
        const states = await this.findDocs(tenantId, 'state', doc.connectionKey);
        return publicBlock(
          doc,
          new Map(states.map((state) => [state._id.slice(STATE_PREFIX.length), state]))
        );
      },
    },

    deleteBlock: {
      rest: 'DELETE /blocks/:id',
      params: { id: { type: 'uuid' } },
      openapi: {
        summary: 'Delete a CET Companion block (its states stay for other blocks)',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const doc = await this.loadOwned(BLOCK_PREFIX, ctx.params.id, tenantId);
        await this.db.remove(doc);
        // Deleting the active version makes the newest remaining one active.
        let activated = null;
        if (doc.active !== false) {
          const [next] = versionsOf(
            await this.findDocs(tenantId, 'block', doc.connectionKey),
            doc.name
          );
          if (next) {
            await this.db.put({ ...next, active: true, updatedAt: nowIso() });
            activated = next._id.slice(BLOCK_PREFIX.length);
          }
        }
        return { deleted: true, id: ctx.params.id, activated };
      },
    },

    activateBlock: {
      rest: 'POST /blocks/:id/activate',
      params: { id: { type: 'uuid' } },
      openapi: {
        summary: 'Make one version of a CET Companion block the active one',
        description:
          'The other versions with the same name in the connection become inactive; they stay for later comparisons.',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const doc = await this.loadOwned(BLOCK_PREFIX, ctx.params.id, tenantId);
        const at = nowIso();
        const versions = versionsOf(
          await this.findDocs(tenantId, 'block', doc.connectionKey),
          doc.name
        );
        for (const other of versions) {
          const active = other._id === doc._id;
          if ((other.active !== false) !== active) {
            await this.db.put({ ...other, active, updatedAt: at });
          }
        }
        return { activated: ctx.params.id, version: doc.version || 1 };
      },
    },

    markReturnPath: {
      rest: 'POST /blocks/:id/return-path',
      params: { id: { type: 'uuid' }, enabled: { type: 'boolean' } },
      openapi: {
        summary: 'Mark a CET Companion block as return path (Rückweg) or unmark it',
        description:
          "A return path works from any screen of the connection and ends in its end state, e.g. the main page. Its start state is not checked; it is skipped when the end state is already on screen and repeated (at most three rounds) until the end state is reached. Flows bridge a gap with it where it ends in the next block's start state, and a stuck flow can return with it. The mark applies to all versions of the block.",
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['enabled'],
                properties: { enabled: { type: 'boolean' } },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const doc = await this.loadOwned(BLOCK_PREFIX, ctx.params.id, tenantId);
        const { enabled } = ctx.params;
        const versions = versionsOf(
          await this.findDocs(tenantId, 'block', doc.connectionKey),
          doc.name
        );
        const at = nowIso();
        for (const version of versions) {
          if ((version.fromAnywhere === true) !== enabled) {
            await this.db.put({ ...version, fromAnywhere: enabled, updatedAt: at });
          }
        }
        return {
          id: ctx.params.id,
          name: doc.name,
          fromAnywhere: enabled,
          versions: versions.length,
        };
      },
    },

    compareBlocks: {
      rest: 'POST /blocks/compare',
      params: { baseId: { type: 'uuid' }, candidateId: { type: 'uuid' } },
      openapi: {
        summary: 'Compare two recordings of a CET Companion block',
        description:
          'Shows where a block is imprecise: steps both recordings agree on are stable; a step whose target is described differently, sits elsewhere or types something else is unsharp; steps only one recording has are missing or added. Steps are aligned by action and recorded position; whether two different target descriptions mean the same element is judged by the language model. Also reports whether start and end state are the same.',
        tags: [OPENAPI_TAG],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['baseId', 'candidateId'],
                properties: {
                  baseId: { type: 'string', format: 'uuid' },
                  candidateId: { type: 'string', format: 'uuid' },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const base = await this.loadOwned(BLOCK_PREFIX, ctx.params.baseId, tenantId);
        const candidate = await this.loadOwned(BLOCK_PREFIX, ctx.params.candidateId, tenantId);
        if (base.connectionKey !== candidate.connectionKey) {
          throw new MoleculerClientError(
            'Blocks belong to different connections.',
            422,
            'BLOCK_CONNECTION_MISMATCH'
          );
        }
        const states = await this.findDocs(tenantId, 'state', base.connectionKey);
        const nameOf = new Map(states.map((doc) => [doc._id.slice(STATE_PREFIX.length), doc.name]));
        const rows = compare.alignSteps(base.steps, candidate.steps);
        const pairs = compare.pairsToJudge(rows, base.steps, candidate.steps);
        let judged = true;
        let judgements = new Map();
        if (pairs.length) {
          try {
            const data = await llm.generateStructured(
              compare.JUDGE_SCHEMA,
              compare.buildJudgePrompt(pairs),
              { tenantId, logger: this.logger }
            );
            judgements = compare.readJudgements(data, pairs);
          } catch (err) {
            if (err.type === 'LLM_QUOTA_EXCEEDED' || err.code === 429) throw err;
            this.logger.warn('companion: block comparison judgement failed', {
              message: String(err.message || '').slice(0, 200),
            });
            judged = false;
          }
        }
        const steps = compare.compareSteps(base.steps, candidate.steps, rows, judgements);
        const stateOf = (id) => ({ id, name: nameOf.get(id) || null });
        return {
          base: { id: ctx.params.baseId, version: base.version || 1, name: base.name },
          candidate: {
            id: ctx.params.candidateId,
            version: candidate.version || 1,
            name: candidate.name,
          },
          start: {
            same: base.startStateId === candidate.startStateId,
            base: stateOf(base.startStateId),
            candidate: stateOf(candidate.startStateId),
          },
          end: {
            same: base.endStateId === candidate.endStateId,
            base: stateOf(base.endStateId),
            candidate: stateOf(candidate.endStateId),
          },
          steps,
          summary: compare.summarize(steps),
          // false: descriptions that differ could not be judged and count as unclear.
          judged,
        };
      },
    },

    listStates: {
      rest: 'GET /states',
      params: { connectionKey: CONNECTION_KEY },
      openapi: {
        summary: 'List the known screen states of one connection',
        description:
          'States are what blocks start and end in. The companion passes them to capture_state so a screen that was seen before is recognised as the same state.',
        tags: [OPENAPI_TAG],
        parameters: [
          {
            name: 'connectionKey',
            in: 'query',
            required: true,
            schema: { type: 'string', example: 'rds.example.test / ||Abrechnung' },
          },
        ],
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const states = await this.findDocs(tenantId, 'state', ctx.params.connectionKey);
        return {
          states: states.map(publicState).sort((a, b) => a.name.localeCompare(b.name, 'de')),
        };
      },
    },

    deleteState: {
      rest: 'DELETE /states/:id',
      params: { id: { type: 'uuid' } },
      openapi: {
        summary: 'Delete a screen state that no block uses any more',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const doc = await this.loadOwned(STATE_PREFIX, ctx.params.id, tenantId);
        const blocks = await this.findDocs(tenantId, 'block', doc.connectionKey);
        const users = blocks.filter(
          (block) => block.startStateId === ctx.params.id || block.endStateId === ctx.params.id
        );
        if (users.length) {
          throw new MoleculerClientError(
            `State is used by ${users.length} block(s).`,
            409,
            'STATE_IN_USE',
            { blocks: users.map((block) => block.name) }
          );
        }
        await this.db.remove(doc);
        return { deleted: true, id: ctx.params.id };
      },
    },

    mergeState: {
      rest: 'POST /states/:id/merge',
      params: { id: { type: 'uuid' }, into: { type: 'uuid' } },
      openapi: {
        summary: 'Merge a duplicate screen state into another one of the same connection',
        description:
          'For two states that describe the same screen (e.g. recorded twice under slightly different names). Every block version that starts or ends in the duplicate now uses the other state; the duplicate is deleted. Steps of the blocks are not changed.',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['into'],
                properties: { into: { type: 'string', format: 'uuid' } },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const { id, into } = ctx.params;
        if (id === into) {
          throw new MoleculerClientError(
            'A state cannot be merged into itself.',
            422,
            'SAME_STATE'
          );
        }
        const duplicate = await this.loadOwned(STATE_PREFIX, id, tenantId);
        const target = await this.loadOwned(STATE_PREFIX, into, tenantId);
        if (duplicate.connectionKey !== target.connectionKey) {
          throw new MoleculerClientError(
            'States belong to different connections.',
            422,
            'STATE_CONNECTION_MISMATCH'
          );
        }
        const at = nowIso();
        const blocks = await this.findDocs(tenantId, 'block', duplicate.connectionKey);
        let changed = 0;
        for (const block of blocks) {
          if (block.startStateId !== id && block.endStateId !== id) continue;
          await this.db.put({
            ...block,
            startStateId: block.startStateId === id ? into : block.startStateId,
            endStateId: block.endStateId === id ? into : block.endStateId,
            updatedAt: at,
          });
          changed += 1;
        }
        // The duplicate described the same screen: how it was seen is kept as a variant.
        const variants = withVariants(target, [duplicate.features, ...(duplicate.variants || [])]);
        if (variants.length !== (target.variants || []).length) {
          await this.db.put({ ...target, variants, updatedAt: at });
        }
        await this.db.remove(duplicate);
        return { merged: id, into, name: target.name, blocks: changed };
      },
    },

    addStateVariant: {
      rest: 'POST /states/:id/variants',
      params: { id: { type: 'uuid' }, features: { ...FEATURE_LIST, min: 1 } },
      openapi: {
        summary: 'Remember a further way a screen state looks',
        description:
          'For a state the user confirmed although it was not recognised (e.g. a main page that sometimes shows a task list and sometimes not). The features of the screen as seen now are kept as a variant; capture_state then also recognises the state by them. At most 3 variants are kept (the newest); features only, no data values.',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['features'],
                properties: {
                  features: {
                    type: 'array',
                    items: { type: 'string' },
                    example: ['Kopfzeile Hauptseite', 'Menü Vertrag', 'Reiter Start'],
                  },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const doc = await this.loadOwned(STATE_PREFIX, ctx.params.id, tenantId);
        if (!cleanFeatures(ctx.params.features).length) {
          throw new MoleculerClientError('A variant needs features.', 422, 'FEATURES_REQUIRED');
        }
        const key = featureKey(ctx.params.features);
        const known = [doc.features, ...(doc.variants || [])].some(
          (list) => featureKey(list) === key
        );
        if (known) return { added: false, state: publicState(doc) };
        const updated = {
          ...doc,
          variants: withVariants(doc, [ctx.params.features]),
          updatedAt: nowIso(),
        };
        await this.db.put(updated);
        return { added: true, state: publicState(updated) };
      },
    },

    forgetVariants: {
      rest: 'POST /states/:id/variants/forget',
      params: { id: { type: 'uuid' }, features: { ...FEATURE_LIST, optional: true } },
      openapi: {
        summary: 'Forget a learned variant of a screen state, or all of them',
        description:
          'With features: forgets that variant (e.g. one remembered by mistake). Without: forgets all variants; the state is then recognised by its own features only.',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: { features: { type: 'array', items: { type: 'string' } } },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const doc = await this.loadOwned(STATE_PREFIX, ctx.params.id, tenantId);
        const drop = ctx.params.features ? featureKey(ctx.params.features) : null;
        const variants = drop
          ? (doc.variants || []).filter((list) => featureKey(list) !== drop)
          : [];
        const forgotten = (doc.variants || []).length - variants.length;
        if (!forgotten) return { forgotten: 0, state: publicState(doc) };
        const updated = { ...doc, variants, updatedAt: nowIso() };
        await this.db.put(updated);
        return { forgotten, state: publicState(updated) };
      },
    },

    createFlow: {
      rest: 'POST /flows',
      params: {
        connectionKey: CONNECTION_KEY,
        name: { type: 'string', min: 1, max: 120, trim: true },
        description: { type: 'string', optional: true, max: 2000 },
        blocks: {
          type: 'array',
          min: 1,
          max: MAX_FLOW_BLOCKS,
          items: { type: 'string', min: 1, max: 120, trim: true },
        },
        // A return path that brings any screen to the first block's start state.
        prepare: { type: 'string', optional: true, max: 120, trim: true },
        // A return path that runs after the last block and restores the origin (e.g. the main
        // page), so the next run can start further on.
        finish: { type: 'string', optional: true, max: 120, trim: true },
      },
      openapi: {
        summary: 'Save a flow: building blocks of one connection in a fixed order',
        description:
          "A flow names its blocks; each run uses the active version of every block. Saving under an existing flow name of the connection replaces that flow. The answer lists gaps, where a block ends in another state than the next one starts in; a flow with gaps can be saved but a run will stop there. A flow must run by hand three times in a row with every step confirmed and nothing corrected (learning counts them), and the person must then approve it (POST /flows/:id/approve), before it may run automatically; changing its blocks, or a new active version of one of them, starts the count again. Input values (e.g. a market location id) are asked for at run time and never stored. prepare names a return path that runs first and brings any screen to the first block's start state (e.g. the desktop); it is part of runs and approval like a block. finish names a return path that runs after the last block and restores the origin (e.g. the main page); a later run whose screen already shows the start of a later block skips the blocks before it (result skipped).",
        tags: [OPENAPI_TAG],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['connectionKey', 'name', 'blocks'],
                properties: {
                  connectionKey: { type: 'string', example: 'rds.example.test / ||Abrechnung' },
                  name: { type: 'string', example: 'Verträge eines Anschlusses herunterladen' },
                  description: { type: 'string' },
                  blocks: {
                    type: 'array',
                    items: { type: 'string' },
                    example: ['Vertragssuche öffnen', 'Zählpunkt suchen', 'Verträge herunterladen'],
                  },
                  prepare: { type: 'string', example: 'Zum Desktop' },
                  finish: { type: 'string', example: 'Zur Hauptseite' },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId, userId } = guard(ctx);
        const { connectionKey } = ctx.params;
        const blockDocs = await this.findDocs(tenantId, 'block', connectionKey);
        const unknown = ctx.params.blocks.filter(
          (name) => !blockDocs.some((doc) => sameName(doc.name, name))
        );
        if (unknown.length) {
          throw new MoleculerClientError(
            `Unknown block(s): ${unknown.join(', ')}.`,
            422,
            'UNKNOWN_BLOCK',
            { blocks: unknown }
          );
        }
        // Store the names as the blocks are named, not as typed.
        const blocks = ctx.params.blocks.map(
          (name) => blockDocs.find((doc) => sameName(doc.name, name)).name
        );
        const returnPathNamed = (name, type) => {
          if (!name) return null;
          const doc = blockDocs.find((d) => d.active !== false && sameName(d.name, name));
          if (doc?.fromAnywhere !== true) {
            throw new MoleculerClientError(
              `“${name}” is not a return path of this connection.`,
              422,
              type
            );
          }
          return doc.name;
        };
        const prepare = returnPathNamed(ctx.params.prepare, 'PREPARE_NOT_RETURN_PATH');
        const finish = returnPathNamed(ctx.params.finish, 'FINISH_NOT_RETURN_PATH');
        const existing = (await this.findDocs(tenantId, 'flow', connectionKey)).find((doc) =>
          sameName(doc.name, ctx.params.name)
        );
        const at = nowIso();
        const sameBlocks =
          existing &&
          existing.blocks.length === blocks.length &&
          existing.blocks.every((name, index) => sameName(name, blocks[index])) &&
          sameName(existing.prepare || '', prepare || '') &&
          sameName(existing.finish || '', finish || '');
        const doc = {
          ...(existing || {
            _id: `${FLOW_PREFIX}${crypto.randomUUID()}`,
            type: 'flow',
            tenantId,
            connectionKey,
            createdBy: userId,
            createdAt: at,
          }),
          name: ctx.params.name,
          description: ctx.params.description || '',
          blocks,
          prepare,
          finish,
          // Another order or other blocks: the manual runs have to be repeated.
          approval: sameBlocks ? existing.approval || null : null,
          learning: sameBlocks ? existing.learning || null : null,
          updatedAt: at,
        };
        await this.db.put(doc);
        return { ...(await this.flowView(doc, tenantId)), replaced: Boolean(existing) };
      },
    },

    listFlows: {
      rest: 'GET /flows',
      params: { connectionKey: CONNECTION_KEY },
      openapi: {
        summary: 'List the flows of one connection',
        description:
          'Each flow with its blocks (active versions), gaps, inputs and whether it may run automatically.',
        tags: [OPENAPI_TAG],
        parameters: [
          {
            name: 'connectionKey',
            in: 'query',
            required: true,
            schema: { type: 'string', example: 'rds.example.test / ||Abrechnung' },
          },
        ],
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const flows = await this.findDocs(tenantId, 'flow', ctx.params.connectionKey);
        const views = [];
        for (const doc of flows) views.push(await this.flowView(doc, tenantId, { steps: false }));
        views.sort((a, b) => a.name.localeCompare(b.name, 'de'));
        return { flows: views };
      },
    },

    getFlow: {
      rest: 'GET /flows/:id',
      params: { id: { type: 'uuid' } },
      openapi: {
        summary: 'Get one flow with the steps of its active block versions',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const doc = await this.loadOwned(FLOW_PREFIX, ctx.params.id, tenantId);
        return this.flowView(doc, tenantId);
      },
    },

    deleteFlow: {
      rest: 'DELETE /flows/:id',
      params: { id: { type: 'uuid' } },
      openapi: {
        summary: 'Delete a flow and its run log (its blocks stay)',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const doc = await this.loadOwned(FLOW_PREFIX, ctx.params.id, tenantId);
        const runs = await this.findDocs(tenantId, 'flow_run', null, { flowId: ctx.params.id });
        for (const run of runs) await this.db.remove(run);
        await this.db.remove(doc);
        return { deleted: true, id: ctx.params.id, runs: runs.length };
      },
    },

    // A routine may only start flows that merely read: the person says so per flow, for its
    // current block versions; steps that confirm, delete or open for editing rule it out.
    markFlowReadOnly: {
      rest: 'POST /flows/:id/read-only',
      params: { id: { type: 'uuid' }, readOnly: { type: 'boolean' } },
      openapi: {
        summary: 'Mark a flow as only reading (or take the mark back)',
        description:
          'The person confirms that the flow only reads (searches, opens, downloads) and changes nothing. The mark holds for the current block versions; any new version, or a changed list of blocks, removes it. Refused (422 READ_ONLY_BLOCKED, with the steps) when a step double-clicks or presses Enter or Delete, and (422 FLOW_INCOMPLETE) while blocks are missing. readOnly=false takes the mark back.',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['readOnly'],
                properties: { readOnly: { type: 'boolean' } },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId, userId } = guard(ctx);
        const doc = await this.loadOwned(FLOW_PREFIX, ctx.params.id, tenantId);
        const at = nowIso();
        if (!ctx.params.readOnly) {
          const { readOnly: _r, ...rest } = doc;
          await this.db.put({ ...rest, updatedAt: at });
          return this.flowView(await this.db.get(doc._id), tenantId);
        }
        const view = await this.flowView(doc, tenantId);
        if (view.missing.length) {
          throw new MoleculerClientError('Blocks are missing.', 422, 'FLOW_INCOMPLETE', {
            missing: view.missing,
          });
        }
        if (view.readOnlyBlockers.length) {
          throw new MoleculerClientError(
            'A step double-clicks or presses Enter or Delete.',
            422,
            'READ_ONLY_BLOCKED',
            { blockers: view.readOnlyBlockers }
          );
        }
        const mark = flows.readOnlyMark(view, { by: userId, at });
        await this.db.put({ ...doc, readOnly: mark, updatedAt: at });
        return this.flowView(await this.db.get(doc._id), tenantId);
      },
    },

    // A flow that is not approved yet becomes automatable only by the person: after enough manual
    // runs in a row without correction (see flows.LEARN_RUNS) they confirm it here.
    approveFlow: {
      rest: 'POST /flows/:id/approve',
      params: { id: { type: 'uuid' } },
      openapi: {
        summary: 'Let a learned flow run by itself',
        description:
          'The person confirms that the flow may run automatically. Only after three manual runs in a row of the current block versions in which every step was confirmed and nothing was corrected (learning.ready in the flow); the approval then uses the pauses of the latest of these runs and names all three runs. Refused (409 NOT_LEARNED) before that. A flow that is already automatable is returned unchanged.',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
      },
      async handler(ctx) {
        const { tenantId, userId } = guard(ctx);
        const doc = await this.loadOwned(FLOW_PREFIX, ctx.params.id, tenantId);
        const view = await this.flowView(doc, tenantId);
        if (view.automatable) return view;
        if (!view.learning?.ready || !doc.learning?.pauses) {
          throw new MoleculerClientError(
            'The flow has not run often enough without correction.',
            409,
            'NOT_LEARNED',
            { learning: view.learning }
          );
        }
        const at = nowIso();
        const { learning: _l, ...rest } = doc;
        const runIds = view.learning.runIds;
        await this.db.put({
          ...rest,
          approval: {
            runId: runIds[runIds.length - 1],
            at,
            by: userId,
            blockIds: doc.learning.blockIds,
            pauses: doc.learning.pauses,
            learnedFrom: runIds,
          },
          updatedAt: at,
        });
        return this.flowView(await this.db.get(doc._id), tenantId);
      },
    },

    startFlowRun: {
      rest: 'POST /flows/:id/runs',
      params: {
        id: { type: 'uuid' },
        mode: { type: 'enum', values: ['manual', 'auto'] },
        // The job a case queued, when the run carries it out: its log then names the job.
        jobId: { type: 'uuid', optional: true },
      },
      openapi: {
        summary: 'Start a run of a flow, by hand or automatically',
        description:
          'manual: the user confirms every step; the companion records how long the user looked at each step before confirming. auto: only once the flow is approved for the same block versions; the steps are confirmed after the recorded pauses, the user can stop at any time and any deviation hands control back. The answer holds the blocks to run and, for auto, the pauses. Input values are not sent to or stored by the server.',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['mode'],
                properties: {
                  mode: { type: 'string', enum: ['manual', 'auto'] },
                  jobId: {
                    type: 'string',
                    format: 'uuid',
                    description: 'The job this run carries out (claimed by the same person).',
                  },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId, userId } = guard(ctx);
        const flow = await this.loadOwned(FLOW_PREFIX, ctx.params.id, tenantId);
        const view = await this.flowView(flow, tenantId);
        if (view.missing.length) {
          throw new MoleculerClientError(
            `Block(s) no longer available: ${view.missing.join(', ')}.`,
            409,
            'FLOW_BLOCK_MISSING',
            { blocks: view.missing }
          );
        }
        const { mode } = ctx.params;
        if (mode === 'auto' && !view.automatable) {
          throw new MoleculerClientError(
            'This flow (with these block versions) has not been run by hand completely yet.',
            409,
            'FLOW_NOT_APPROVED'
          );
        }
        const job = ctx.params.jobId
          ? await this.claimedJob(ctx.params.jobId, tenantId, userId)
          : null;
        if (job && job.flowId !== ctx.params.id)
          throw new MoleculerClientError('The job is for another flow.', 409, 'JOB_OTHER_FLOW');
        const at = nowIso();
        const run = {
          _id: `${RUN_PREFIX}${crypto.randomUUID()}`,
          type: 'flow_run',
          tenantId,
          flowId: ctx.params.id,
          connectionKey: flow.connectionKey,
          ...(job ? { jobId: ctx.params.jobId } : {}),
          mode,
          status: 'running',
          blocks: view.blocks.map(({ id, name, version }) => ({ id, name, version })),
          startedBy: userId,
          startedAt: at,
        };
        await this.db.put(run);
        if (job)
          await this.updateJob(job._id, (doc) => ({
            ...doc,
            runId: run._id.slice(RUN_PREFIX.length),
          }));
        return {
          runId: run._id.slice(RUN_PREFIX.length),
          mode,
          flow: view,
          ...(mode === 'auto' ? { pauses: flow.approval.pauses } : {}),
        };
      },
    },

    finishFlowRun: {
      rest: 'POST /flows/:id/runs/:runId/finish',
      params: {
        id: { type: 'uuid' },
        runId: { type: 'uuid' },
        status: { type: 'enum', values: flows.RUN_STATUSES },
        results: {
          type: 'array',
          max: MAX_FLOW_BLOCKS,
          items: { type: 'enum', values: flows.BLOCK_RESULTS },
        },
        // manual runs: per block, per step the milliseconds between showing and confirming.
        pauses: {
          type: 'array',
          optional: true,
          max: MAX_FLOW_BLOCKS,
          items: {
            type: 'array',
            max: MAX_STEPS,
            items: { type: 'number', min: 0, convert: true },
          },
        },
        // manual runs: true only if every step was confirmed by the user, none taken over.
        allConfirmed: { type: 'boolean', optional: true },
        note: { type: 'string', optional: true, max: 500 },
        // How the vision model answered during the run: calls, failed calls (5xx, timeouts),
        // and the duration of the answered calls in milliseconds.
        vision: {
          type: 'object',
          optional: true,
          strict: 'remove',
          props: {
            calls: VISION_COUNT,
            failures: VISION_COUNT,
            p50Ms: VISION_MS,
            p95Ms: VISION_MS,
            maxMs: VISION_MS,
          },
        },
      },
      openapi: {
        summary: 'Finish a flow run and record its outcome',
        description:
          'Records the status and the result of every block. A completed manual run in which every step was confirmed by the user, of the block versions that are still active, counts towards learning the flow (learning in the answer: cleanRuns of needed); any other manual run starts the count again. Of an approved flow, such a run renews the approval with the recorded pauses (each at most 10 minutes). The run log never contains input values.',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'runId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status', 'results'],
                properties: {
                  status: { type: 'string', enum: flows.RUN_STATUSES },
                  results: {
                    type: 'array',
                    items: { type: 'string', enum: flows.BLOCK_RESULTS },
                    example: ['ok', 'ok', 'ok'],
                  },
                  pauses: {
                    type: 'array',
                    items: { type: 'array', items: { type: 'number' } },
                    example: [[1200, 3400], [800], [5200, 900]],
                  },
                  allConfirmed: { type: 'boolean' },
                  note: { type: 'string' },
                  vision: {
                    type: 'object',
                    description:
                      'Vision model answers during the run (counts and durations in ms).',
                    properties: {
                      calls: { type: 'integer' },
                      failures: { type: 'integer' },
                      p50Ms: { type: 'number' },
                      p95Ms: { type: 'number' },
                      maxMs: { type: 'number' },
                    },
                    example: { calls: 84, failures: 1, p50Ms: 1900, p95Ms: 7400, maxMs: 9800 },
                  },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId, userId } = guard(ctx);
        const { id, runId, status, results, allConfirmed, note } = ctx.params;
        const flow = await this.loadOwned(FLOW_PREFIX, id, tenantId);
        const run = await this.loadOwned(RUN_PREFIX, runId, tenantId);
        if (run.flowId !== id) throw new MoleculerClientError('Not found.', 404, 'NOT_FOUND');
        if (run.status !== 'running') {
          throw new MoleculerClientError('Run is already finished.', 409, 'RUN_FINISHED');
        }
        if (results.length > run.blocks.length) {
          throw new MoleculerClientError('More results than blocks.', 422, 'INVALID_RUN');
        }
        const at = nowIso();
        const view = await this.flowView(flow, tenantId);
        const sameVersions =
          view.blocks.length === run.blocks.length &&
          view.blocks.every((block, index) => block.id === run.blocks[index].id);
        // Blocks skipped at the start (the screen already showed a later block's start) count as
        // done; their pauses come from the previous approval (or clean run) of the same versions.
        const complete =
          status === 'completed' &&
          results.length === run.blocks.length &&
          flows.approvableResults(results);
        const clean = run.mode === 'manual' && complete && allConfirmed === true && sameVersions;
        const pauses = clean
          ? this.cleanRunPauses(flow, view, run, results, ctx.params.pauses)
          : null;
        const { approved, learning } = await this.recordFlowOutcome(flow, view, run, {
          runId,
          at,
          userId,
          clean,
          pauses,
          counts: run.mode === 'manual' && sameVersions,
        });
        await this.db.put({
          ...run,
          status,
          results,
          ...(note ? { note } : {}),
          ...(ctx.params.vision ? { vision: ctx.params.vision } : {}),
          ...(run.mode === 'manual' ? { allConfirmed: allConfirmed === true } : {}),
          approved,
          // The count after this run while the flow is learned (cleanRuns 0 = started again).
          ...(learning
            ? { learning: { cleanRuns: learning.cleanRuns, needed: learning.needed } }
            : {}),
          finishedBy: userId,
          finishedAt: at,
        });
        return {
          runId,
          status,
          approved,
          automatable: approved || view.automatable,
          ...(learning ? { learning } : {}),
        };
      },
    },

    listFlowRuns: {
      rest: 'GET /flows/:id/runs',
      params: { id: { type: 'uuid' } },
      openapi: {
        summary: 'Run log of a flow (newest first, without input values)',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        await this.loadOwned(FLOW_PREFIX, ctx.params.id, tenantId);
        const runs = await this.findDocs(tenantId, 'flow_run', null, { flowId: ctx.params.id });
        return {
          runs: runs
            .map((run) => ({
              id: run._id.slice(RUN_PREFIX.length),
              mode: run.mode,
              // A run still open whose companion went silent for 30 minutes shows as abandoned.
              status: run.status === 'running' && run.abandonedAt ? 'abandoned' : run.status,
              abandonedAt: run.abandonedAt || null,
              blocks: run.blocks.map((block, index) => ({
                ...block,
                result: (run.results || [])[index] || null,
              })),
              approved: Boolean(run.approved),
              learning: run.learning || null,
              note: run.note || '',
              vision: run.vision || null,
              jobId: run.jobId || null,
              // The step log: phases with start and end, durations, outcome codes (no values).
              events: run.events || [],
              eventsDropped: run.eventsDropped || 0,
              lastEventAt: run.lastEventAt || null,
              startedBy: run.startedBy || null,
              startedAt: run.startedAt,
              finishedAt: run.finishedAt || null,
            }))
            .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
            .slice(0, MAX_RUNS_LISTED),
        };
      },
    },

    recordRunEvents: {
      rest: 'POST /flows/:id/runs/:runId/events',
      params: {
        id: { type: 'uuid' },
        runId: { type: 'uuid' },
        events: {
          type: 'array',
          min: 1,
          max: runEvents.MAX_BATCH,
          items: {
            type: 'object',
            strict: 'remove',
            props: {
              phase: { type: 'enum', values: runEvents.PHASES },
              edge: { type: 'enum', values: runEvents.EDGES },
              block: RUN_EVENT_INDEX,
              step: RUN_EVENT_INDEX,
              t: RUN_EVENT_MS,
              ms: RUN_EVENT_MS,
              visionMs: RUN_EVENT_MS,
              code: { type: 'string', optional: true, pattern: runEvents.CODE },
            },
          },
        },
      },
      openapi: {
        summary: 'Add step events to the log of a running flow run',
        description:
          'The companion reports when a phase of a block or step starts and ends (edge stall: reported as hanging): entry, block, start_check, locate, step, end_check, ask (waiting for the person). Each event names the block and step by number and may carry its duration, the vision model time and a short outcome code. No input values, screen contents or target descriptions. A long log keeps its first and its newest events.',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'runId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['events'],
                properties: {
                  events: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['phase', 'edge'],
                      properties: {
                        phase: { type: 'string', enum: runEvents.PHASES },
                        edge: { type: 'string', enum: runEvents.EDGES },
                        block: { type: 'integer' },
                        step: { type: 'integer' },
                        t: { type: 'number' },
                        ms: { type: 'number' },
                        visionMs: { type: 'number' },
                        code: { type: 'string' },
                      },
                    },
                    example: [
                      { phase: 'locate', edge: 'start', block: 1, step: 2, t: 41200 },
                      {
                        phase: 'locate',
                        edge: 'end',
                        block: 1,
                        step: 2,
                        t: 44900,
                        ms: 3700,
                        visionMs: 3400,
                        code: 'ok',
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const { id, runId, events } = ctx.params;
        const run = await this.loadOwned(RUN_PREFIX, runId, tenantId);
        if (run.flowId !== id) throw new MoleculerClientError('Not found.', 404, 'NOT_FOUND');
        if (run.status !== 'running') {
          throw new MoleculerClientError('Run is already finished.', 409, 'RUN_FINISHED');
        }
        const at = nowIso();
        // A run marked abandoned that logs again is alive after all (its job stays closed).
        const saved = await this.updateJob(run._id, (doc) => ({
          ...doc,
          ...runEvents.appendEvents(doc, events, at),
          abandonedAt: null,
        }));
        return { runId, events: saved.events.length, eventsDropped: saved.eventsDropped };
      },
    },

    catalogEntries: {
      rest: 'POST /catalog/entries',
      params: {
        connectionKey: CONNECTION_KEY,
        entries: {
          type: 'array',
          min: 1,
          max: 40,
          items: {
            type: 'object',
            props: {
              path: CATALOG_PATH,
              kind: { type: 'enum', values: ['group', 'entry'] },
              opens: { type: 'enum', values: screen.MENU_OPENS, optional: true },
              reason: { type: 'string', optional: true, max: 300 },
            },
          },
        },
      },
      openapi: {
        summary: 'Note menu entries the companion read while exploring an application',
        description:
          'Each entry is a path of menu labels (groups, then the entry) with what it does when chosen: opens a view, starts an action, or unclear. An entry once judged to start an action stays so. Entries that do not open a view are never opened by the companion and are listed for the person (GET /catalog, forPerson).',
        tags: [OPENAPI_TAG],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['connectionKey', 'entries'],
                properties: {
                  connectionKey: { type: 'string' },
                  entries: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        path: {
                          type: 'array',
                          items: { type: 'string' },
                          example: ['Marktkommunikation', 'Übertragungen verwalten'],
                        },
                        kind: { type: 'string', enum: ['group', 'entry'] },
                        opens: { type: 'string', enum: screen.MENU_OPENS },
                        reason: { type: 'string' },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const { connectionKey } = ctx.params;
        const now = new Date().toISOString();
        const saved = [];
        for (const entry of ctx.params.entries) {
          const existing = await this.catalogDoc(
            catalog.entryId(tenantId, connectionKey, entry.path)
          );
          const doc = catalog.mergeEntry(existing, entry, { tenantId, connectionKey, now });
          await this.db.put(doc);
          saved.push(catalog.publicEntry(doc));
        }
        return { saved: saved.length, entries: saved };
      },
    },

    catalogOpening: {
      rest: 'POST /catalog/openings',
      params: {
        connectionKey: CONNECTION_KEY,
        path: { ...CATALOG_PATH, optional: true },
        result: { type: 'enum', values: catalog.OPENING_RESULTS },
        note: { type: 'string', optional: true, max: 300 },
        via: { type: 'enum', values: ['menu', 'search'], optional: true },
        searchTerm: { type: 'string', optional: true, max: 160 },
        mask: {
          type: 'object',
          optional: true,
          props: {
            title: CATALOG_LABEL,
            kind: { type: 'enum', values: screen.MASK_KINDS, optional: true },
            criteria: {
              type: 'array',
              optional: true,
              max: 30,
              items: {
                type: 'object',
                props: {
                  label: { type: 'string', max: 160 },
                  input: { type: 'enum', values: screen.INPUT_KINDS, optional: true },
                },
              },
            },
            buttons: CATALOG_LABELS,
            columns: CATALOG_LABELS,
            features: CATALOG_LABELS,
            summary: { type: 'string', optional: true, max: 500 },
            searchBy: {
              type: 'array',
              optional: true,
              max: 10,
              items: {
                type: 'object',
                props: {
                  idKind: { type: 'string', max: 40 },
                  field: { type: 'string', max: 160 },
                  button: { type: 'string', optional: true, max: 160 },
                  buttonColour: { type: 'string', optional: true, max: 20 },
                  resultColumns: CATALOG_LABELS,
                  worked: { type: 'boolean', optional: true },
                  at: { type: 'string', optional: true, max: 40 },
                },
              },
            },
          },
        },
      },
      openapi: {
        summary: 'Log one opening of a menu entry and what view it showed',
        description:
          'The exploration log: every opening (opened, a dialog that was cancelled, not opened, failed, closed again) is noted on its menu entry with the time. A described view is added to the catalog with the way it was reached (menu path, or search term when reached through the application search).',
        tags: [OPENAPI_TAG],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['connectionKey', 'result'],
                properties: {
                  connectionKey: { type: 'string' },
                  path: { type: 'array', items: { type: 'string' } },
                  result: { type: 'string', enum: catalog.OPENING_RESULTS },
                  note: { type: 'string' },
                  via: { type: 'string', enum: ['menu', 'search'] },
                  searchTerm: { type: 'string' },
                  mask: {
                    type: 'object',
                    properties: {
                      title: { type: 'string', example: 'Übertragungen verwalten' },
                      kind: { type: 'string', enum: screen.MASK_KINDS },
                      criteria: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            label: { type: 'string' },
                            input: { type: 'string', enum: screen.INPUT_KINDS },
                          },
                        },
                      },
                      buttons: { type: 'array', items: { type: 'string' } },
                      columns: { type: 'array', items: { type: 'string' } },
                      features: { type: 'array', items: { type: 'string' } },
                      summary: { type: 'string' },
                      searchBy: {
                        type: 'array',
                        description:
                          'Searches learned on this view: which field and button found an identifier kind. Labels only; the searched values belong to the case, not the catalog.',
                        items: {
                          type: 'object',
                          required: ['idKind', 'field'],
                          properties: {
                            idKind: { type: 'string', example: 'MaLo' },
                            field: { type: 'string' },
                            button: { type: 'string' },
                            buttonColour: { type: 'string', example: 'blue' },
                            resultColumns: { type: 'array', items: { type: 'string' } },
                            worked: { type: 'boolean' },
                            at: { type: 'string', format: 'date-time' },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const p = ctx.params;
        if (!p.path && !p.mask) {
          throw new MoleculerClientError(
            'An opening needs a path or a view.',
            422,
            'OPENING_EMPTY'
          );
        }
        const now = new Date().toISOString();
        const scope = { tenantId, connectionKey: p.connectionKey, now };
        let entry = null;
        if (p.path) {
          const existing = await this.catalogDoc(
            catalog.entryId(tenantId, p.connectionKey, p.path)
          );
          const base = existing || catalog.mergeEntry(null, { path: p.path, kind: 'entry' }, scope);
          entry = catalog.noteOpening(base, {
            result: p.result,
            note: p.note,
            maskTitle: p.mask?.title,
            now,
          });
          await this.db.put(entry);
        }
        let mask = null;
        if (p.mask) {
          const existing = await this.catalogDoc(
            catalog.maskId(tenantId, p.connectionKey, p.mask.title)
          );
          mask = catalog.mergeMask(existing, p.mask, {
            ...scope,
            path: p.path,
            via: p.via,
            searchTerm: p.searchTerm,
          });
          await this.db.put(mask);
        }
        return {
          entry: entry ? catalog.publicEntry(entry) : null,
          mask: mask ? catalog.publicMask(mask) : null,
        };
      },
    },

    releaseEntry: {
      rest: 'POST /catalog/entries/release',
      params: { connectionKey: CONNECTION_KEY, path: CATALOG_PATH },
      openapi: {
        summary: 'The person releases a held-back menu entry as only opening a view',
        description:
          'An entry the companion did not open (it may start an action, or it was unclear) is released by the person: it opens only a view, so exploring may open it. A later reading of the entry does not hold it back again.',
        tags: [OPENAPI_TAG],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['connectionKey', 'path'],
                properties: {
                  connectionKey: { type: 'string' },
                  path: {
                    type: 'array',
                    items: { type: 'string' },
                    example: ['Marktkommunikation', 'Übertragungen verwalten'],
                  },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId, userId } = guard(ctx);
        const doc = await this.catalogDoc(
          catalog.entryId(tenantId, ctx.params.connectionKey, ctx.params.path)
        );
        if (doc?.kind !== 'entry') {
          throw new MoleculerClientError('Not found.', 404, 'NOT_FOUND');
        }
        const released = catalog.releaseEntry(doc, { userId, now: new Date().toISOString() });
        await this.db.put(released);
        return { entry: catalog.publicEntry(released) };
      },
    },

    getCatalog: {
      rest: 'GET /catalog',
      params: { connectionKey: CONNECTION_KEY },
      openapi: {
        summary: 'What exploring taught about one connection’s application',
        description:
          'Menu entries (path, opens a view or starts an action, status), the views with search criteria, buttons, result columns and routes, the entries left for the person (forPerson) and the exploration log (latest openings first).',
        tags: [OPENAPI_TAG],
        parameters: [CONNECTION_QUERY],
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const entries = await this.findDocs(tenantId, 'catalog_entry', ctx.params.connectionKey);
        const masks = await this.findDocs(tenantId, 'catalog_mask', ctx.params.connectionKey);
        return catalog.view(entries, masks);
      },
    },

    forgetCatalog: {
      rest: 'DELETE /catalog',
      params: { connectionKey: CONNECTION_KEY },
      openapi: {
        summary: 'Delete the application catalog of one connection',
        tags: [OPENAPI_TAG],
        parameters: [CONNECTION_QUERY],
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        let deleted = 0;
        for (const type of ['catalog_entry', 'catalog_mask']) {
          for (const doc of await this.findDocs(tenantId, type, ctx.params.connectionKey)) {
            await this.db.remove(doc);
            deleted += 1;
          }
        }
        return { deleted };
      },
    },

    routeToMask: {
      rest: 'POST /catalog/route',
      params: { connectionKey: CONNECTION_KEY, goal: { type: 'string', min: 1, max: 1000 } },
      openapi: {
        summary: 'Which known view a wish like "open the transfers" means, and how to get there',
        description:
          'Picks the view of the catalog the wish means (judged by the language model from titles, summaries and search criteria) and returns it with its routes (menu path, search term). No view when the catalog has none or the wish is not clear.',
        tags: [OPENAPI_TAG],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['connectionKey', 'goal'],
                properties: {
                  connectionKey: { type: 'string' },
                  goal: { type: 'string', example: 'Öffne die Übertragungen' },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const docs = await this.findDocs(tenantId, 'catalog_mask', ctx.params.connectionKey);
        const masks = docs.map(catalog.publicMask).filter((mask) => mask.routes?.length);
        if (!masks.length) return { mask: null, reason: 'no_views_known' };
        try {
          const data = await llm.generateStructured(
            catalog.ROUTE_SCHEMA,
            catalog.buildRoutePrompt(ctx.params.goal, masks),
            { tenantId, logger: this.logger }
          );
          return catalog.readRoute(data, masks);
        } catch (err) {
          if (err.type === 'LLM_QUOTA_EXCEEDED' || err.code === 429) throw err;
          this.logger.warn('companion: view routing failed', {
            message: String(err.message || '').slice(0, 200),
          });
          return { mask: null, reason: 'routing_unavailable' };
        }
      },
    },

    recordStep: {
      rest: 'POST /sessions/:sessionId/steps',
      params: {
        sessionId: SESSION_ID,
        kind: { type: 'enum', values: STEP_KINDS },
        action: {
          type: 'object',
          optional: true,
          props: {
            type: { type: 'enum', values: screen.ACTION_TYPES },
            key: { type: 'string', optional: true, max: 40 },
            direction: { type: 'enum', values: ['up', 'down'], optional: true },
          },
        },
        target: { type: 'string', optional: true, max: 300 },
        goal: { type: 'string', optional: true, max: 1000 },
        blockId: { type: 'uuid', optional: true },
        note: { type: 'string', optional: true, max: 1000 },
      },
      openapi: {
        summary: 'Record a step in the CET Companion journal',
        description:
          'Journal of what was proposed, confirmed, rejected, executed or taken over by the user. Typed text and screenshots are never recorded.',
        tags: [OPENAPI_TAG],
        parameters: [{ name: 'sessionId', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['kind'],
                properties: {
                  kind: { type: 'string', enum: STEP_KINDS, example: 'confirmed' },
                  action: { type: 'object', example: { type: 'click' } },
                  target: { type: 'string' },
                  goal: { type: 'string' },
                  blockId: { type: 'string', format: 'uuid' },
                  note: { type: 'string' },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId, userId } = guard(ctx);
        const { sessionId, kind, action, target, goal, blockId, note } = ctx.params;
        const at = nowIso();
        // Steps recorded within the same millisecond keep the order they were recorded in.
        this.journalSeq = (this.journalSeq || 0) + 1;
        const doc = {
          _id: `${JOURNAL_PREFIX}${sessionId}:${at}:${crypto.randomBytes(4).toString('hex')}`,
          type: 'journal',
          seq: this.journalSeq,
          tenantId,
          sessionId,
          userId,
          kind,
          ...(action ? { action } : {}),
          ...(target ? { target } : {}),
          ...(goal ? { goal } : {}),
          ...(blockId ? { blockId } : {}),
          ...(note ? { note } : {}),
          at,
        };
        await this.db.put(doc);
        return { recorded: true, at };
      },
    },

    listSteps: {
      rest: 'GET /sessions/:sessionId/steps',
      params: { sessionId: SESSION_ID },
      openapi: {
        summary: 'Read the CET Companion journal of one session',
        tags: [OPENAPI_TAG],
        parameters: [{ name: 'sessionId', in: 'path', required: true, schema: { type: 'string' } }],
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const result = await this.db.find({
          selector: { tenantId, sessionId: ctx.params.sessionId, type: 'journal' },
          limit: FIND_LIMIT,
        });
        return {
          steps: result.docs
            .sort((a, b) => a.at.localeCompare(b.at) || (a.seq || 0) - (b.seq || 0))
            .map(({ _id: _i, _rev: _r, type: _k, tenantId: _t, seq: _s, ...rest }) => rest),
        };
      },
    },

    // ─── Jobs from a case ──────────────────────────────────────────────────────
    // A case turn queues an approved flow (createJob, internal); the person's companion claims
    // it (nextJob), hands the downloaded files into the case (addJobFile) and finishes it
    // (finishJob), which tells the case chat.

    createJob: {
      visibility: 'protected',
      params: {
        caseId: { type: 'string', min: 1, max: 120 },
        caseRef: { type: 'string', optional: true, max: 40 },
        flowId: { type: 'uuid' },
        values: { type: 'object', optional: true },
        principal: {
          type: 'object',
          props: {
            tenantId: { type: 'string', min: 1 },
            actorId: { type: 'string', min: 1 },
            roles: { type: 'array', items: 'string', optional: true },
            clearance: { type: 'array', items: 'string', optional: true },
          },
        },
        delivery: { type: 'object', optional: true },
        // A routine starts only flows marked as only reading; checked again on every job.
        requireReadOnly: { type: 'boolean', optional: true },
        // Several flows for one case, one after the other (e.g. a file and its tasks for the
        // same MaLo): the caller creates each job with the same group; the companion gets them in
        // index order, and the case gets one result message once none of them is open any more.
        group: {
          type: 'object',
          optional: true,
          strict: 'remove',
          props: {
            id: { type: 'string', min: 1, max: 64, pattern: /^[\w-]+$/ },
            index: { type: 'number', integer: true, min: 0, max: MAX_GROUP - 1, convert: true },
            size: { type: 'number', integer: true, min: 1, max: MAX_GROUP, convert: true },
            label: { type: 'string', optional: true, max: 120 },
          },
        },
      },
      async handler(ctx) {
        if (!enabled()) return { created: false, reason: 'disabled' };
        const p = ctx.params.principal;
        const flow = await this.loadOwned(FLOW_PREFIX, ctx.params.flowId, p.tenantId);
        if (!flow) return { created: false, reason: 'flow_not_found' };
        const view = await this.flowView(flow, p.tenantId, { steps: false });
        // Only flows that already run automatically are started from a case.
        if (!view.automatable || view.missing.length)
          return { created: false, reason: 'flow_not_automatable' };
        if (ctx.params.requireReadOnly && !view.readOnly)
          return { created: false, reason: 'flow_not_read_only' };
        const values = {};
        for (const input of view.inputs) {
          const value = String(ctx.params.values?.[input] ?? '').trim();
          if (!value) return { created: false, reason: 'value_missing', input };
          values[input] = value.slice(0, 200);
        }
        const open = await this.findDocs(p.tenantId, 'companion_job', null, {
          caseId: ctx.params.caseId,
        });
        const duplicate = jobs.duplicateOf(open, {
          caseId: ctx.params.caseId,
          flowId: ctx.params.flowId,
          values,
        });
        if (duplicate)
          return { created: false, reason: 'duplicate', job: jobs.publicJob(duplicate) };
        const delivery = ctx.params.delivery || {};
        const doc = {
          _id: `${jobs.JOB_PREFIX}${crypto.randomUUID()}`,
          type: 'companion_job',
          tenantId: p.tenantId,
          caseId: ctx.params.caseId,
          caseRef: ctx.params.caseRef || null,
          flowId: ctx.params.flowId,
          flowName: view.name,
          connectionKey: view.connectionKey,
          values,
          valuesKey: jobs.valuesKey(values),
          // The case's principal: files are attached to the case under it.
          principal: {
            tenantId: p.tenantId,
            actorId: p.actorId,
            roles: p.roles || [],
            clearance: p.clearance || [],
          },
          delivery: {
            channel: delivery.channel || null,
            conversationId: delivery.conversationId || null,
            openWebuiOrgId: delivery.openWebuiOrgId || null,
            openWebuiUserId: delivery.openWebuiUserId || null,
            openWebuiUserEmail: delivery.openWebuiUserEmail || null,
          },
          ...(ctx.params.group ? { group: ctx.params.group } : {}),
          status: 'queued',
          files: [],
          createdAt: nowIso(),
        };
        await this.db.put(doc);
        const seen = await this.presentSince(p.tenantId, p.actorId, view.connectionKey);
        return {
          created: true,
          job: jobs.publicJob(doc),
          companionConnected: Boolean(seen && Date.now() - Date.parse(seen) < jobs.PRESENCE_MS),
        };
      },
    },

    nextJob: {
      rest: 'GET /jobs/next',
      params: { connectionKey: CONNECTION_KEY },
      openapi: {
        summary: 'Claim the next job a case queued for this connection',
        description:
          "A case conversation in CET may start an approved (automatable) flow of this connection. Only the companion of the same person (its token issued for the CET person of the case conversation) claims the job: the oldest open one, holding the input values the case named, leased for 30 minutes. Asking also marks this person's companion as connected to the system, so the case can tell whether the job starts now. Answers { job: null } when nothing is waiting.",
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'connectionKey', in: 'query', required: true, schema: { type: 'string' } },
        ],
      },
      async handler(ctx) {
        const { tenantId, userId } = guard(ctx);
        // Asking for work shows that this person's companion is connected to this system.
        await this.notePresence(tenantId, userId, ctx.params.connectionKey).catch((err) =>
          this.logger.warn(`Companion presence not noted: ${err.message}`)
        );
        // A job belongs to the person whose case queued it: only their own companion (a token
        // issued for the same CET person) gets it.
        const candidates = (
          await this.findDocs(tenantId, 'companion_job', ctx.params.connectionKey)
        ).filter((job) => job.principal?.actorId === userId);
        const now = Date.now();
        for (const doc of candidates.filter((job) => jobs.expired(job, now)))
          await this.closeJob(doc, { status: 'expired' }).catch((err) =>
            this.logger.warn(`Companion job not expired: ${err.message}`)
          );
        const next = candidates
          .filter((job) => jobs.claimable(job, now, candidates))
          .sort(jobs.claimOrder)[0];
        if (!next) return { job: null };
        const claimed = {
          ...next,
          status: 'claimed',
          claimedBy: userId,
          claimedAt: nowIso(),
          leaseUntil: new Date(now + jobs.LEASE_MS).toISOString(),
        };
        try {
          const saved = await this.db.put(claimed);
          claimed._rev = saved.rev;
        } catch (err) {
          // Another companion claimed it at the same moment.
          if (err.status === 409) return { job: null };
          throw err;
        }
        return { job: jobs.publicJob(claimed) };
      },
    },

    addJobFile: {
      rest: 'POST /jobs/:jobId/files',
      params: {
        jobId: { type: 'uuid' },
        name: { type: 'string', min: 1, max: 200 },
        mimeType: { type: 'string', optional: true, max: 120 },
        contentBase64: { type: 'string', min: 1, optional: true },
        uploadId: { type: 'uuid', optional: true },
        parts: { type: 'number', integer: true, min: 1, max: jobs.MAX_PARTS, optional: true },
      },
      openapi: {
        summary: 'Hand a file the job downloaded over into its case',
        description:
          'The file is stored as an original of the tenant (same checks as the file channel: type, size, signature) and attached to the case as a readable document. A refused file is recorded with its reason; the job goes on. The answer says whether it was accepted. The content comes either in the body (contentBase64, small files) or, for files that would make the request too large, as parts sent before (POST /jobs/{jobId}/parts): then give uploadId and the number of parts.',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'jobId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name'],
                properties: {
                  name: { type: 'string', example: 'Marktmeldungen.xlsx' },
                  mimeType: { type: 'string' },
                  contentBase64: { type: 'string' },
                  uploadId: { type: 'string', format: 'uuid' },
                  parts: { type: 'integer', minimum: 1, maximum: jobs.MAX_PARTS },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const job = await this.openJob(ctx.params.jobId, tenantId);
        if ((job.files || []).length >= jobs.MAX_JOB_FILES) {
          throw new MoleculerClientError('Too many files for one job.', 413, 'JOB_FILE_LIMIT');
        }
        const contentBase64 = await this.jobFileContent(job, ctx.params, tenantId);
        const entry = await this.attachJobFile(ctx, job, { ...ctx.params, contentBase64 });
        await this.updateJob(job._id, (doc) => ({ ...doc, files: [...(doc.files || []), entry] }));
        return entry;
      },
    },

    addJobFilePart: {
      rest: 'POST /jobs/:jobId/parts',
      params: {
        jobId: { type: 'uuid' },
        uploadId: { type: 'uuid' },
        index: { type: 'number', integer: true, min: 0, max: jobs.MAX_PARTS - 1, convert: true },
        contentBase64: { type: 'string', min: 1, max: jobs.MAX_PART_BASE64 },
      },
      openapi: {
        summary: 'Send one part of a large file for a job',
        description:
          'A file whose request would be too large for the way to CET (proxies often refuse 1 MB and more) is sent in parts of at most 700 KB base64 each, numbered from 0, under an uploadId the companion chooses. POST /jobs/{jobId}/files with uploadId and parts then puts them together and hands the file into the case. Parts are kept only until then, or until the job ends.',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'jobId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['uploadId', 'index', 'contentBase64'],
                properties: {
                  uploadId: { type: 'string', format: 'uuid' },
                  index: { type: 'integer', minimum: 0 },
                  contentBase64: { type: 'string' },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const job = await this.openJob(ctx.params.jobId, tenantId);
        const { uploadId, index, contentBase64 } = ctx.params;
        const _id = jobs.partId(ctx.params.jobId, uploadId, index);
        const existing = await this.db.get(_id).catch(() => null);
        await this.db.put({
          ...(existing ? { _rev: existing._rev } : {}),
          _id,
          type: 'companion_upload_part',
          tenantId,
          jobId: job._id,
          uploadId,
          index,
          contentBase64,
          createdAt: nowIso(),
        });
        return { uploadId, index, received: true };
      },
    },

    // Downloads made outside a flow: the person picks one of their cases and the companion hands
    // the files over with a hand-over job (same file upload and finish as a flow job).

    listCases: {
      rest: 'GET /cases',
      params: {},
      openapi: {
        summary: "The person's own open cases, to hand downloaded files over into",
        description:
          'Cases of the CET person the token was issued for that are not discarded, newest first (at most 30): case id, case number, title. The companion offers them when the person hands files over that were downloaded outside a flow.',
        tags: [OPENAPI_TAG],
      },
      async handler(ctx) {
        const p = casePrincipal(ctx);
        const router = this.broker.getLocalService('domain-router');
        if (!router)
          throw new MoleculerClientError('Case store unavailable.', 503, 'CASES_UNAVAILABLE');
        const { presentCaseListItem } = require('../src/workbench-case-presenter');
        const own = (await router.visibleStates(p))
          .filter((state) => state.actorId === p.actorId && state.disposition !== 'discarded')
          .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
          .slice(0, 30);
        const cases = await Promise.all(
          own.map(async (state) => {
            const item = presentCaseListItem(state);
            const caseRef = await this.caseRefOf(p.tenantId, item.caseId);
            return { caseId: item.caseId, caseRef, title: item.title, updatedAt: item.updatedAt };
          })
        );
        return { cases };
      },
    },

    caseValues: {
      rest: 'GET /cases/:caseId/values',
      params: { caseId: { type: 'string', min: 1, max: 120 } },
      openapi: {
        summary: 'The identifiers known in one of my cases, to fill input fields with',
        description:
          'Identifiers of a case of the CET person the token was issued for, as the case state holds them (kind, what they belong to, value), without closed ones (foreign, superseded, rejected). The companion offers them for input fields on screen (POST /screen/analyze with task fill_fields).',
        tags: [OPENAPI_TAG],
        parameters: [{ name: 'caseId', in: 'path', required: true, schema: { type: 'string' } }],
      },
      async handler(ctx) {
        const p = casePrincipal(ctx);
        const state = await this.ownCase(p, ctx.params.caseId);
        const store = this.broker.getLocalService('workbench')?.store;
        const caseState = store?.getCaseState
          ? await store.getCaseState({ tenantId: p.tenantId, caseId: ctx.params.caseId })
          : null;
        return {
          caseId: ctx.params.caseId,
          caseRef: await this.caseRefOf(p.tenantId, ctx.params.caseId),
          title: require('../src/workbench-case-presenter').presentCaseListItem(state).title,
          values: jobs.caseValues(state.knownContext?.situation, caseState),
        };
      },
    },

    startHandOver: {
      rest: 'POST /cases/:caseId/hand-overs',
      params: {
        caseId: { type: 'string', min: 1, max: 120 },
        connectionKey: CONNECTION_KEY,
      },
      openapi: {
        summary: 'Start handing files downloaded outside a flow over into one of my cases',
        description:
          'Opens a hand-over job for a case of the person: the companion then sends the files (POST /jobs/{jobId}/files, large ones in parts) and finishes it (POST /jobs/{jobId}/finish); the case chat hears which files arrived. The job is never offered to a companion as work.',
        tags: [OPENAPI_TAG],
        parameters: [{ name: 'caseId', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['connectionKey'],
                properties: { connectionKey: { type: 'string' } },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const p = casePrincipal(ctx);
        const { tenantId, actorId: userId } = p;
        await this.ownCase(p, ctx.params.caseId);
        const caseRef = await this.caseRefOf(tenantId, ctx.params.caseId);
        const now = Date.now();
        const doc = {
          _id: `${jobs.JOB_PREFIX}${crypto.randomUUID()}`,
          type: 'companion_job',
          kind: jobs.HAND_OVER,
          tenantId,
          caseId: ctx.params.caseId,
          caseRef,
          flowId: null,
          flowName: jobs.HAND_OVER_NAME,
          connectionKey: ctx.params.connectionKey,
          values: {},
          valuesKey: jobs.valuesKey({}),
          principal: {
            tenantId,
            actorId: p.actorId,
            roles: p.roles || [],
            clearance: p.clearance || [],
          },
          delivery: await this.caseDelivery(tenantId, ctx.params.caseId),
          status: 'claimed',
          claimedBy: userId,
          claimedAt: new Date(now).toISOString(),
          leaseUntil: new Date(now + jobs.LEASE_MS).toISOString(),
          files: [],
          createdAt: new Date(now).toISOString(),
        };
        await this.db.put(doc);
        return { job: jobs.publicJob(doc) };
      },
    },

    screenTurn: {
      rest: 'POST /cases/:caseId/screen-turns',
      params: {
        caseId: { type: 'string', min: 1, max: 120 },
        connectionKey: CONNECTION_KEY,
        image: {
          type: 'object',
          props: {
            mimeType: { type: 'enum', values: ['image/png', 'image/jpeg', 'image/webp'] },
            contentBase64: { type: 'string', min: 16, max: MAX_IMAGE_BASE64 },
          },
        },
        question: { type: 'string', optional: true, max: 2000, trim: true },
        screen: {
          type: 'object',
          optional: true,
          props: {
            maskTitle: { ...CATALOG_LABEL, optional: true },
            menuPath: { ...CATALOG_PATH, optional: true },
            buttons: {
              type: 'array',
              optional: true,
              max: 30,
              items: {
                type: 'object',
                props: {
                  label: CATALOG_LABEL,
                  colour: { type: 'enum', values: screen.COLOURS, optional: true },
                  effect: { type: 'enum', values: catalog.SCREEN_EFFECTS, optional: true },
                },
              },
            },
          },
        },
        requestId: { type: 'uuid', optional: true },
      },
      openapi: {
        summary: 'Send the screen the person shows right now as a turn into one of their cases',
        description:
          "The picture of the connected application and, optionally, the question about it and what the companion recognised (view title, menu path, buttons with colour and effect: reads, writes or unknown, as the companion judged them for this application) go into the case as one turn: the picture is stored as an original of the tenant and read once as a document of the turn; the view as the catalog knows it (title, route, purpose, search criteria, columns, learned searches, buttons; labels only, no values) is given to the answer, which refers to this view and names exactly one next step there. CET only advises: a writing step is triggered by the person. The turn runs in a conversation of its own for the case; the answer comes back in the response and is mirrored into the case chat. Needs an energy role: the token's own, or for a token without one the roles of the person's own chat mapping (same person and tenant; the token's clearance stays).",
        tags: [OPENAPI_TAG],
        parameters: [{ name: 'caseId', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['connectionKey', 'image'],
                properties: {
                  connectionKey: { type: 'string' },
                  image: {
                    type: 'object',
                    required: ['mimeType', 'contentBase64'],
                    properties: {
                      mimeType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp'] },
                      contentBase64: { type: 'string' },
                    },
                  },
                  question: { type: 'string', maxLength: 2000 },
                  screen: {
                    type: 'object',
                    properties: {
                      maskTitle: { type: 'string' },
                      menuPath: { type: 'array', items: { type: 'string' } },
                      buttons: {
                        type: 'array',
                        maxItems: 30,
                        items: {
                          type: 'object',
                          required: ['label'],
                          properties: {
                            label: { type: 'string' },
                            colour: { type: 'string', enum: screen.COLOURS },
                            effect: { type: 'string', enum: catalog.SCREEN_EFFECTS },
                          },
                        },
                      },
                    },
                  },
                  requestId: { type: 'string', format: 'uuid' },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const p = casePrincipal(ctx);
        await this.ownCase(p, ctx.params.caseId);
        const delivery = await this.caseDelivery(p.tenantId, ctx.params.caseId);
        const meta = await this.screenTurnMeta(ctx, p, delivery);
        return this.runScreenTurn(ctx, p, { delivery, meta });
      },
    },

    finishJob: {
      rest: 'POST /jobs/:jobId/finish',
      params: {
        jobId: { type: 'uuid' },
        status: { type: 'enum', values: ['done', 'failed'] },
        note: { type: 'string', optional: true, max: 300 },
      },
      openapi: {
        summary: 'Finish a job: the case chat hears how it went',
        description:
          'done: the flow ran; failed: it stopped (note says where, without input values). The input values are removed from the job, and the case conversation gets a message naming the flow and the files handed over.',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'jobId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: { type: 'string', enum: ['done', 'failed'] },
                  note: { type: 'string' },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const job = await this.openJob(ctx.params.jobId, tenantId);
        const closed = await this.closeJob(job, {
          status: ctx.params.status,
          note: ctx.params.note || '',
        });
        return { job: jobs.publicJob(closed) };
      },
    },

    reportJobStall: {
      rest: 'POST /jobs/:jobId/stalled',
      params: {
        jobId: { type: 'uuid' },
        phase: { type: 'enum', values: runEvents.PHASES },
        block: RUN_EVENT_INDEX,
        step: RUN_EVENT_INDEX,
        seconds: { type: 'number', integer: true, min: 1, max: 86400, convert: true },
      },
      openapi: {
        summary: 'A job hangs: the case chat hears where',
        description:
          "The companion's run of a job has been in one phase for a while (it reports after 60 s). The case conversation gets one message per job, block, step and phase naming the flow, the block, the step and what the companion is doing there; the job stays claimed and the run goes on. The run's log records the report.",
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'jobId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['phase', 'seconds'],
                properties: {
                  phase: { type: 'string', enum: runEvents.PHASES },
                  block: { type: 'integer' },
                  step: { type: 'integer' },
                  seconds: { type: 'integer' },
                },
                example: { phase: 'ask', block: 0, step: 3, seconds: 60 },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId, userId } = guard(ctx);
        const { jobId, phase, block = null, step = null, seconds } = ctx.params;
        const job = await this.claimedJob(jobId, tenantId, userId);
        const run = job.runId
          ? await this.loadOwned(RUN_PREFIX, job.runId, tenantId).catch(() => null)
          : null;
        if (run?.status === 'running') {
          const at = nowIso();
          await this.updateJob(run._id, (doc) => ({
            ...doc,
            ...runEvents.appendEvents(
              doc,
              [{ phase, edge: 'stall', block, step, ms: seconds * 1000 }],
              at
            ),
          })).catch((err) => this.logger.warn(`Companion stall not logged: ${err.message}`));
        }
        const text = runEvents.stallText({
          flowName: job.flowName,
          blockName: block === null ? null : run?.blocks?.[block]?.name || null,
          block,
          step,
          phase,
          seconds,
        });
        const told = await this.deliverToCase(
          job,
          text,
          `companion-stall:${job._id}:${block ?? '-'}:${step ?? '-'}:${phase}`
        );
        return { told };
      },
    },
  },

  methods: {
    // The pauses of a clean manual run; skipped leading blocks take theirs from the approval (or,
    // while the flow is learned, from the previous clean run) of the same versions.
    cleanRunPauses(flow, view, run, results, rawPauses) {
      const previous = view.automatable ? flow.approval : flow.learning || flow.approval;
      const pauses = flows.mergeSkippedPauses(
        flows.normalizePauses(rawPauses, view.blocks),
        results,
        previous,
        run.blocks
      );
      if (!pauses) {
        throw new MoleculerClientError(
          'Pauses must list every step of every block.',
          422,
          'INVALID_PAUSES'
        );
      }
      return pauses;
    },

    // What a finished run does to the flow: an approved flow renews its approval after a clean
    // manual run; a flow not approved yet counts manual runs in a row without correction. After
    // enough of them the person decides (approveFlow); nothing switches by itself.
    async recordFlowOutcome(flow, view, run, { runId, at, userId, clean, pauses, counts }) {
      const blockIds = run.blocks.map((block) => block.id);
      if (view.automatable && clean) {
        const learnedFrom = flow.approval?.learnedFrom;
        await this.db.put({
          ...flow,
          approval: {
            runId,
            at,
            by: userId,
            blockIds,
            pauses,
            ...(learnedFrom ? { learnedFrom } : {}),
          },
          updatedAt: at,
        });
        return { approved: true, learning: null };
      }
      if (view.automatable || !counts) return { approved: false, learning: null };
      const next = flows.learningAfter(flow.learning, blockIds, { runId, clean, pauses });
      await this.db.put({ ...flow, learning: next, updatedAt: at });
      return { approved: false, learning: flows.learningView(next, blockIds) };
    },

    // The approved flows of a tenant a case may start, with what they need.
    async automatableFlows(tenantId) {
      const docs = await this.findDocs(tenantId, 'flow');
      const views = await Promise.all(
        docs.map((doc) => this.flowView(doc, tenantId, { steps: false }))
      );
      return views
        .filter((view) => view.automatable && !view.missing.length)
        .map(({ id, name, description, inputs, connectionKey, blocks, readOnly }) => ({
          id,
          name,
          description,
          inputs,
          connectionKey,
          readOnly,
          // The screens the flow passes through (its blocks' end states, in order): what the
          // person can send as screenshots when no companion is connected.
          views: jobs.flowViews(blocks),
        }));
    },

    // The approved flows that take an input of this name (e.g. "DAR"), on one connection or all:
    // a flow with just this input first. Input names are matched as written, case and spacing
    // ignored, so CET need not guess a flow from its title.
    async flowsForInput(tenantId, input, connectionKey = null) {
      const wanted = jobs.inputKey(input);
      if (!wanted) return [];
      return (await this.automatableFlows(tenantId))
        .filter((flow) => !connectionKey || flow.connectionKey === connectionKey)
        .filter((flow) => flow.inputs.some((name) => jobs.inputKey(name) === wanted))
        .sort((a, b) => a.inputs.length - b.inputs.length);
    },

    // When a person's companion last asked for work on a connection (presence), as ISO time.
    async notePresence(tenantId, actorId, connectionKey) {
      if (!actorId) return;
      const _id = jobs.presenceId(tenantId, actorId, connectionKey);
      const existing = await this.db.get(_id).catch((err) => {
        if (err.status === 404) return null;
        throw err;
      });
      // A write at most every minute: polling every few seconds would churn the database.
      if (existing && Date.now() - Date.parse(existing.seenAt) < 60 * 1000) return;
      await this.db
        .put({
          ...(existing || { _id, type: 'companion_presence', tenantId, actorId, connectionKey }),
          seenAt: nowIso(),
        })
        .catch((err) => {
          if (err.status !== 409) throw err;
        });
    },

    async presentSince(tenantId, actorId, connectionKey) {
      const doc = await this.db
        .get(jobs.presenceId(tenantId, actorId, connectionKey))
        .catch(() => null);
      return doc?.seenAt || null;
    },

    async openJob(jobId, tenantId) {
      const job = await this.loadOwned(jobs.JOB_PREFIX, jobId, tenantId);
      if (!job) throw new MoleculerClientError('Job not found.', 404, 'JOB_NOT_FOUND');
      if (!['queued', 'claimed'].includes(job.status)) {
        throw new MoleculerClientError('Job is already finished.', 409, 'JOB_FINISHED');
      }
      return job;
    },

    // Marks silent runs as abandoned and fails the claimed job each carried out (the case chat
    // hears where the run stood). Returns how many runs it marked.
    async sweepAbandonedRuns(now = Date.now()) {
      if (!enabled()) return 0;
      const { docs } = await this.db.find({
        selector: { type: 'flow_run', status: 'running' },
        limit: FIND_LIMIT,
      });
      let marked = 0;
      for (const run of docs.filter((doc) => runEvents.abandoned(doc, now))) {
        const at = new Date(now).toISOString();
        const saved = await this.updateJob(run._id, (doc) =>
          runEvents.abandoned(doc, now) ? { ...doc, abandonedAt: at } : doc
        ).catch((err) => {
          this.logger.warn(`Companion run not marked abandoned: ${err.message}`);
          return null;
        });
        if (saved?.abandonedAt !== at) continue;
        marked += 1;
        const job = run.jobId
          ? await this.loadOwned(jobs.JOB_PREFIX, run.jobId, run.tenantId).catch(() => null)
          : null;
        if (job?.status === 'claimed' && job.runId === run._id.slice(RUN_PREFIX.length))
          await this.closeJob(job, { status: 'failed', note: runEvents.abandonNote(saved) }).catch(
            (err) =>
              this.logger.warn(`Companion job of an abandoned run not closed: ${err.message}`)
          );
      }
      return marked;
    },

    // A job the person's own companion claimed and still holds; 404 for anyone else's.
    async claimedJob(jobId, tenantId, userId) {
      const job = await this.openJob(jobId, tenantId);
      if (job.status !== 'claimed' || job.claimedBy !== userId)
        throw new MoleculerClientError('Job not found.', 404, 'JOB_NOT_FOUND');
      return job;
    },

    async updateJob(id, change) {
      for (let attempt = 0; ; attempt += 1) {
        const doc = await this.db.get(id);
        try {
          const next = change(doc);
          const saved = await this.db.put(next);
          return { ...next, _rev: saved.rev };
        } catch (err) {
          if (err.status !== 409 || attempt >= 4) throw err;
        }
      }
    },

    // Stores the file as an original of the tenant and attaches it to the case as a document,
    // under the case's principal. A refused file is reported, not thrown.
    async attachJobFile(ctx, job, input) {
      const p = job.principal;
      const files = this.broker.getLocalService('files');
      const workbench = this.broker.getLocalService('workbench');
      const base = {
        name: String(input.name),
        size: Math.floor((input.contentBase64.length * 3) / 4),
      };
      if (!files || !workbench)
        return { ...base, accepted: false, reason: 'Fallakte nicht erreichbar' };
      try {
        const ref = await files.storeFile(ctx, p, {
          name: input.name,
          mimeType: input.mimeType,
          contentBase64: input.contentBase64,
          channel: 'api',
          sourceRef: `companion:${job.flowName}`,
        });
        const original = await files.readFile(ctx, p, ref.fileId);
        const document = await require('../src/file-channel-extract').extractOriginal(original);
        await require('../src/workbench-document').attachDocuments(
          workbench.store,
          {
            tenantId: p.tenantId,
            actorId: p.actorId,
            caseId: job.caseId,
            clearance: p.clearance || [],
          },
          [document],
          { logger: this.logger }
        );
        return { ...base, size: ref.size ?? base.size, accepted: true };
      } catch (err) {
        this.logger.warn(`Companion job file not attached: ${err.type || err.message}`);
        return { ...base, accepted: false, reason: jobs.refusalText(err) };
      }
    },

    // A screen turn (POST /cases/:caseId/screen-turns): the picture into the tenant's originals,
    // the turn in the case's own companion conversation, the answer mirrored into the case chat.
    // The turn acts as the person in the case store, so it needs an energy role. A companion
    // token carrying one acts as itself. A token without one takes the roles of the person's own
    // chat mapping (the case's Open WebUI chat), only when that mapping names the same person in
    // the same tenant; clearance stays the token's own. Otherwise 403 ROLE_REQUIRED.
    async screenTurnMeta(ctx, p, delivery) {
      const energy = (roles) =>
        (roles || []).filter((role) => /^ROLE_[A-Z_]+$/u.test(String(role).toUpperCase()));
      if (energy([...p.roles, ...(ctx.meta?.apiToken?.roles || [])]).length) return ctx.meta;
      const store = this.broker.getLocalService('workbench')?.store;
      const mapping =
        store?.getUserMapping && delivery.openWebuiOrgId && delivery.openWebuiUserId
          ? await store
              .getUserMapping(
                {
                  client: 'open-webui',
                  externalOrgId: delivery.openWebuiOrgId,
                  externalUserId: delivery.openWebuiUserId,
                },
                { optional: true }
              )
              .catch(() => null)
          : null;
      const roles =
        mapping?.cetTenantId === p.tenantId && mapping?.cetActorId === p.actorId
          ? energy(mapping.roles)
          : [];
      if (!roles.length)
        throw new MoleculerClientError(
          'A screen turn needs a token with an energy role of the person.',
          403,
          'ROLE_REQUIRED'
        );
      return {
        ...ctx.meta,
        authUser: {
          ...ctx.meta?.authUser,
          userId: p.actorId,
          tenantId: p.tenantId,
          roles,
          sensitivityFlags: p.clearance,
        },
      };
    },

    async runScreenTurn(ctx, p, { delivery, meta }) {
      const { caseId, connectionKey, image } = ctx.params;
      const files = this.broker.getLocalService('files');
      if (!files || !this.broker.getLocalService('workbench'))
        throw new MoleculerClientError('Case store unavailable.', 503, 'CASES_UNAVAILABLE');
      const wanted = ctx.params.screen || {};
      const mask = wanted.maskTitle
        ? await this.catalogDoc(catalog.maskId(p.tenantId, connectionKey, wanted.maskTitle))
        : null;
      const view = catalog.screenView(mask, wanted);
      const caseRef = await this.caseRefOf(p.tenantId, caseId);
      const extension = image.mimeType.split('/')[1].replace('jpeg', 'jpg');
      const name = `${['Bildschirm', view?.title].filter(Boolean).join(' ')}.${extension}`.slice(
        0,
        200
      );
      // Stored only: the turn reads it once through its file reference (one vision call).
      const ref = await files.storeFile(ctx, p, {
        name,
        mimeType: image.mimeType,
        contentBase64: image.contentBase64,
        channel: 'api',
        sourceRef: 'companion:screen',
      });
      const conversationId = `companion:${caseId}`;
      await ctx.call(
        'workbench.conversations.linkCase',
        { client: 'api', conversationId, caseId, overwrite: true },
        { meta }
      );
      const question = ctx.params.question || SCREEN_TURN_QUESTION;
      const result = await ctx.call(
        'workbench.chat',
        {
          channel: 'api',
          client: 'api',
          conversationId,
          message: question,
          // The stored file's own reference: a picture stored before keeps its first name.
          fileRefs: [
            {
              fileId: ref.fileId,
              hash: ref.hash,
              name: ref.name,
              mimeType: ref.mimeType,
              size: ref.size,
            },
          ],
          ...(ctx.params.requestId ? { requestId: ctx.params.requestId } : {}),
        },
        { meta: { ...meta, companionScreen: view || null } }
      );
      const answer = require('../src/workbench-intent-router').renderWorkbenchResponse(
        result,
        'decision_support'
      );
      const where = view ? `Zum Bildschirm „${view.title}“` : 'Zum gezeigten Bildschirm';
      const mirrored = await this.deliverToCase(
        { tenantId: p.tenantId, principal: { actorId: p.actorId }, delivery },
        `${where}: ${question}\n\n${answer}`.slice(0, SCREEN_TURN_MIRROR_MAX),
        `companion-screen:${ctx.params.requestId || crypto.randomUUID()}`
      );
      return {
        caseId,
        caseRef,
        answer,
        screen: view ? { title: view.title, known: view.known } : null,
        file: { name: ref.name || name, fileId: ref.fileId },
        mirrored,
      };
    },

    // Ends a job: drops its values, tells the case chat and announces the end.
    async closeJob(job, { status, note = '' }) {
      const closed = await this.updateJob(job._id, (doc) => ({
        ...doc,
        status,
        note: note.slice(0, 300),
        values: {},
        finishedAt: nowIso(),
      }));
      await this.dropParts(job).catch((err) =>
        this.logger.warn(`Companion upload parts not removed: ${err.message}`)
      );
      await this.tellCase(closed);
      this.announceClosed(closed);
      return closed;
    },

    // Tells other services that a job ended: who, which case and flow, which files arrived.
    // No input values and no file contents.
    announceClosed(job) {
      Promise.resolve()
        .then(() =>
          this.broker.emit('companion.job.closed', {
            jobId: job._id.slice(jobs.JOB_PREFIX.length),
            tenantId: job.tenantId,
            actorId: job.principal?.actorId || null,
            caseId: job.caseId,
            flowId: job.flowId,
            status: job.status,
            ...(job.group ? { group: job.group } : {}),
            files: (job.files || []).map(({ name, accepted }) => ({
              name,
              accepted: accepted === true,
            })),
          })
        )
        .catch((err) => this.logger.warn(`Companion job end not announced: ${err.message}`));
    },

    // A case of the person themselves (their own, visible to them); 404 for any other.
    async ownCase(p, caseId) {
      const router = this.broker.getLocalService('domain-router');
      if (!router)
        throw new MoleculerClientError('Case store unavailable.', 503, 'CASES_UNAVAILABLE');
      const state = await router.loadCase(p, caseId).catch((err) => {
        if (err.status === 404) return null;
        throw err;
      });
      if (!state || state.actorId !== p.actorId)
        throw new MoleculerClientError('Case not found.', 404, 'CASE_NOT_FOUND');
      return state;
    },

    // The case number shown to people, if the case has one (never allocates one).
    async caseRefOf(tenantId, caseId) {
      const store = this.broker.getLocalService('workbench')?.store;
      if (!store?.existingDisplayRef) return null;
      return store.existingDisplayRef({ tenantId, caseId }).catch(() => null);
    },

    // The content of a job file: in the body, or put together from its parts (then removed).
    async jobFileContent(job, input, tenantId) {
      if (input.contentBase64 && !input.uploadId) return input.contentBase64;
      if (!input.uploadId || !input.parts || input.contentBase64)
        throw new MoleculerClientError(
          'Give either contentBase64 or uploadId with parts.',
          422,
          'JOB_FILE_CONTENT'
        );
      const parts = await this.findDocs(tenantId, 'companion_upload_part', null, {
        jobId: job._id,
        uploadId: input.uploadId,
      });
      let content;
      try {
        content = jobs.assembleParts(parts, input.parts);
      } catch {
        throw new MoleculerClientError(
          'Not all parts of the file arrived.',
          422,
          'UPLOAD_INCOMPLETE'
        );
      }
      await Promise.all(parts.map((part) => this.db.remove(part).catch(() => null)));
      return content;
    },

    async dropParts(job) {
      const parts = await this.findDocs(job.tenantId, 'companion_upload_part', null, {
        jobId: job._id,
      });
      await Promise.all(parts.map((part) => this.db.remove(part).catch(() => null)));
    },

    // Where the case chat is: the delivery of the case's newest companion job, else the Open
    // WebUI conversation linked to the case. Without one the files still go into the case.
    async caseDelivery(tenantId, caseId) {
      const empty = {
        channel: null,
        conversationId: null,
        openWebuiOrgId: null,
        openWebuiUserId: null,
        openWebuiUserEmail: null,
      };
      const earlier = (await this.findDocs(tenantId, 'companion_job', null, { caseId }))
        .filter((job) => job.delivery?.conversationId)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
      if (earlier) return { ...empty, ...earlier.delivery };
      const store = this.broker.getLocalService('workbench')?.store;
      if (!store?.conversationsDb?.find) return empty;
      const linked = await store.conversationsDb
        .find({ selector: { type: 'workbench_conversation', tenantId, cetCaseId: caseId } })
        .then((result) => result.docs)
        .catch(() => []);
      const conversation = linked
        .filter((doc) => doc.client === 'open-webui' && doc.enabled !== false)
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0];
      if (!conversation) return empty;
      return {
        ...empty,
        channel: 'open-webui',
        conversationId: conversation.externalConversationId,
        openWebuiOrgId: conversation.openWebuiOrgId || null,
        openWebuiUserId: conversation.openWebuiUserId || null,
      };
    },

    async tellCase(job) {
      const delivery = require('../src/chat-delivery');
      const envelope = job.delivery || {};
      if (!delivery.deliverable(this, envelope)) return;
      let text = jobs.resultText(job);
      let dedupKey = `companion:${job._id}`;
      if (job.group) {
        // One message for the group, once none of its jobs is open any more. The caller creates
        // all of them in one turn, before any can be claimed, so none is still to come.
        const group = await this.findDocs(job.tenantId, 'companion_job', null, {
          'group.id': job.group.id,
        });
        if (group.some((doc) => ['queued', 'claimed'].includes(doc.status))) return;
        text = jobs.groupResultText(group);
        dedupKey = `companion-group:${job.group.id}`;
      }
      await this.deliverToCase(job, text, dedupKey);
    },

    // One message from the companion into the job's case conversation; false if it has none.
    async deliverToCase(job, text, dedupKey) {
      const delivery = require('../src/chat-delivery');
      const envelope = job.delivery || {};
      if (!delivery.deliverable(this, envelope)) return false;
      try {
        await this.broker.call('chat-deliveries.enqueue', {
          tenantId: job.tenantId,
          actorId: job.principal.actorId,
          externalOrgId: envelope.openWebuiOrgId,
          ...(envelope.openWebuiUserId ? { externalUserId: envelope.openWebuiUserId } : {}),
          ...(envelope.openWebuiUserEmail
            ? { externalUserEmail: envelope.openWebuiUserEmail }
            : {}),
          conversationId: envelope.conversationId,
          kind: 'companion_result',
          text,
          dedupKey,
        });
        return true;
      } catch (err) {
        this.logger.warn(`Companion job message not delivered: ${err.message}`);
        return false;
      }
    },

    // The flow with its blocks resolved to their active versions, gaps, inputs, approval.
    async flowView(doc, tenantId, { steps = true } = {}) {
      const [blockDocs, states] = await Promise.all([
        this.findDocs(tenantId, 'block', doc.connectionKey),
        this.findDocs(tenantId, 'state', doc.connectionKey),
      ]);
      const nameOf = new Map(
        states.map((state) => [state._id.slice(STATE_PREFIX.length), state.name])
      );
      const byId = new Map(states.map((state) => [state._id.slice(STATE_PREFIX.length), state]));
      const resolved = flows.resolveFlow(doc, blockDocs, {
        sameName,
        stateName: (id) => nameOf.get(id) || null,
        stateDetails: (id) => {
          const doc = byId.get(id);
          return doc ? { features: doc.features || [], variants: doc.variants || [] } : {};
        },
        prefix: BLOCK_PREFIX,
      });
      const approval = doc.approval || null;
      return {
        id: doc._id.slice(FLOW_PREFIX.length),
        connectionKey: doc.connectionKey,
        name: doc.name,
        description: doc.description || '',
        blocks: resolved.blocks.map((block) => {
          if (steps || block.missing) return block;
          const { steps: _s, ...rest } = block;
          return { ...rest, stepCount: block.steps.length };
        }),
        gaps: resolved.gaps,
        inputs: resolved.inputs,
        missing: resolved.missing,
        prepare: resolved.prepare,
        finish: resolved.finish,
        automatable: resolved.automatable,
        // Manual runs in a row without correction for these block versions (not approved yet).
        learning: resolved.learning,
        // Marked by the person as only reading, for exactly these block versions.
        readOnly: resolved.readOnly,
        readOnlyBlockers: resolved.readOnlyBlockers,
        readOnlyMark: doc.readOnly ? { at: doc.readOnly.at, by: doc.readOnly.by } : null,
        // An approval for older block versions is shown but no longer allows automatic runs.
        approval: approval
          ? {
              runId: approval.runId,
              at: approval.at,
              by: approval.by,
              // The manual runs without correction the person approved it after.
              learnedFrom: approval.learnedFrom || null,
            }
          : null,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
      };
    },

    async loadOwned(prefix, id, tenantId) {
      try {
        const doc = await this.db.get(`${prefix}${id}`);
        if (doc.tenantId === tenantId) return doc;
      } catch (err) {
        if (err.status !== 404) throw err;
      }
      throw new MoleculerClientError('Not found.', 404, 'NOT_FOUND');
    },

    // A catalog document by its id, or null; ids carry the tenant, so no other tenant's doc.
    async catalogDoc(id) {
      try {
        return await this.db.get(id);
      } catch (err) {
        if (err.status === 404) return null;
        throw err;
      }
    },

    async findDocs(tenantId, type, connectionKey, extra = {}) {
      const result = await this.db.find({
        selector: { tenantId, type, ...(connectionKey ? { connectionKey } : {}), ...extra },
        limit: FIND_LIMIT,
      });
      return result.docs;
    },

    // An existing state of the same connection, or a new one; a new state with the name of an
    // existing one is that state, so blocks recorded at different times still fit together.
    async resolveState(ref, { tenantId, connectionKey, userId }) {
      if (ref.id) {
        const doc = await this.loadOwned(STATE_PREFIX, ref.id, tenantId);
        if (doc.connectionKey !== connectionKey) {
          throw new MoleculerClientError(
            'State belongs to another connection.',
            422,
            'STATE_CONNECTION_MISMATCH'
          );
        }
        return doc;
      }
      if (!ref.name) {
        throw new MoleculerClientError('A state needs an id or a name.', 422, 'STATE_REQUIRED');
      }
      const known = await this.findDocs(tenantId, 'state', connectionKey);
      const existing = known.find((doc) => sameName(doc.name, ref.name));
      if (existing) return existing;
      const doc = {
        _id: `${STATE_PREFIX}${crypto.randomUUID()}`,
        type: 'state',
        tenantId,
        connectionKey,
        name: ref.name,
        features: cleanFeatures(ref.features),
        description: ref.description || '',
        createdBy: userId,
        createdAt: nowIso(),
      };
      await this.db.put(doc);
      return doc;
    },
  },
};
