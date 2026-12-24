'use strict';

// Exit package of a tenant (RFP NFR-005): the agreed object classes in one JSON package with a
// manifest of counts, hashes, sources, limits and the elements that are not portable. Every class
// is read through the regular action of its owning service, so the same access rules apply.
// See src/tenant-exit.js and docs/governance/operations-exit.md.

const { principal, deny } = require('../src/domain-router-policy');
const exit = require('../src/tenant-exit');

const ADMIN_ROLES = new Set(['ROLE_TENANT_ADMIN', 'ROLE_ADMIN', 'ROLE_UTILITY_HQ']);

module.exports = {
  name: 'tenant-exit',
  actions: {
    package: {
      params: {},
      openapi: {
        summary: 'Exit package of the tenant: object classes with manifest, hashes and limits',
        tags: ['Exit'],
      },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        if (!p.roles.some((role) => ADMIN_ROLES.has(role)))
          deny('The exit package requires a tenant admin');
        const result = await exit.buildPackage({
          call: (action, params = {}) => ctx.call(action, params),
          principal: p,
          release: require('../package.json').version,
        });
        this.logger.info('Tenant exit package built', {
          tenantId: p.tenantId,
          classes: result.manifest.classes.map(({ key, status, count }) => ({
            key,
            status,
            count,
          })),
        });
        return result;
      },
    },
  },
};
