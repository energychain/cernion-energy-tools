'use strict';

const { withReadableRoles, roleLabel, roleLabels } = require('../src/role-labels');

describe('readable role names', () => {
  test('a known role id becomes the label of its most specific product role', () => {
    expect(withReadableRoles('an ROLE_TENANT_ADMIN')).toBe('an Mandantenverantwortung');
    expect(withReadableRoles('ROLE_PROCESS_OWNER')).toBe('Prozessverantwortung');
    expect(withReadableRoles('ROLE_USER')).toBe('Fachbearbeitung');
  });

  test('an unknown role id becomes a neutral name, plain text stays as it is', () => {
    expect(withReadableRoles('an ROLE_UNKNOWN_X')).toBe('an zuständige Funktion');
    expect(withReadableRoles('Teamleitung Abrechnung')).toBe('Teamleitung Abrechnung');
    expect(withReadableRoles(undefined)).toBe('');
  });

  test('single roles and role lists read the same way, duplicates named once', () => {
    expect(roleLabel('ROLE_TENANT_ADMIN')).toBe('Mandantenverantwortung');
    expect(roleLabel(' Teamleitung Abrechnung ')).toBe('Teamleitung Abrechnung');
    expect(roleLabels(['ROLE_UNKNOWN_A', 'ROLE_UNKNOWN_B', ''])).toEqual(['zuständige Funktion']);
  });
});
