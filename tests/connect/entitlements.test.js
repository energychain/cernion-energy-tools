'use strict';

const { checkAccess } = require('../../src/connect/entitlements');

const snapshot = (overrides = {}) => ({
  tenantId: 'testwerk-nord',
  status: 'active',
  version: 4,
  orderId: 'cord-1',
  modules: ['REG', 'BRIEF'],
  quota: { calls: 1000, window: 'calendar_month' },
  members: [
    {
      memberId: 'cmem-ada',
      role: 'member',
      status: 'active',
      fachAccess: true,
      modules: ['REG', 'BRIEF'],
      seat: 'assigned',
    },
    {
      memberId: 'cmem-brief',
      role: 'member',
      status: 'active',
      fachAccess: true,
      modules: ['BRIEF'],
      seat: 'assigned',
    },
    {
      memberId: 'cmem-admin',
      role: 'tenant_admin',
      status: 'active',
      fachAccess: false,
      modules: [],
      seat: 'none',
    },
    {
      memberId: 'cmem-invited',
      role: 'member',
      status: 'invited',
      fachAccess: true,
      modules: ['REG'],
      seat: 'reserved',
    },
  ],
  ...overrides,
});

const connection = (overrides = {}) => ({
  id: 'ccon-1',
  tenantId: 'testwerk-nord',
  memberId: 'cmem-ada',
  provider: 'chatgpt',
  status: 'active',
  ...overrides,
});

describe('Connect access check (intersection, never addition)', () => {
  test('grants access only when every condition holds', () => {
    expect(checkAccess({ snapshot: snapshot(), connection: connection(), module: 'REG' })).toEqual({
      allowed: true,
      tenantId: 'testwerk-nord',
      memberId: 'cmem-ada',
      orderId: 'cord-1',
      module: 'REG',
      snapshotVersion: 4,
    });
  });

  test.each([
    ['revoked connection', { connection: connection({ status: 'revoked' }) }, 'connection_revoked'],
    ['missing snapshot', { snapshot: null }, 'no_active_order'],
    ['no active order', { snapshot: snapshot({ status: 'no_active_order' }) }, 'no_active_order'],
    ['outside contract term', { snapshot: snapshot({ status: 'outside_term' }) }, 'outside_term'],
    [
      'other tenant snapshot',
      { snapshot: snapshot({ tenantId: 'testwerk-sued' }) },
      'tenant_mismatch',
    ],
    ['removed member', { connection: connection({ memberId: 'cmem-gone' }) }, 'member_not_active'],
    [
      'invitation not accepted',
      { connection: connection({ memberId: 'cmem-invited' }) },
      'member_not_active',
    ],
    [
      'administration only',
      { connection: connection({ memberId: 'cmem-admin' }) },
      'no_fach_access',
    ],
    ['module not ordered', { module: 'GRID' }, 'module_not_ordered'],
    [
      'module not assigned to member',
      { connection: connection({ memberId: 'cmem-brief' }) },
      'module_not_assigned',
    ],
  ])('%s is denied', (_label, change, reason) => {
    const args = { snapshot: snapshot(), connection: connection(), module: 'REG', ...change };
    expect(checkAccess(args)).toEqual({ allowed: false, reason });
  });

  test('a member without a seat is denied even with specialist access', () => {
    const noSeat = snapshot();
    noSeat.members[0] = { ...noSeat.members[0], seat: 'none' };
    expect(checkAccess({ snapshot: noSeat, connection: connection(), module: 'REG' })).toEqual({
      allowed: false,
      reason: 'no_seat',
    });
  });

  test('BRIEF never unlocks REG data for a member without REG', () => {
    // Abnahmeszenario 4: Team mit BRIEF ohne REG
    const briefOnly = snapshot({ modules: ['BRIEF'] });
    expect(
      checkAccess({ snapshot: briefOnly, connection: connection(), module: 'REG' }).reason
    ).toBe('module_not_ordered');
    expect(
      checkAccess({
        snapshot: briefOnly,
        connection: connection(),
        module: 'BRIEF',
        sourceModules: ['REG'],
      }).reason
    ).toBe('source_module_not_ordered');
  });

  test('unknown module names never pass', () => {
    expect(
      checkAccess({ snapshot: snapshot(), connection: connection(), module: undefined }).reason
    ).toBe('module_not_ordered');
  });
});
