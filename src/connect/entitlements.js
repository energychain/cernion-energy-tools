'use strict';

/**
 * Cernion Connect access check (CC-03).
 *
 * A specialist call is allowed only when every condition holds at once:
 * active platform connection, entitlement snapshot of the same tenant with an
 * active order inside its term, an active membership with specialist access
 * and an assigned seat, and the module ordered for the tenant and assigned to
 * the member. Rights are intersected, never added: a module reached through
 * another one (e.g. BRIEF summarising REG findings) must pass on its own.
 *
 * The snapshot comes from the Tenant Console
 * (GET /api/tenants/:id/connect/entitlements). Tenant and member come from the
 * connection, never from tool arguments.
 */

const deny = (reason) => ({ allowed: false, reason });

function findActiveMember(snapshot, memberId) {
  return (snapshot.members || []).find((m) => m.memberId === memberId && m.status === 'active');
}

function checkModules(snapshot, member, modules, prefix = '') {
  for (const module of modules) {
    if (!module || !(snapshot.modules || []).includes(module)) return `${prefix}module_not_ordered`;
    if (!(member.modules || []).includes(module)) return `${prefix}module_not_assigned`;
  }
  return null;
}

function checkAccess({ snapshot, connection, module, sourceModules = [] }) {
  if (connection?.status !== 'active') return deny('connection_revoked');
  if (!snapshot) return deny('no_active_order');
  if (snapshot.tenantId !== connection.tenantId) return deny('tenant_mismatch');
  if (snapshot.status === 'outside_term') return deny('outside_term');
  if (snapshot.status !== 'active') return deny('no_active_order');

  const member = findActiveMember(snapshot, connection.memberId);
  if (!member) return deny('member_not_active');
  if (member.fachAccess !== true) return deny('no_fach_access');
  if (member.seat !== 'assigned') return deny('no_seat');

  const moduleError =
    checkModules(snapshot, member, [module]) ||
    checkModules(snapshot, member, sourceModules, 'source_');
  if (moduleError) return deny(moduleError);

  return {
    allowed: true,
    tenantId: snapshot.tenantId,
    memberId: member.memberId,
    orderId: snapshot.orderId,
    module,
    snapshotVersion: snapshot.version,
  };
}

module.exports = { checkAccess };
