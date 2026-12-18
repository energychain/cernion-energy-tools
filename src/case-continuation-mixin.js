'use strict';

const { principal, deny } = require('./domain-router-policy');
const { normalizeIdentifiers, rawContentAllowed } = require('./case-linking');
const {
  sameStrongSubject,
  openCase,
  strongIdentifiers,
  mergeRefusal,
  MERGE_REFUSALS,
} = require('./case-continuation');
const { Errors } = require('moleculer');
const { randomUUID } = require('node:crypto');

module.exports = {
  actions: {
    'cases.continuationCandidates': {
      visibility: 'protected',
      params: {
        identifiers: { type: 'array', max: 20, items: 'object' },
        // Cases the person named by their case number (UAT COR-004): visible open ones come first.
        cetCaseIds: { type: 'array', max: 5, items: 'string', optional: true },
      },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        const types = this.casePolicy(p).identifierTypes;
        const identifiers = normalizeIdentifiers(ctx.params.identifiers, types);
        const named = new Set(ctx.params.cetCaseIds || []);
        const visible = await this.visibleStates(p);
        // Diagnosis (UAT COR-003/004 on d616b630: a second chat with the same reference opened a
        // new case): counts only, never identifier values.
        // Cases of the tenant the visibility check hides from this person, and the sensitivity
        // levels that hide them (level names and counts only).
        const tenantStates = (await this.db.allDocs({ include_docs: true })).rows
          .map((row) => row.doc)
          .filter((state) => state?.cetCaseId && state.tenantId === p.tenantId);
        const hidden = tenantStates.filter(
          (state) =>
            !(state.sensitivityFlags || []).every((flag) => (p.clearance || []).includes(flag))
        );
        this.logger?.info?.('Case continuation lookup', {
          tenantId: p.tenantId,
          tenantCases: tenantStates.length,
          hiddenBySensitivity: hidden.length,
          hidingLevels: [...new Set(hidden.flatMap((state) => state.sensitivityFlags || []))].slice(
            0,
            10
          ),
          clearance: (p.clearance || []).slice(0, 10),
          visible: visible.length,
          open: visible.filter(openCase).length,
          withStrongIdentifiers: visible.filter(
            (state) => strongIdentifiers(state.typedIdentifiers || [], types).length
          ).length,
          strongQuery: strongIdentifiers(identifiers, types).length,
          sameKind: visible.filter((state) =>
            strongIdentifiers(state.typedIdentifiers || [], types).some((row) =>
              identifiers.some((query) => query.kind === row.kind)
            )
          ).length,
        });
        const states = visible
          .filter(
            (state) =>
              openCase(state) &&
              (named.has(state.cetCaseId) ||
                sameStrongSubject(identifiers, state.typedIdentifiers, types))
          )
          .sort(
            (a, b) =>
              Number(named.has(b.cetCaseId)) - Number(named.has(a.cetCaseId)) ||
              String(b.updatedAt).localeCompare(String(a.updatedAt)) ||
              a.cetCaseId.localeCompare(b.cetCaseId)
          );
        const items = [];
        for (const state of states)
          items.push({
            ...(await this.readCaseSummary(p, state)),
            own: state.actorId === p.actorId,
            canContinue: rawContentAllowed(p, state),
            updatedAt: state.updatedAt,
            ...(named.has(state.cetCaseId) ? { named: true } : {}),
          });
        return { items };
      },
    },
    'cases.mergeConfirmed': {
      visibility: 'protected',
      params: {
        cetCaseId: 'string',
        sourceCaseIds: { type: 'array', min: 1, max: 20, items: 'string' },
        confirmed: { type: 'boolean' },
        // Every merge and separation states its reason (RFP FR-COR-004).
        reason: { type: 'string', trim: true, min: 3, max: 500 },
        // The case-state turn of the target at the merge: what came later is assigned on a
        // separation (FR-COR-004).
        targetCaseTurn: { type: 'number', integer: true, min: 0, optional: true },
      },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        if (ctx.params.confirmed !== true) deny('Explicit merge confirmation required');
        const target = await this.loadCase(p, ctx.params.cetCaseId);
        if (!openCase(target)) deny('Open case required');
        const types = this.casePolicy(p).identifierTypes;
        const loaded = await Promise.all(
          [...new Set(ctx.params.sourceCaseIds)].map((id) => this.loadCase(p, id))
        );
        const sources = loaded.filter((source) => source.mergedInto !== target.cetCaseId);
        // A refused merge is named and audited (RFP FR-COR-003); nothing is merged.
        const refused = sources
          .map((source) => ({ source, refusal: mergeRefusal(target, source, types) }))
          .find((row) => row.refusal);
        if (refused) {
          await this.auditCaseAccess(
            p,
            target,
            'corrected',
            randomUUID(),
            refused.source.cetCaseId,
            { decision: 'merge_refused', reason: refused.refusal }
          );
          throw new Errors.MoleculerClientError(
            MERGE_REFUSALS[refused.refusal],
            403,
            refused.refusal,
            {
              sourceCaseId: refused.source.cetCaseId,
            }
          );
        }
        for (const source of sources) {
          // Retain the complete source as evidence; never delete its document or journal.
          const entryId = randomUUID();
          await this.auditCaseAccess(p, target, 'corrected', entryId, source.cetCaseId, {
            decision: 'merge_confirmed',
            reason: ctx.params.reason,
          });
          target.mergedCases = [
            ...(target.mergedCases || []).filter((item) => item.cetCaseId !== source.cetCaseId),
            {
              cetCaseId: source.cetCaseId,
              snapshot: source,
              entryId,
              reason: ctx.params.reason,
              mergedAt: new Date().toISOString(),
              ...(Number.isInteger(ctx.params.targetCaseTurn)
                ? { targetCaseTurn: ctx.params.targetCaseTurn }
                : {}),
            },
          ];
          target.sensitivityFlags = [
            ...new Set([...target.sensitivityFlags, ...source.sensitivityFlags]),
          ];
          target.caseStateVersion++;
          await this.saveState(p, target);
          source.mergedInto = target.cetCaseId;
          source.caseStateVersion++;
          await this.saveState(p, source);
        }
        return {
          merged: sources.map((source) => source.cetCaseId),
          cetCaseId: target.cetCaseId,
          caseStateVersion: target.caseStateVersion,
        };
      },
    },
    // Reverses a confirmed merge (RFP FR-COR-004): the source case becomes an open, independent
    // case again with its retained document and journal; the target keeps everything it gained in
    // the meantime. Without sourceCaseId the most recent merge is reversed. Audited like the merge.
    'cases.unmergeConfirmed': {
      visibility: 'protected',
      params: {
        cetCaseId: 'string',
        sourceCaseId: { type: 'string', optional: true },
        confirmed: { type: 'boolean' },
        reason: { type: 'string', trim: true, min: 3, max: 500 },
        // Where each item added after the merge went: current, separated or both (FR-COR-004).
        assignment: {
          type: 'array',
          optional: true,
          max: 100,
          items: {
            type: 'object',
            props: {
              kind: { type: 'enum', values: ['evidence', 'task'] },
              id: { type: 'string', max: 20 },
              to: { type: 'enum', values: ['current', 'separated', 'both'] },
            },
            strict: 'remove',
          },
        },
      },
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        if (ctx.params.confirmed !== true) deny('Explicit confirmation required');
        const target = await this.loadCase(p, ctx.params.cetCaseId);
        const merged = target.mergedCases || [];
        const entry = ctx.params.sourceCaseId
          ? merged.find((item) => item.cetCaseId === ctx.params.sourceCaseId)
          : merged.at(-1);
        if (!entry) deny('No merged case to separate');
        const source = await this.loadCase(p, entry.cetCaseId);
        if (source.mergedInto !== target.cetCaseId) deny('Case is not merged into this case');
        await this.auditCaseAccess(p, target, 'corrected', randomUUID(), source.cetCaseId, {
          decision: 'unmerge_confirmed',
          mergeEntryId: entry.entryId,
          reason: ctx.params.reason,
          ...(ctx.params.assignment ? { assignment: ctx.params.assignment } : {}),
        });
        target.mergedCases = merged.filter((item) => item.cetCaseId !== source.cetCaseId);
        target.caseStateVersion++;
        await this.saveState(p, target);
        delete source.mergedInto;
        source.caseStateVersion++;
        await this.saveState(p, source);
        return {
          restored: source.cetCaseId,
          cetCaseId: target.cetCaseId,
          caseStateVersion: target.caseStateVersion,
        };
      },
    },
  },
};
