'use strict';

/**
 * CET Companion Service
 *
 * Server side of the CET Companion, a supervised assistant that runs next to an application
 * window the user shares in the browser (usually a RemoteApp over RDP). The companion client
 * (separate repository) owns the RDP session, shows every proposed step to the user and only
 * sends input after the user confirms it. This service never touches the remote application:
 * it reads screenshots through the LLM facade, stores routines the user taught, and keeps a
 * step journal.
 *
 * Off unless COMPANION_ENABLED=true. Screenshots go to the vision provider
 * (LLM_VISION_PROVIDER, otherwise LLM_PROVIDER) and are not stored.
 *
 * Persistence: PouchDB at data/companion/ (doc prefixes cr: routines, cj: journal).
 *
 * Actions:
 *   analyze         POST   /api/companion/screen/analyze
 *   createRoutine   POST   /api/companion/routines
 *   listRoutines    GET    /api/companion/routines
 *   getRoutine      GET    /api/companion/routines/:id
 *   deleteRoutine   DELETE /api/companion/routines/:id
 *   recordStep      POST   /api/companion/sessions/:sessionId/steps
 *   listSteps       GET    /api/companion/sessions/:sessionId/steps
 */

const crypto = require('crypto');
const { MoleculerClientError, MoleculerError } = require('moleculer').Errors;
const { createPouchDbLifecycleMixin } = require('../src/pouchdb-lifecycle-mixin');
const { getTenantId } = require('../src/tenant-context');
const llm = require('../src/llm-client');
const screen = require('../src/companion/screen');

const OPENAPI_TAG = 'Companion';
const ROUTINE_PREFIX = 'cr:';
const JOURNAL_PREFIX = 'cj:';
const MAX_IMAGE_BASE64 = 14 * 1024 * 1024;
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

function guard(ctx) {
  if (!enabled()) {
    throw new MoleculerClientError('Companion is not enabled.', 404, 'COMPANION_DISABLED');
  }
  return { tenantId: getTenantId(ctx), userId: actorOf(ctx) };
}

const ROUTINE_STEP = {
  type: 'object',
  props: {
    action: {
      type: 'object',
      props: {
        type: { type: 'enum', values: screen.ACTION_TYPES.filter((t) => t !== 'none') },
        key: { type: 'string', optional: true, max: 40 },
        text: { type: 'string', optional: true, max: 500 },
        replace: { type: 'boolean', optional: true },
        variable: { type: 'string', optional: true, pattern: /^[A-Za-z][A-Za-z0-9_]{0,39}$/ },
        direction: { type: 'enum', values: ['up', 'down'], optional: true },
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
  },
};

function publicRoutine(doc) {
  return {
    id: doc._id.slice(ROUTINE_PREFIX.length),
    name: doc.name,
    description: doc.description || '',
    steps: doc.steps,
    variables: doc.variables || [],
    createdBy: doc.createdBy || null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function validateRoutineSteps(steps) {
  const variables = new Set();
  for (const [index, step] of steps.entries()) {
    const { action } = step;
    const needsTarget = ['click', 'double_click', 'right_click'].includes(action.type);
    if (needsTarget && !String(step.target || '').trim()) {
      throw new MoleculerClientError(
        `Step ${index + 1}: a click needs a target description.`,
        422,
        'INVALID_ROUTINE'
      );
    }
    if (action.type === 'key' && !screen.normalizeKey(action.key)) {
      throw new MoleculerClientError(`Step ${index + 1}: key not allowed.`, 422, 'INVALID_ROUTINE');
    }
    if (action.type === 'type') {
      if (Boolean(action.text) === Boolean(action.variable)) {
        throw new MoleculerClientError(
          `Step ${index + 1}: typing needs either text or a variable.`,
          422,
          'INVALID_ROUTINE'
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
      ],
    }),
  ],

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
        expectation: { type: 'string', optional: true, max: 500 },
        purpose: { type: 'enum', values: ['click', 'type'], optional: true },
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
      },
      openapi: {
        summary: 'Read a shared application screen and propose one step (CET Companion)',
        description:
          "Reads a screenshot of the window the user shares in the CET Companion. Tasks: describe (summary, text, operable elements), locate (find a described element), describe_point (name the element under a click, for recording routines), next_step (propose exactly one input step toward a goal), instruct (classify a chat message as instruction, goal or question; for an instruction return exactly the steps it names, as target descriptions), verify (check that an expectation such as a field value is visible). The service never executes input; every proposed step needs the user's confirmation in the companion. The screenshot goes to the vision provider and is not stored.",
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
                    enum: ['click', 'type'],
                    description: 'locate only: type = find the input field itself, not its label',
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
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const p = ctx.params;
        if (p.task === 'next_step' && !p.goal) {
          throw new MoleculerClientError('next_step needs a goal.', 422, 'GOAL_REQUIRED');
        }
        if (p.task === 'locate' && !p.target) {
          throw new MoleculerClientError('locate needs a target.', 422, 'TARGET_REQUIRED');
        }
        if (p.task === 'instruct' && !p.instruction) {
          throw new MoleculerClientError(
            'instruct needs the instruction.',
            422,
            'INSTRUCTION_REQUIRED'
          );
        }
        if (p.task === 'verify' && !p.expectation) {
          throw new MoleculerClientError(
            'verify needs an expectation.',
            422,
            'EXPECTATION_REQUIRED'
          );
        }
        if (p.task === 'describe_point') {
          if (!p.point || p.point.x >= p.screen.width || p.point.y >= p.screen.height) {
            throw new MoleculerClientError(
              'describe_point needs a point on the screen.',
              422,
              'POINT_REQUIRED'
            );
          }
        }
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
            maxTokens: 2000,
          });
        } catch (err) {
          if (err instanceof MoleculerError) throw err;
          this.logger.warn('companion: vision provider failed', {
            task: p.task,
            status: err.response?.status ?? err.status ?? null,
            code: err.code ?? null,
            message: String(err.message || '').slice(0, 200),
          });
          throw new MoleculerError('Vision provider failed.', 502, 'VISION_FAILED');
        }
        const result = screen.interpret(p.task, raw, p.screen, mode);
        if (!result.ok) {
          throw new MoleculerError('Vision model answer was unreadable.', 502, result.error);
        }
        const { ok: _ok, ...body } = result;
        return { task: p.task, ...body, ms: Date.now() - startedAt };
      },
    },

    createRoutine: {
      rest: 'POST /routines',
      params: {
        name: { type: 'string', min: 1, max: 120, trim: true },
        description: { type: 'string', optional: true, max: 1000 },
        steps: { type: 'array', min: 1, max: MAX_STEPS, items: ROUTINE_STEP },
      },
      openapi: {
        summary: 'Save a routine the user taught the CET Companion',
        description:
          'A routine is a list of steps with target descriptions (not screen positions), recorded while the user performed it. Replaying it locates each target again and still asks the user to confirm every step. Typed values are either literal text or a named variable asked for at replay; passwords are never stored.',
        tags: [OPENAPI_TAG],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'steps'],
                properties: {
                  name: { type: 'string', example: 'Vertragssuche nach Zählpunkt' },
                  description: { type: 'string' },
                  steps: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['action', 'target'],
                      properties: {
                        action: {
                          type: 'object',
                          example: { type: 'type', variable: 'zaehlpunkt' },
                        },
                        target: { type: 'string', example: "Eingabefeld 'Zählpunkt'" },
                        hint: {
                          type: 'object',
                          example: { x: 350, y: 160, width: 1280, height: 800 },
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
        const steps = ctx.params.steps.map((step) => ({
          ...step,
          action: {
            ...step.action,
            ...(step.action.key ? { key: screen.normalizeKey(step.action.key) } : {}),
          },
        }));
        const variables = validateRoutineSteps(steps);
        const at = nowIso();
        const doc = {
          _id: `${ROUTINE_PREFIX}${crypto.randomUUID()}`,
          type: 'routine',
          tenantId,
          name: ctx.params.name,
          description: ctx.params.description || '',
          steps,
          variables,
          createdBy: userId,
          createdAt: at,
          updatedAt: at,
        };
        await this.db.put(doc);
        return publicRoutine(doc);
      },
    },

    listRoutines: {
      rest: 'GET /routines',
      params: {},
      openapi: { summary: "List the tenant's CET Companion routines", tags: [OPENAPI_TAG] },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const result = await this.db.find({ selector: { tenantId, type: 'routine' } });
        return {
          routines: result.docs
            .map(publicRoutine)
            .sort((a, b) => a.name.localeCompare(b.name, 'de')),
        };
      },
    },

    getRoutine: {
      rest: 'GET /routines/:id',
      params: { id: { type: 'uuid' } },
      openapi: {
        summary: 'Get one CET Companion routine',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        return publicRoutine(await this.loadRoutine(ctx.params.id, tenantId));
      },
    },

    deleteRoutine: {
      rest: 'DELETE /routines/:id',
      params: { id: { type: 'uuid' } },
      openapi: {
        summary: 'Delete a CET Companion routine',
        tags: [OPENAPI_TAG],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
      },
      async handler(ctx) {
        const { tenantId } = guard(ctx);
        const doc = await this.loadRoutine(ctx.params.id, tenantId);
        await this.db.remove(doc);
        return { deleted: true, id: ctx.params.id };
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
        routineId: { type: 'uuid', optional: true },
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
                  routineId: { type: 'string', format: 'uuid' },
                  note: { type: 'string' },
                },
              },
            },
          },
        },
      },
      async handler(ctx) {
        const { tenantId, userId } = guard(ctx);
        const { sessionId, kind, action, target, goal, routineId, note } = ctx.params;
        const at = nowIso();
        const doc = {
          _id: `${JOURNAL_PREFIX}${sessionId}:${at}:${crypto.randomBytes(4).toString('hex')}`,
          type: 'journal',
          tenantId,
          sessionId,
          userId,
          kind,
          ...(action ? { action } : {}),
          ...(target ? { target } : {}),
          ...(goal ? { goal } : {}),
          ...(routineId ? { routineId } : {}),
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
        });
        return {
          steps: result.docs
            .map(({ _id: _i, _rev: _r, type: _k, tenantId: _t, ...rest }) => rest)
            .sort((a, b) => a.at.localeCompare(b.at)),
        };
      },
    },
  },

  methods: {
    async loadRoutine(id, tenantId) {
      try {
        const doc = await this.db.get(`${ROUTINE_PREFIX}${id}`);
        if (doc.tenantId === tenantId) return doc;
      } catch (err) {
        if (err.status !== 404) throw err;
      }
      throw new MoleculerClientError('Routine not found.', 404, 'NOT_FOUND');
    },
  },
};
