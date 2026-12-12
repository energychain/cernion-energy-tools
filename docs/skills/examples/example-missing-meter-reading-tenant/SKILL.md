---
name: example-missing-meter-reading-tenant
description: >-
  Tenant variant of the clarification of a missing or implausible meter reading: this utility
  never estimates for commercial customers and always asks for a photo of the meter first.
  Use when a meter reading for a billing period is missing, implausible or disputed.
license: CC0-1.0 (synthetic example, no real procedure)
metadata:
  version: '1'
  cet-domains: 'abrechnung'
  cet-overrides: 'example-missing-meter-reading'
  cet-language: 'en'
---

> Synthetic example of a tenant skill that overrides a global skill inside one tenant.

## Procedure

1. Ask the customer for a photo of the meter with a visible date.
2. If there is no photo after 5 working days, request a reading from the metering point
   operator.
3. Commercial customers: never estimate; escalate to the team lead instead.
4. Private customers: proceed as in the global skill `example-missing-meter-reading`.
