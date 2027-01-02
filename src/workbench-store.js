'use strict';

const { randomBytes } = require('node:crypto');
const { Errors } = require('moleculer');
const { normalizeMappingEmail } = require('./workbench-identity');

const now = () => new Date().toISOString();
const randomSuffix = () => randomBytes(4).toString('hex');
const key = (...parts) => parts.map((p) => encodeURIComponent(String(p))).join(':');

function notFound(message = 'Workbench resource not found') {
  throw new Errors.MoleculerClientError(message, 404, 'WORKBENCH_NOT_FOUND');
}
function conflict(message = 'Workbench mapping conflict') {
  throw new Errors.MoleculerClientError(message, 409, 'WORKBENCH_CONFLICT');
}
function disabled(message = 'Workbench mapping disabled') {
  throw new Errors.MoleculerClientError(message, 403, 'WORKBENCH_DISABLED');
}

function conversationId(tenantId, client, conversationIdValue) {
  return key('conversation', tenantId, client, conversationIdValue);
}
function identityId(client, externalOrgId, externalUserId) {
  return key('identity', client, externalOrgId, externalUserId);
}
function tenantMappingId(client, externalOrgId) {
  return key('tenant', client, externalOrgId);
}
function ownOrganisationId(tenantId) {
  return key('own-organisation', tenantId);
}
function deliveryId(tenantId, clientId) {
  return key('delivery', tenantId, clientId);
}
function evidenceId(tenantId, caseId, id) {
  return key('evidence', tenantId, caseId, id);
}
function turnMemoryId(tenantId, caseId) {
  return key('turn-memory', tenantId, caseId);
}
function caseStateId(tenantId, caseId) {
  return key('case-state', tenantId, caseId);
}
// Across conversations only person attributes carry over: the goal, the verbatim excerpt
// (basis) and the stated content belong to the conversation they were said in (CTX-01: an
// earlier message's object reappeared in a new case as "nach deiner Angabe").
function personContext(context) {
  if (!context || typeof context !== 'object') return null;
  const person = { ...context, goal: '' };
  delete person.basis;
  delete person.statement;
  return person;
}

function userContextId(tenantId, actorId) {
  return key('user-context', tenantId, actorId);
}
function workspaceContextId(tenantId, client, workspaceId) {
  return key('workspace-context', tenantId, client, workspaceId);
}
function contextRefId(tenantId, contextRefIdValue) {
  return key('context-ref', tenantId, contextRefIdValue);
}
function playbookId(tenantId, id) {
  return key('playbook', tenantId, id);
}
function caseRuleId(tenantId, ruleId) {
  return key('case-rule', tenantId, ruleId);
}
function skillVersionId(tenantId, skillId, version) {
  return key('skill-version', tenantId, skillId, version);
}
function skillAuditId(tenantId, skillId, transition, version) {
  return key('skill-audit', tenantId, skillId, transition, version);
}
function inboxTaskId(tenantId, id) {
  return key('inbox-task', tenantId, id);
}
function toolRunId(tenantId, id) {
  return key('tool-run', tenantId, id);
}
function mailAccountId(tenantId, id) {
  return key('mail-account', tenantId, id);
}
function williMappingId(tenantId, mandantId, userKey) {
  return key('willi-mako-mapping', tenantId, mandantId, userKey);
}
function williEmailIndexId(tenantId, mandantId, email) {
  return key('willi-mako-email-index', tenantId, mandantId, email);
}
function williRoleAlignmentId(tenantId, profile) {
  return key('willi-mako-role-alignment', tenantId, profile);
}

class WorkbenchStore {
  constructor({
    conversationsDb,
    identityDb,
    deliveryDb,
    evidenceDb,
    turnMemoryDb,
    contextDb,
    playbookDb,
    inboxDb,
    toolRunDb,
    mailAccountDb,
  }) {
    this.conversationsDb = conversationsDb;
    this.identityDb = identityDb;
    this.deliveryDb = deliveryDb;
    this.evidenceDb = evidenceDb;
    this.turnMemoryDb = turnMemoryDb || conversationsDb;
    this.contextDb = contextDb || conversationsDb;
    this.playbookDb = playbookDb || conversationsDb;
    this.inboxDb = inboxDb || conversationsDb;
    this.toolRunDb = toolRunDb || conversationsDb;
    this.mailAccountDb = mailAccountDb || conversationsDb;
  }

  async linkConversation(input) {
    const _id = conversationId(input.tenantId, input.client, input.conversationId);
    let existing = null;
    try {
      existing = await this.conversationsDb.get(_id);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    if (existing?.cetCaseId && existing.cetCaseId !== input.cetCaseId && !input.overwrite) {
      conflict('Conversation already linked to a different CET case');
    }
    const timestamp = now();
    const doc = Object.assign(existing ? { ...existing } : {}, {
      _id,
      type: 'workbench_conversation',
      tenantId: input.tenantId,
      client: input.client,
      externalConversationId: input.conversationId,
      openWebuiConversationId: input.openWebuiConversationId || input.conversationId,
      openWebuiUserId: input.openWebuiUserId || existing?.openWebuiUserId || null,
      openWebuiOrgId: input.openWebuiOrgId || existing?.openWebuiOrgId || null,
      cetCaseId: input.cetCaseId || existing?.cetCaseId || null,
      caseStateVersion: input.caseStateVersion || existing?.caseStateVersion || 1,
      clientId: input.clientId || existing?.clientId || null,
      lastEventCursor: input.lastEventCursor || existing?.lastEventCursor || null,
      mappingState:
        input.cetCaseId || existing?.cetCaseId ? 'linked' : existing?.mappingState || 'pending',
      enabled: input.enabled !== false,
      createdAt: existing?.createdAt || timestamp,
      updatedAt: timestamp,
    });
    try {
      const saved = await this.conversationsDb.put(doc);
      return { ...doc, _rev: saved.rev };
    } catch (e) {
      if (e.status !== 409) throw e;
      const latest = await this.conversationsDb.get(_id);
      if (latest?.cetCaseId && latest.cetCaseId !== input.cetCaseId && !input.overwrite) {
        conflict('Conversation already linked to a different CET case');
      }
      return this.linkConversation({ ...input, overwrite: input.overwrite || !latest?.cetCaseId });
    }
  }

  async unlinkConversation(input) {
    const doc = await this.conversationsDb.get(
      conversationId(input.tenantId, input.client, input.conversationId)
    );
    await this.conversationsDb.remove(doc);
  }

  // The display reference of a case if it has one; never allocates a new one.
  async existingDisplayRef({ tenantId, caseId }) {
    try {
      return (await this.conversationsDb.get(key('case-display', tenantId, caseId))).ref;
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }

  // The case ids carrying a visible case number (diagnosis of the case search by number).
  async caseIdsForDisplayRef({ tenantId, ref }) {
    const prefix = `${key('case-display', tenantId)}:`;
    const { rows } = await this.conversationsDb.allDocs({
      startkey: prefix,
      endkey: `${prefix}\uffff`,
      include_docs: true,
    });
    return rows
      .map((row) => row.doc)
      .filter((doc) => doc?.ref === ref)
      .map((doc) => doc.caseId);
  }

  async caseDisplayRef({ tenantId, caseId }) {
    const _id = key('case-display', tenantId, caseId);
    try {
      return (await this.conversationsDb.get(_id)).ref;
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    const counterId = key('case-display-sequence', tenantId);
    for (let attempt = 0; attempt < 20; attempt++) {
      let counter;
      try {
        counter = await this.conversationsDb.get(counterId);
      } catch (error) {
        if (error.status !== 404) throw error;
        counter = { _id: counterId, sequence: 0 };
      }
      const sequence = counter.sequence + 1;
      try {
        await this.conversationsDb.put({ ...counter, sequence });
      } catch (error) {
        if (error.status === 409) continue;
        throw error;
      }
      const ref = `F-${sequence}`;
      try {
        await this.conversationsDb.put({
          _id,
          tenantId,
          caseId,
          ref,
          type: 'workbench_case_display',
        });
        return ref;
      } catch (error) {
        if (error.status === 409) return (await this.conversationsDb.get(_id)).ref;
        throw error;
      }
    }
    conflict('Case display sequence conflict');
  }

  async reserveConversation(input) {
    const _id = conversationId(input.tenantId, input.client, input.conversationId);
    const timestamp = now();
    const doc = {
      _id,
      type: 'workbench_conversation',
      tenantId: input.tenantId,
      client: input.client,
      externalConversationId: input.conversationId,
      openWebuiConversationId: input.openWebuiConversationId || input.conversationId,
      openWebuiUserId: input.openWebuiUserId || null,
      openWebuiOrgId: input.openWebuiOrgId || null,
      cetCaseId: null,
      caseStateVersion: 0,
      clientId: input.clientId || null,
      lastEventCursor: null,
      mappingState: 'classifying',
      enabled: true,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    try {
      const saved = await this.conversationsDb.put(doc);
      return { reserved: true, mapping: { ...doc, _rev: saved.rev } };
    } catch (e) {
      if (e.status !== 409) throw e;
      const existing = await this.conversationsDb.get(_id);
      if (existing.enabled === false) disabled('Conversation mapping disabled');
      return { reserved: false, mapping: existing };
    }
  }

  async resolveConversation(input, { optional = false } = {}) {
    try {
      const doc = await this.conversationsDb.get(
        conversationId(input.tenantId, input.client, input.conversationId)
      );
      if (doc.enabled === false) disabled('Conversation mapping disabled');
      return doc;
    } catch (e) {
      if (e.status === 404 && optional) return null;
      if (e.status === 404) notFound('Conversation mapping not found');
      throw e;
    }
  }

  async saveTenantMapping(input) {
    const _id = tenantMappingId(input.client, input.externalOrgId);
    let existing = null;
    try {
      existing = await this.identityDb.get(_id);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    const timestamp = now();
    const doc = Object.assign(existing ? { ...existing } : {}, {
      _id,
      type: 'workbench_tenant_mapping',
      client: input.client,
      externalOrgId: input.externalOrgId,
      cetTenantId: input.cetTenantId,
      defaultClientId: input.defaultClientId || existing?.defaultClientId || null,
      enabled: input.enabled !== false,
      createdAt: existing?.createdAt || timestamp,
      updatedAt: timestamp,
    });
    const saved = await this.identityDb.put(doc);
    return { ...doc, _rev: saved.rev };
  }

  // The tenant's own organisation: its own identifiers and the names configured with them. The
  // disclosure review never restricts these parties; without an entry only the recipient is exempt.
  async saveOwnOrganisation({ tenantId, identifiers, names, changedBy }) {
    const _id = ownOrganisationId(tenantId);
    let existing = null;
    try {
      existing = await this.identityDb.get(_id);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    const doc = {
      ...(existing || {}),
      _id,
      type: 'workbench_own_organisation',
      tenantId,
      identifiers,
      names,
      changedBy: changedBy || null,
      createdAt: existing?.createdAt || now(),
      updatedAt: now(),
    };
    const saved = await this.identityDb.put(doc);
    return { ...doc, _rev: saved.rev };
  }

  async getOwnOrganisation(tenantId) {
    try {
      const doc = await this.identityDb.get(ownOrganisationId(tenantId));
      return { identifiers: doc.identifiers || [], names: doc.names || [] };
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  async getTenantMapping(input, { optional = false } = {}) {
    const _id = tenantMappingId(input.client, input.externalOrgId);
    try {
      const doc = await this.identityDb.get(_id);
      if (doc.enabled === false) disabled('Tenant mapping disabled');
      return doc;
    } catch (e) {
      if (e.status === 404 && optional) return null;
      if (e.status === 404) notFound('Tenant mapping not found');
      throw e;
    }
  }

  async saveUserMapping(input) {
    const email = normalizeMappingEmail(input.externalUserEmail);
    const _id = input.externalUserId
      ? identityId(input.client, input.externalOrgId, input.externalUserId)
      : key('identity-email', input.client, input.externalOrgId, email);
    let existing = null;
    try {
      existing = await this.identityDb.get(_id);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    const timestamp = now();
    const doc = Object.assign(existing ? { ...existing } : {}, {
      _id,
      type: 'workbench_user_mapping',
      client: input.client,
      externalOrgId: input.externalOrgId,
      externalUserId: input.externalUserId || null,
      ...(email ? { externalUserEmail: email } : {}),
      cetTenantId: input.cetTenantId,
      cetActorId: input.cetActorId,
      displayName: input.displayName ?? existing?.displayName ?? null,
      roles: [...new Set(input.roles || [])],
      sensitivityClearance: [...new Set(input.sensitivityClearance || [])],
      defaultClientId: input.defaultClientId || existing?.defaultClientId || null,
      enabled: input.enabled !== false,
      createdAt: existing?.createdAt || timestamp,
      updatedAt: timestamp,
    });
    const saved = await this.identityDb.put(doc);
    return { ...doc, _rev: saved.rev };
  }

  async getUserMappingByEmail(input) {
    const email = normalizeMappingEmail(input.externalUserEmail);
    if (!email) return null;
    try {
      const doc = await this.identityDb.get(
        key('identity-email', input.client, input.externalOrgId, email)
      );
      if (doc.enabled === false) disabled('User mapping disabled');
      return doc;
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }

  async getUserMapping(input, { optional = false } = {}) {
    const _id = identityId(input.client, input.externalOrgId, input.externalUserId);
    try {
      const doc = await this.identityDb.get(_id);
      if (doc.enabled === false) disabled('User mapping disabled');
      return doc;
    } catch (e) {
      if (e.status === 404 && optional) return null;
      if (e.status === 404) notFound('User mapping not found');
      throw e;
    }
  }

  async saveWilliRoleAlignment(input) {
    const _id = williRoleAlignmentId(input.cetTenantId, input.williRoleProfile);
    let existing = null;
    try {
      existing = await this.identityDb.get(_id);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    const timestamp = now();
    const doc = Object.assign(existing ? { ...existing } : {}, {
      _id,
      type: 'workbench_willi_role_alignment',
      provider: input.provider || 'willi-mako',
      cetTenantId: input.cetTenantId,
      williRoleProfile: input.williRoleProfile,
      roles: input.roles || [],
      sensitivityClearance: input.sensitivityClearance || [],
      description: input.description || existing?.description || null,
      enabled: input.enabled !== false,
      createdAt: existing?.createdAt || timestamp,
      updatedAt: timestamp,
      updatedBy: input.updatedBy || existing?.updatedBy || null,
    });
    const saved = await this.identityDb.put(doc);
    return { ...doc, _rev: saved.rev };
  }

  async getWilliRoleAlignment(input, { optional = true } = {}) {
    try {
      const doc = await this.identityDb.get(
        williRoleAlignmentId(input.cetTenantId, input.williRoleProfile)
      );
      if (doc.enabled === false) disabled('Willi-MaKo role alignment disabled');
      return doc;
    } catch (e) {
      if (e.status === 404 && optional) return null;
      if (e.status === 404) notFound('Willi-MaKo role alignment not found');
      throw e;
    }
  }

  async listWilliRoleAlignments(input) {
    const rows = await this.identityDb.allDocs({ include_docs: true });
    return rows.rows
      .map((row) => row.doc)
      .filter(
        (doc) =>
          doc.type === 'workbench_willi_role_alignment' && doc.cetTenantId === input.cetTenantId
      )
      .sort((a, b) => String(a.williRoleProfile).localeCompare(String(b.williRoleProfile)));
  }

  async saveWilliMapping(input) {
    const userKey = input.williUserId || `email:${input.externalEmailNorm}`;
    const _id = williMappingId(input.cetTenantId, input.williMandantId, userKey);
    let existing = null;
    try {
      existing = await this.identityDb.get(_id);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    const timestamp = now();
    const doc = Object.assign(existing ? { ...existing } : {}, {
      _id,
      type: 'workbench_willi_mapping',
      provider: input.provider || 'willi-mako',
      williMandantId: input.williMandantId,
      externalOrgId: input.externalOrgId || input.williMandantId,
      williUserId: input.williUserId || null,
      externalUserId: input.externalUserId || input.williUserId || null,
      externalEmailNorm: input.externalEmailNorm || null,
      cetTenantId: input.cetTenantId,
      cetActorId: input.cetActorId,
      roles: input.roles || [],
      sensitivityClearance: input.sensitivityClearance || [],
      williRoleProfile: input.williRoleProfile || 'normal_user',
      isWilliStaff: !!input.isWilliStaff,
      williSessionId: input.williSessionId || null,
      cetCaseId: input.cetCaseId || null,
      enabled: input.enabled !== false,
      createdAt: existing?.createdAt || timestamp,
      updatedAt: timestamp,
      createdBy: existing?.createdBy || input.createdBy || null,
      updatedBy: input.updatedBy || null,
    });
    const saved = await this.identityDb.put(doc);
    const withRev = { ...doc, _rev: saved.rev };
    if (doc.externalEmailNorm) {
      await this.saveWilliEmailIndex(withRev);
    }
    return withRev;
  }

  async saveWilliEmailIndex(mapping) {
    const _id = williEmailIndexId(
      mapping.cetTenantId,
      mapping.williMandantId,
      mapping.externalEmailNorm
    );
    let existing = null;
    try {
      existing = await this.identityDb.get(_id);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    const doc = Object.assign(existing ? { ...existing } : {}, {
      _id,
      type: 'workbench_willi_email_index',
      cetTenantId: mapping.cetTenantId,
      williMandantId: mapping.williMandantId,
      externalEmailNorm: mapping.externalEmailNorm,
      mappingId: mapping._id,
      enabled: mapping.enabled !== false,
      updatedAt: now(),
      createdAt: existing?.createdAt || mapping.createdAt || now(),
    });
    await this.identityDb.put(doc);
  }

  async getWilliMapping(input, { optional = false } = {}) {
    let mappingId = null;
    if (input.williUserId) {
      mappingId = williMappingId(input.cetTenantId, input.williMandantId, input.williUserId);
    } else if (input.externalEmailNorm) {
      try {
        const index = await this.identityDb.get(
          williEmailIndexId(input.cetTenantId, input.williMandantId, input.externalEmailNorm)
        );
        if (index.enabled === false) disabled('Willi-MaKo mapping disabled');
        mappingId = index.mappingId;
      } catch (e) {
        if (e.status === 404 && optional) return null;
        if (e.status === 404) notFound('Willi-MaKo mapping not found');
        throw e;
      }
    }
    if (!mappingId) notFound('Willi-MaKo mapping not found');
    try {
      const doc = await this.identityDb.get(mappingId);
      if (doc.enabled === false) disabled('Willi-MaKo mapping disabled');
      return doc;
    } catch (e) {
      if (e.status === 404 && optional) return null;
      if (e.status === 404) notFound('Willi-MaKo mapping not found');
      throw e;
    }
  }

  async registerDeliveryClient(input) {
    const _id = deliveryId(input.tenantId, input.clientId);
    let existing = null;
    try {
      existing = await this.deliveryDb.get(_id);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    const timestamp = now();
    const doc = Object.assign(existing ? { ...existing } : {}, {
      _id,
      type: 'workbench_delivery_client',
      tenantId: input.tenantId,
      clientId: input.clientId,
      clientType: input.clientType || 'open-webui',
      deliveryMode: input.deliveryMode || 'poll',
      ackMode: input.ackMode || 'explicit',
      eventTypes: input.eventTypes || [],
      enabled: input.enabled !== false,
      createdAt: existing?.createdAt || timestamp,
      updatedAt: timestamp,
    });
    const saved = await this.deliveryDb.put(doc);
    return { ...doc, _rev: saved.rev };
  }

  async getDeliveryClient(input, { optional = true } = {}) {
    try {
      const doc = await this.deliveryDb.get(deliveryId(input.tenantId, input.clientId));
      if (doc.enabled === false) disabled('Delivery client disabled');
      return doc;
    } catch (e) {
      if (e.status === 404 && optional) return null;
      if (e.status === 404) notFound('Delivery client not found');
      throw e;
    }
  }

  // Evidence ids start with evidence:<tenant>:<case>: (see evidenceId); a case's evidence is one
  // key range, not a scan of every tenant's evidence (the documents source of the knowledge search
  // scanned the whole store once per visible case and ran out of its budget).
  async caseEvidenceDocs(tenantId, caseId) {
    const prefix = `${key('evidence', tenantId, caseId)}:`;
    const rows = await this.evidenceDb.allDocs({
      include_docs: true,
      startkey: prefix,
      endkey: `${prefix}\ufff0`,
    });
    return rows.rows.map((r) => r.doc).filter(Boolean);
  }

  async findEvidenceByFingerprint(input) {
    return (await this.caseEvidenceDocs(input.tenantId, input.caseId)).find(
      (doc) =>
        doc.tenantId === input.tenantId &&
        doc.caseId === input.caseId &&
        doc.sourceFingerprint &&
        doc.sourceFingerprint === input.sourceFingerprint
    );
  }

  async saveEvidence(input) {
    const existing = input.sourceFingerprint ? await this.findEvidenceByFingerprint(input) : null;
    if (existing && !input.forceNewVersion) {
      return { ...existing, duplicate: true, duplicateOf: existing.evidenceId };
    }
    const _id = evidenceId(input.tenantId, input.caseId, input.evidenceId);
    const timestamp = now();
    const doc = {
      _id,
      type: 'workbench_evidence_ref',
      tenantId: input.tenantId,
      actorId: input.actorId,
      caseId: input.caseId,
      evidenceId: input.evidenceId,
      evidenceType: input.evidenceType,
      label: input.label,
      description: input.description || null,
      safeSummary: input.safeSummary || null,
      sourceType: input.sourceType,
      sourceRef: input.sourceRef || {},
      extracts: input.extracts || {},
      sensitivityLevel: input.sensitivityLevel || 'tenant_internal',
      status: input.status || 'attached',
      hash: input.hash || null,
      fileHash: input.fileHash || null,
      hashStatus: input.hashStatus || (input.fileHash ? 'provided' : 'unavailable'),
      sourceFingerprint: input.sourceFingerprint || null,
      provenance: input.provenance || null,
      evidenceRole: input.evidenceRole || 'supporting_evidence',
      claimStrength: input.claimStrength || 'reference',
      readinessReviewRequired: !!input.readinessReviewRequired,
      routingSignals: input.routingSignals || [],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const saved = await this.evidenceDb.put(doc);
    return { ...doc, _rev: saved.rev, duplicate: false };
  }

  async listEvidence(input) {
    return (await this.caseEvidenceDocs(input.tenantId, input.caseId))
      .filter((doc) => doc.tenantId === input.tenantId && doc.caseId === input.caseId)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  // A create-only actor marker also makes concurrent first turns show guidance once.
  async claimAutoCaseHint(input) {
    try {
      await this.contextDb.put({
        _id: key('auto-case-hint', input.tenantId, input.actorId),
        type: 'workbench_auto_case_hint',
        tenantId: input.tenantId,
        actorId: input.actorId,
        createdAt: now(),
      });
      return true;
    } catch (error) {
      if (error.status === 409) return false;
      throw error;
    }
  }

  async saveUserContext(input) {
    const _id = userContextId(input.tenantId, input.actorId);
    let existing = null;
    try {
      existing = await this.contextDb.get(_id);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    const timestamp = now();
    const doc = Object.assign(existing ? { ...existing } : {}, {
      _id,
      type: 'workbench_user_context',
      tenantId: input.tenantId,
      actorId: input.actorId,
      externalClientRefs: input.externalClientRefs || existing?.externalClientRefs || [],
      roleFamilies: input.roleFamilies || existing?.roleFamilies || [],
      domainsAllowed: input.domainsAllowed || existing?.domainsAllowed || [],
      sensitivityClearance: input.sensitivityClearance || existing?.sensitivityClearance || [],
      // Role and preferences belong to the person; a work goal belongs to its conversation
      // (TWL CTX-01: a goal from one chat framed the answers of the next).
      conversationContext: personContext(
        input.conversationContext || existing?.conversationContext || null
      ),
      language: input.language || existing?.language || null,
      tone: input.tone || existing?.tone || null,
      defaultNoCallGuards: input.defaultNoCallGuards || existing?.defaultNoCallGuards || [],
      defaultEscalationRules:
        input.defaultEscalationRules || existing?.defaultEscalationRules || [],
      preferredEvidenceHandling:
        input.preferredEvidenceHandling || existing?.preferredEvidenceHandling || [],
      enabled: input.enabled !== false,
      createdAt: existing?.createdAt || timestamp,
      updatedAt: timestamp,
    });
    const saved = await this.contextDb.put(doc);
    return { ...doc, _rev: saved.rev };
  }

  async getUserContext(input, { optional = true } = {}) {
    try {
      const doc = await this.contextDb.get(userContextId(input.tenantId, input.actorId));
      if (doc.enabled === false) disabled('User context disabled');
      // Profiles stored before the cleanup still hold earlier excerpts; never hand them on.
      return doc.conversationContext
        ? { ...doc, conversationContext: personContext(doc.conversationContext) }
        : doc;
    } catch (e) {
      if (e.status === 404 && optional) return null;
      if (e.status === 404) notFound('Workbench user context not found');
      throw e;
    }
  }

  async saveWorkspaceContext(input) {
    const _id = workspaceContextId(input.tenantId, input.client, input.workspaceId);
    let existing = null;
    try {
      existing = await this.contextDb.get(_id);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    const timestamp = now();
    const doc = Object.assign(existing ? { ...existing } : {}, {
      _id,
      type: 'workbench_workspace_context',
      tenantId: input.tenantId,
      client: input.client,
      workspaceId: input.workspaceId,
      externalWorkspaceRef: input.externalWorkspaceRef || existing?.externalWorkspaceRef || null,
      allowedDomains: input.allowedDomains || existing?.allowedDomains || [],
      defaultDeliveryClientId:
        input.defaultDeliveryClientId || existing?.defaultDeliveryClientId || null,
      defaultPlaybooks: input.defaultPlaybooks || existing?.defaultPlaybooks || [],
      workspaceNoCallGuards: input.workspaceNoCallGuards || existing?.workspaceNoCallGuards || [],
      sensitivityBoundary:
        input.sensitivityBoundary || existing?.sensitivityBoundary || 'tenant_internal',
      caseVisibilityPolicy:
        input.caseVisibilityPolicy || existing?.caseVisibilityPolicy || 'tenant',
      enabled: input.enabled !== false,
      createdAt: existing?.createdAt || timestamp,
      updatedAt: timestamp,
    });
    const saved = await this.contextDb.put(doc);
    return { ...doc, _rev: saved.rev };
  }

  async getWorkspaceContext(input, { optional = true } = {}) {
    try {
      const doc = await this.contextDb.get(
        workspaceContextId(input.tenantId, input.client, input.workspaceId)
      );
      if (doc.enabled === false) disabled('Workspace context disabled');
      return doc;
    } catch (e) {
      if (e.status === 404 && optional) return null;
      if (e.status === 404) notFound('Workbench workspace context not found');
      throw e;
    }
  }

  async saveContextRef(input) {
    const id = input.contextRefId || `ctx_${Date.now()}_${randomSuffix()}`;
    const _id = contextRefId(input.tenantId, id);
    const timestamp = now();
    const doc = {
      _id,
      type: 'workbench_context_ref',
      tenantId: input.tenantId,
      actorId: input.actorId,
      contextRefId: id,
      contextType: input.contextType,
      purpose: input.purpose || 'routing_context',
      label: input.label,
      sourceRef: input.sourceRef || {},
      sensitivityLevel: input.sensitivityLevel || 'tenant_internal',
      safeSummary: input.safeSummary || null,
      provenance: input.provenance || null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const saved = await this.contextDb.put(doc);
    return { ...doc, _rev: saved.rev };
  }

  async listProjectSkillRecords(tenantId) {
    const { rows } = await this.playbookDb.allDocs({ include_docs: true });
    return rows
      .map(({ doc }) => doc)
      .filter(
        (doc) => doc.tenantId === tenantId && doc.type === 'workbench_playbook' && doc.projectId
      );
  }

  async saveProjectSkill(input) {
    const _id = playbookId(input.tenantId, input.skillId);
    const previous = await this.getSkill(input);
    if (previous && previous.projectId !== input.projectId) conflict('Skill project mismatch');
    if (previous && previous.version !== input.version) conflict('Skill changed concurrently');
    const doc = {
      ...input,
      _id,
      _rev: previous?._rev,
      type: 'workbench_playbook',
      playbookId: input.skillId,
      status: input.lifecycle,
      scope: 'project',
      version: (previous?.version || 0) + 1,
      createdAt: previous?.createdAt || now(),
    };
    const saved = await this.playbookDb.put(doc);
    return { ...doc, _rev: saved.rev };
  }

  async savePlaybook(input) {
    const _id = playbookId(input.tenantId, input.playbookId);
    let existing = null;
    try {
      existing = await this.playbookDb.get(_id);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    if (existing?.projectId) conflict('Use project skill lifecycle');
    const timestamp = now();
    const doc = Object.assign(existing ? { ...existing } : {}, {
      _id,
      type: 'workbench_playbook',
      tenantId: input.tenantId,
      playbookId: input.playbookId,
      title: input.title,
      scope: input.scope || 'tenant',
      domain: input.domain || 'governance',
      workspaceId: input.workspaceId || null,
      roleFamilies: input.roleFamilies || [],
      version: input.version || (existing?.version || 0) + 1,
      status: input.status || existing?.status || 'draft',
      routingSignals: input.routingSignals || [],
      requiredEvidence: input.requiredEvidence || [],
      allowedActions: input.allowedActions || [],
      blockedActions: input.blockedActions || [],
      noCallGuards: input.noCallGuards || [],
      handoffRules: input.handoffRules || [],
      eventRules: input.eventRules || [],
      createdAt: existing?.createdAt || timestamp,
      updatedAt: timestamp,
    });
    const saved = await this.playbookDb.put(doc);
    return { ...doc, _rev: saved.rev };
  }

  async listPlaybooks(input) {
    const rows = await this.playbookDb.allDocs({ include_docs: true });
    return rows.rows
      .map((r) => r.doc)
      .filter((doc) => doc.tenantId === input.tenantId && doc.type === 'workbench_playbook')
      .filter(
        (doc) =>
          !input.domain ||
          doc.domain === input.domain ||
          doc.domain === 'governance' ||
          (doc.domains || []).includes(input.domain)
      )
      .filter((doc) => (input.projectId ? doc.projectId === input.projectId : !doc.projectId))
      .filter((doc) => !input.status || doc.status === input.status)
      .sort((a, b) => String(a.playbookId).localeCompare(String(b.playbookId)));
  }

  // Rules learned from corrections (src/correction-learning.js), kept beside the skills.
  async listCaseRules({ tenantId }) {
    if (!tenantId) return [];
    const prefix = caseRuleId(tenantId, '');
    const { rows } = await this.playbookDb.allDocs({
      startkey: prefix,
      endkey: `${prefix}\uffff`,
      include_docs: true,
    });
    return rows
      .map((row) => row.doc)
      .filter((doc) => doc?.type === 'workbench_case_rule' && doc.tenantId === tenantId);
  }

  async createCaseRule(rule) {
    const doc = {
      ...rule,
      _id: caseRuleId(rule.tenantId, rule.ruleId),
      type: 'workbench_case_rule',
      updatedAt: now(),
    };
    const saved = await this.playbookDb.put(doc);
    return { ...doc, _rev: saved.rev };
  }

  // Applies update to the stored rule and repeats it on a concurrent change; null when the rule is
  // unknown in the tenant or update declines.
  async updateCaseRule({ tenantId, ruleId }, update) {
    if (!tenantId || !ruleId) return null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const current = await this.playbookDb.get(caseRuleId(tenantId, ruleId)).catch((e) => {
        if (e.status !== 404) throw e;
        return null;
      });
      if (current?.type !== 'workbench_case_rule' || current.tenantId !== tenantId) return null;
      const next = update(current);
      if (!next) return null;
      const doc = { ...next, _id: current._id, _rev: current._rev, tenantId, updatedAt: now() };
      try {
        const saved = await this.playbookDb.put(doc);
        return { ...doc, _rev: saved.rev };
      } catch (e) {
        if (e.status !== 409) throw e;
      }
    }
    return conflict('Case rule changed concurrently');
  }

  async getSkill({ tenantId, skillId }, { optional = true } = {}) {
    try {
      const doc = await this.playbookDb.get(playbookId(tenantId, skillId));
      if (doc.tenantId !== tenantId || doc.type !== 'workbench_playbook') {
        if (optional) return null;
        notFound('Workbench skill not found');
      }
      return doc;
    } catch (e) {
      if (e.status === 404 && optional) return null;
      if (e.status === 404) notFound('Workbench skill not found');
      throw e;
    }
  }

  async saveSkillVersionSnapshot({ tenantId, skillId, version, snapshot }) {
    const _id = skillVersionId(tenantId, skillId, version);
    try {
      return await this.playbookDb.get(_id);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    const doc = {
      _id,
      type: 'workbench_skill_version',
      tenantId,
      skillId,
      version,
      snapshot,
      createdAt: now(),
    };
    await this.playbookDb.put(doc);
    return doc;
  }

  async appendSkillAudit({
    tenantId,
    skillId,
    transition,
    version,
    fromStatus,
    toStatus,
    actorId,
    actorRoles,
    reason,
    sourceCaseId,
  }) {
    const _id = skillAuditId(tenantId, skillId, transition, version);
    try {
      const existing = await this.playbookDb.get(_id);
      return { entry: existing, created: false };
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    const doc = {
      _id,
      type: 'workbench_skill_audit',
      tenantId,
      skillId,
      transition,
      version,
      fromStatus: fromStatus || null,
      toStatus,
      actorId,
      actorRoles: actorRoles || [],
      reason: reason || null,
      sourceCaseId: sourceCaseId || null,
      createdAt: now(),
    };
    await this.playbookDb.put(doc);
    return { entry: doc, created: true };
  }

  async listSkillAudit({ tenantId, skillId }) {
    const rows = await this.playbookDb.allDocs({ include_docs: true });
    return rows.rows
      .map((r) => r.doc)
      .filter(
        (doc) =>
          doc.type === 'workbench_skill_audit' &&
          doc.tenantId === tenantId &&
          doc.skillId === skillId
      )
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  }

  async createOrUpdateSkillDraft(input) {
    const _id = playbookId(input.tenantId, input.skillId);
    let existing = null;
    try {
      existing = await this.playbookDb.get(_id);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    if (existing?.projectId) conflict('Use project skill lifecycle');
    if (existing && existing.status !== 'draft') {
      conflict('Skill can only be created/edited through this action while status is draft');
    }
    const timestamp = now();
    const version = existing ? existing.version + 1 : 1;
    const transition = existing ? 'updated' : 'created';
    const auditId = skillAuditId(input.tenantId, input.skillId, transition, version);
    const doc = {
      _id,
      type: 'workbench_playbook',
      tenantId: input.tenantId,
      playbookId: input.skillId,
      skillId: input.skillId,
      title: input.title,
      description: input.description || '',
      scope: input.scope || 'tenant',
      domain: input.domain || 'governance',
      domains: input.domains || [],
      workspaceId: input.workspaceId || existing?.workspaceId || null,
      roleFamilies: input.roleFamilies || [],
      applicableRoles: input.applicableRoles || [],
      version,
      status: 'draft',
      routingSignals: input.routingSignals || [],
      triggerPatterns: input.triggerPatterns || [],
      examplePrompts: input.examplePrompts || [],
      requiredEvidence: input.requiredEvidence || [],
      steps: input.steps || [],
      allowedActions: input.allowedActions || [],
      blockedActions: input.blockedActions || [],
      noCallGuards: input.noCallGuards || [],
      handoffRules: existing?.handoffRules || [],
      handoffDomains: input.handoffDomains || [],
      capabilityHints: input.capabilityHints || [],
      receiptHints: input.receiptHints || [],
      eventRules: existing?.eventRules || [],
      createdBy: existing?.createdBy || input.actorId,
      approvedBy: existing?.approvedBy || null,
      auditRefs: [...new Set([...(existing?.auditRefs || []), auditId])].slice(-20),
      sourceCaseId: input.sourceCaseId || existing?.sourceCaseId || null,
      createdAt: existing?.createdAt || timestamp,
      updatedAt: timestamp,
    };
    const saved = await this.playbookDb.put(doc);
    const savedDoc = { ...doc, _rev: saved.rev };
    await this.saveSkillVersionSnapshot({
      tenantId: input.tenantId,
      skillId: input.skillId,
      version,
      snapshot: savedDoc,
    });
    await this.appendSkillAudit({
      tenantId: input.tenantId,
      skillId: input.skillId,
      transition,
      version,
      fromStatus: existing?.status || null,
      toStatus: 'draft',
      actorId: input.actorId,
      actorRoles: input.actorRoles,
      sourceCaseId: input.sourceCaseId,
    });
    return savedDoc;
  }

  async transitionSkillStatus({
    tenantId,
    skillId,
    actorId,
    actorRoles,
    transition,
    fromStatuses,
    toStatus,
  }) {
    const _id = playbookId(tenantId, skillId);
    let doc;
    try {
      doc = await this.playbookDb.get(_id);
    } catch (e) {
      if (e.status === 404) notFound('Workbench skill not found');
      throw e;
    }
    if (doc.tenantId !== tenantId) notFound('Workbench skill not found');
    if (doc.projectId) conflict('Use project skill lifecycle');
    if (doc.status === toStatus) {
      await this.appendSkillAudit({
        tenantId,
        skillId,
        transition,
        version: doc.version,
        fromStatus: doc.status,
        toStatus,
        actorId,
        actorRoles,
      });
      return { skill: doc, transitioned: false };
    }
    if (!fromStatuses.includes(doc.status)) {
      conflict(`Skill cannot transition to ${toStatus} from ${doc.status}`);
    }
    const timestamp = now();
    const auditId = skillAuditId(tenantId, skillId, transition, doc.version);
    const updated = {
      ...doc,
      status: toStatus,
      updatedAt: timestamp,
      approvedBy: toStatus === 'active' ? actorId : doc.approvedBy,
      auditRefs: [...new Set([...(doc.auditRefs || []), auditId])].slice(-20),
    };
    const saved = await this.playbookDb.put(updated);
    const savedDoc = { ...updated, _rev: saved.rev };
    await this.appendSkillAudit({
      tenantId,
      skillId,
      transition,
      version: doc.version,
      fromStatus: doc.status,
      toStatus,
      actorId,
      actorRoles,
    });
    return { skill: savedDoc, transitioned: true };
  }

  async saveInboxTask(input) {
    const _id = inboxTaskId(input.tenantId, input.taskId);
    let existing = null;
    try {
      existing = await this.inboxDb.get(_id);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    const timestamp = now();
    const doc = Object.assign(existing ? { ...existing } : {}, input, {
      _id,
      type: 'workbench_inbox_task',
      createdAt: existing?.createdAt || input.createdAt || timestamp,
      updatedAt: timestamp,
    });
    const saved = await this.inboxDb.put(doc);
    return { ...doc, _rev: saved.rev };
  }

  async getInboxTask(input, { optional = false } = {}) {
    try {
      return await this.inboxDb.get(inboxTaskId(input.tenantId, input.taskId));
    } catch (e) {
      if (e.status === 404 && optional) return null;
      if (e.status === 404) notFound('Workbench inbox task not found');
      throw e;
    }
  }

  async listInboxTasks(input) {
    const rows = await this.inboxDb.allDocs({ include_docs: true });
    return rows.rows
      .map((r) => r.doc)
      .filter((doc) => doc.tenantId === input.tenantId && doc.type === 'workbench_inbox_task')
      .filter(
        (doc) => !input.caseId || doc.caseId === input.caseId || doc.cetCaseId === input.caseId
      )
      .filter((doc) => !input.status || doc.status === input.status)
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  async saveTurnMemory(input) {
    const _id = turnMemoryId(input.tenantId, input.caseId);
    let existing = null;
    try {
      existing = await this.turnMemoryDb.get(_id);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    const timestamp = now();
    const doc = Object.assign(existing ? { ...existing } : {}, {
      _id,
      type: 'workbench_turn_memory',
      tenantId: input.tenantId,
      caseId: input.caseId,
      actorId: input.actorId,
      caseStateVersion: input.caseStateVersion,
      memory: input.memory || {},
      evidenceOrigin: input.evidenceOrigin || existing?.evidenceOrigin,
      createdAt: existing?.createdAt || timestamp,
      updatedAt: timestamp,
    });
    const saved = await this.turnMemoryDb.put(doc);
    return { ...doc, _rev: saved.rev };
  }

  // The case state per case, without expiry (RFP FR-AUD-001, FR-INT-003): the pending turn of a
  // conversation lapses after 30 minutes, the case's envelope, route, corrections and versions
  // must not lapse with it.
  async saveCaseState({ tenantId, caseId, caseState }) {
    if (!tenantId || !caseId || !caseState) return null;
    const _id = caseStateId(tenantId, caseId);
    // The first time the case has a route marks its hand-over (pilot metric).
    const routed = Boolean(require('./case-state').envelopeOf(caseState).route?.primary);
    for (let attempt = 0; attempt < 3; attempt++) {
      const existing = await this.turnMemoryDb.get(_id).catch((e) => {
        if (e.status !== 404) throw e;
        return null;
      });
      const doc = {
        ...(existing ? { _rev: existing._rev } : {}),
        _id,
        type: 'workbench_case_state',
        tenantId,
        caseId,
        caseState,
        createdAt: existing?.createdAt || now(),
        updatedAt: now(),
        firstRoutedAt: existing?.firstRoutedAt || (routed ? now() : null),
      };
      if (await this.putUnlessConflict(doc)) return true;
    }
    return false;
  }

  // A put that reports a concurrent change (409) as false instead of throwing.
  async putUnlessConflict(doc) {
    try {
      await this.turnMemoryDb.put(doc);
      return true;
    } catch (e) {
      if (e.status !== 409) throw e;
      return false;
    }
  }

  async getCaseState({ tenantId, caseId }) {
    if (!tenantId || !caseId) return null;
    try {
      return (await this.turnMemoryDb.get(caseStateId(tenantId, caseId))).caseState || null;
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  // The stored case states of several cases in one read (the case list page, RFP FR-UI-002):
  // a Map from case id to case state; a case without one is absent from the Map.
  async getCaseStates({ tenantId, caseIds = [] }) {
    const ids = [...new Set(caseIds.filter(Boolean))];
    if (!tenantId || !ids.length) return new Map();
    const { rows } = await this.turnMemoryDb.allDocs({
      keys: ids.map((caseId) => caseStateId(tenantId, caseId)),
      include_docs: true,
    });
    return new Map(
      rows
        .map((row) => row.doc)
        .filter((doc) => doc?.type === 'workbench_case_state' && doc.caseState)
        .map((doc) => [doc.caseId, doc.caseState])
    );
  }

  /** The stored case-state document with its created and updated time, or null. */
  async getCaseStateDoc({ tenantId, caseId }) {
    if (!tenantId || !caseId) return null;
    try {
      const doc = await this.turnMemoryDb.get(caseStateId(tenantId, caseId));
      return doc?.caseState ? doc : null;
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  async listCaseStates({ tenantId, limit = 5000 }) {
    const prefix = `${caseStateId(tenantId, '')}`;
    const { rows } = await this.turnMemoryDb.allDocs({
      startkey: prefix,
      endkey: `${prefix}\uffff`,
      include_docs: true,
      limit,
    });
    return rows.map((row) => row.doc).filter((doc) => doc?.type === 'workbench_case_state');
  }

  async getTurnMemory(input, { optional = true } = {}) {
    try {
      const doc = await this.turnMemoryDb.get(turnMemoryId(input.tenantId, input.caseId));
      return doc;
    } catch (e) {
      if (e.status === 404 && optional) return null;
      if (e.status === 404) notFound('Workbench turn memory not found');
      throw e;
    }
  }

  async saveToolRun(input) {
    const id = input.toolRunId || `toolrun_${Date.now()}_${randomSuffix()}`;
    const _id = toolRunId(input.tenantId, id);
    const timestamp = now();
    const doc = Object.assign(input.existing ? { ...input.existing } : {}, {
      _id,
      type: 'workbench_tool_run',
      toolRunId: id,
      tenantId: input.tenantId,
      actorId: input.actorId,
      caseId: input.caseId,
      toolId: input.toolId,
      toolClass: input.toolClass,
      sideEffectClass: input.sideEffectClass,
      status: input.status || 'completed',
      inputSummary: input.inputSummary || null,
      outputSummary: input.outputSummary || null,
      evidenceRefs: input.evidenceRefs || [],
      receiptRefs: input.receiptRefs || [],
      blockedReason: input.blockedReason || null,
      auditRef: input.auditRef || null,
      startedAt: input.startedAt || timestamp,
      finishedAt: input.finishedAt || timestamp,
      createdAt: input.createdAt || timestamp,
      updatedAt: timestamp,
    });
    const saved = await this.toolRunDb.put(doc);
    return { ...doc, _rev: saved.rev };
  }

  async getToolRun(input, { optional = false } = {}) {
    try {
      return await this.toolRunDb.get(toolRunId(input.tenantId, input.toolRunId));
    } catch (e) {
      if (e.status === 404 && optional) return null;
      if (e.status === 404) notFound('Workbench tool run not found');
      throw e;
    }
  }

  async listToolRuns(input) {
    const rows = await this.toolRunDb.allDocs({ include_docs: true });
    return rows.rows
      .map((row) => row.doc)
      .filter((doc) => doc.tenantId === input.tenantId && doc.type === 'workbench_tool_run')
      .filter((doc) => !input.caseId || doc.caseId === input.caseId)
      .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  }

  async saveMailAccount(input) {
    const _id = mailAccountId(input.tenantId, input.mailAccountRef);
    let existing = null;
    try {
      existing = await this.mailAccountDb.get(_id);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    const timestamp = now();
    const doc = Object.assign(existing ? { ...existing } : {}, {
      _id,
      type: 'workbench_mail_account',
      tenantId: input.tenantId,
      actorId: input.actorId,
      mailAccountRef: input.mailAccountRef,
      label: input.label,
      provider: input.provider || 'imap',
      driver: input.driver || 'himalaya',
      mode: input.mode || 'reference',
      folders: input.folders || ['INBOX'],
      allowedQueryPrefixes: input.allowedQueryPrefixes || [],
      encryptedSecret: input.encryptedSecret,
      secretFingerprint: input.secretFingerprint || null,
      enabled: input.enabled !== false,
      createdAt: existing?.createdAt || timestamp,
      updatedAt: timestamp,
    });
    const saved = await this.mailAccountDb.put(doc);
    return { ...doc, _rev: saved.rev };
  }

  async getMailAccount(input, { optional = false } = {}) {
    try {
      const doc = await this.mailAccountDb.get(mailAccountId(input.tenantId, input.mailAccountRef));
      if (doc.enabled === false) disabled('Mail account disabled');
      return doc;
    } catch (e) {
      if (e.status === 404 && optional) return null;
      if (e.status === 404) notFound('Workbench mail account not found');
      throw e;
    }
  }

  async listMailAccounts(input) {
    const rows = await this.mailAccountDb.allDocs({ include_docs: true });
    return rows.rows
      .map((row) => row.doc)
      .filter((doc) => doc.tenantId === input.tenantId && doc.type === 'workbench_mail_account')
      .filter((doc) => !input.enabledOnly || doc.enabled !== false)
      .sort((a, b) => String(a.mailAccountRef).localeCompare(String(b.mailAccountRef)));
  }

  async deleteMailAccount(input) {
    const existing = await this.getMailAccount(input);
    const timestamp = now();
    const doc = { ...existing, enabled: false, deletedAt: timestamp, updatedAt: timestamp };
    const saved = await this.mailAccountDb.put(doc);
    return { ...doc, _rev: saved.rev };
  }
}

module.exports = { WorkbenchStore };
