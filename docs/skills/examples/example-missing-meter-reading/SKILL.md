---
name: example-missing-meter-reading
description: >-
  Guides the clarification of a missing or implausible meter reading for a billing period:
  which sources to check first, which deadlines apply and when a reading may be estimated.
  Use when a meter reading for a billing or settlement period is missing, implausible or
  disputed by the customer.
license: CC0-1.0 (synthetic example, no real procedure)
metadata:
  version: '1'
  cet-domains: 'abrechnung,marktkommunikation'
  cet-valid-from: '2026-01-01'
  cet-language: 'en'
---

> Synthetic example for the delivery contract. It describes no real company procedure.

## Goal

A plausible reading for the billing period, documented with its source, before the invoice is
created.

## Starting point

- The billing run reports a missing reading for a metering point, or
- the customer disputes a reading on an invoice.

## Procedure

1. Check whether a reading arrived after the run (inbound market messages of the period).
2. Compare with the previous period and the standard load profile; note the deviation.
3. If no reading exists, request one from the metering point operator and set a reminder.
4. If the deadline in [deadlines](references/deadlines.md) passes without a reading, estimate
   and mark the invoice line as estimated.
5. Document source, date and person responsible for the decision in the case.

## Responsibilities

- Billing clerk: steps 1–5.
- Team lead billing: approves an estimate above the threshold in the deadlines table.

## Typical errors and escalation

- Estimating before the reminder deadline has passed.
- Escalate to the team lead when the customer disputes an estimate a second time.

## Sources

- Synthetic example; in a real skill, each rule names its regulatory or internal source.
