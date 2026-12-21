'use strict';

// REST actions of the workbench service for fault injection (RFP IR-005, src/fault-injection.js):
// /api/workbench/fault-injection. The tenant comes from the authenticated principal only; only a
// tenant or platform admin of a listed tenant may call them. Every call is logged with tenant,
// actor and the injection, never with a token. Spread into the workbench actions as a plain object
// so the operation index resolves them statically.

const { Errors } = require('moleculer');
const { principal } = require('./domain-router-policy');
const { workbenchOpenApi } = require('./workbench-contract');
const {
  MODES,
  SOURCES,
  clearInjections,
  enabledFor,
  listInjections,
  setInjection,
} = require('./fault-injection');

const ADMIN_ROLES = ['ROLE_TENANT_ADMIN', 'ROLE_ADMIN'];
const DOC_PARAMS = {
  source: { type: 'string', enum: [...SOURCES] },
  mode: { type: 'string', enum: [...MODES] },
  turns: { type: 'number' },
};

const clientError = (message, status, type) =>
  new Errors.MoleculerClientError(message, status, type);

function admittedPrincipal(ctx, env = process.env) {
  const p = principal(ctx, ctx.params);
  if (!enabledFor(p.tenantId, env))
    throw clientError('Workbench resource not found', 404, 'WORKBENCH_NOT_FOUND');
  if (!p.roles.some((role) => ADMIN_ROLES.includes(role)))
    throw clientError('Fault injection requires a tenant admin role', 403, 'WORKBENCH_FORBIDDEN');
  return p;
}

const EXAMPLE = { source: 'tenant-memory', mode: 'unavailable', turns: 3 };

function restAction(rest, summary, run, docParams = {}) {
  const openapi = workbenchOpenApi(rest, summary, [], docParams);
  const body = openapi.requestBody?.content?.['application/json'];
  if (body) {
    // The handler checks the fields after the feature gate, so the schema names them without
    // a validator-level requirement.
    delete body.schema.required;
    body.examples = { minimal: { value: EXAMPLE } };
  }
  return {
    rest,
    // Checked in the handler, after the feature and role gates: a disabled feature answers 404.
    params: Object.fromEntries(
      Object.keys(docParams).map((name) => [name, { type: 'any', optional: true }])
    ),
    openapi,
    handler(ctx) {
      const p = admittedPrincipal(ctx);
      const result = run(p, ctx.params || {});
      this.logger.info('Workbench fault injection', {
        operation: rest.split(' ')[0],
        tenantId: p.tenantId,
        actorId: p.actorId,
        ...(result.injection || {}),
      });
      return result.body;
    },
  };
}

module.exports = {
  'faultInjection.set': restAction(
    'POST /fault-injection',
    'Make a source of the own tenant fail on purpose for 1-10 turns (source, mode and turns are required; acceptance tests only)',
    (p, params) => {
      const injection = setInjection(p.tenantId, params);
      if (injection.error)
        throw clientError(`Invalid fault injection: ${injection.error}`, 422, 'WORKBENCH_INVALID');
      const logged = { source: injection.source, mode: injection.mode, turns: injection.remaining };
      return { injection: logged, body: { injection } };
    },
    DOC_PARAMS
  ),
  'faultInjection.list': restAction(
    'GET /fault-injection',
    'Active fault injections of the own tenant (acceptance tests only)',
    (p) => ({ body: { items: listInjections(p.tenantId) } })
  ),
  'faultInjection.clear': restAction(
    'DELETE /fault-injection',
    'Remove all fault injections of the own tenant (acceptance tests only)',
    (p) => {
      const cleared = clearInjections(p.tenantId);
      return { injection: { cleared }, body: { cleared } };
    }
  ),
};
