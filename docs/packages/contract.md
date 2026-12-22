# Packages and the platform contract

A package configures CET for one task (for example accompanying a grid connection request). It is
data, not code. Generic engines evaluate it; the platform stays one build for every tenant.

## Layout

```
packages/<id>/
  package.yaml          manifest: version, contract major, engines, params, tenant extensions,
                        scope, grounding sources, review
  casetypes/*.yaml      case types: types, derived values, checklist items, handover note facts
  rules/*.yaml          deadline, hint and sequence rules with basis, sources and review state
  handover.yaml         roles (default names) and handover triggers
  triggers/*.yaml       typical inputs a case starts with, and what the first answer covers
  tests/*.yaml          deterministic test cases: facts in, checklist/findings/handover out
```

Schemas: `src/case-packages/schemas/`. Loader and checks: `src/case-packages/contract.js`.

## Conditions

Items, rules and triggers use declarative conditions (`src/case-engines/conditions.js`):
`known`, `isTrue`, `isFalse`, `nonEmpty`, `isDate`, `all`, `any`, `not`, `eq`, `ne`, `gt`, `gte`,
`lt`, `lte`, `includes`, `includesAny`, `dateGte`, `dateLte`, `some`, `finding`. Numbers may refer
to a package parameter (`{ param: name }`). Texts use `{{path}}` placeholders.

## Tenant extensions

A package declares what a tenant may add: checklist items, dated rules, role names and the
parameters marked `tenantOverride`. Tenant content never flows back into a package.

## Keeping packages intact

- Contract major version (`CONTRACT_VERSION`, `SUPPORTED_MAJORS`); a package names its major.
- `npm run check:package-contract` and `tests/case-packages/packages.test.js` validate every package
  and run its test cases on every change.
- Engines live in the domain-free core: no subject terms in `src/case-engines/` and
  `src/case-packages/`.

Planned next (not built): package import into the skill registry, model id → package resolution for
any package, language-model replays of conversation cases before deploy.
