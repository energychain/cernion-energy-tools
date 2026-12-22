'use strict';

// Role ids are shown as readable German role names in answer and notice text (UAT IR-005 side
// findings recheck: ROLE_TENANT_ADMIN appeared verbatim in an answer). Synthetic values only.

const { ROLE_LABELS, roleLabel, roleLabels } = require('../src/role-labels');
const { TOKEN_ROLES } = require('../src/auth/token-policy');

describe('role labels', () => {
  test('a known role id reads as its German label', () => {
    expect(roleLabel('ROLE_TENANT_ADMIN')).toBe('Mandanten-Administration');
    expect(roleLabel('ROLE_PROCESS_OWNER')).toBe('Prozessverantwortung');
    expect(roleLabel(' ROLE_SUPPORT_READONLY ')).toBe('Support (nur lesend)');
  });

  test('every token role has a label', () => {
    const missing = TOKEN_ROLES.filter((role) => !Object.hasOwn(ROLE_LABELS, role));
    expect(missing).toEqual([]);
  });

  test('an unknown role id reads in a readable form, never verbatim', () => {
    expect(roleLabel('ROLE_SYN_TEAM_ALPHA')).toBe('Syn Team Alpha');
    expect(roleLabel('ROLE_OPS')).toBe('Ops');
    expect(roleLabel('ROLE_')).toBe('ROLE_');
  });

  test('other values pass through unchanged', () => {
    expect(roleLabel('Teamleitung SYN')).toBe('Teamleitung SYN');
    expect(roleLabel('')).toBe('');
    expect(roleLabel(null)).toBe('');
    expect(roleLabel('toString')).toBe('toString');
  });

  test('a list names each label once', () => {
    expect(roleLabels(['ROLE_GRID_PLANNING', 'ROLE_NETZPLANUNG', 'ROLE_TENANT_ADMIN', ''])).toEqual(
      ['Netzplanung', 'Mandanten-Administration']
    );
    expect(roleLabels('ROLE_ADMIN')).toEqual(['Plattform-Administration']);
  });
});
