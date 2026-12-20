'use strict';

const { randomUUID } = require('node:crypto');
const { principal } = require('../src/domain-router-policy');
const { normalizeEvidenceInput } = require('../src/workbench-evidence');
const policy = require('../src/file-channel-policy');
const { extractOriginal } = require('../src/file-channel-extract');
const projectPolicy = require('../src/project-file-policy');

function fileAction(summary, handler) {
  return {
    visibility: 'protected',
    openapi: require('../src/file-channel-openapi').fileOpenApi(null, summary),
    handler,
  };
}
module.exports = {
  name: 'files',
  actions: {
    // The originals of the tenant as references (hash, name, type, size, links), without content:
    // the original reference list of an exit package (RFP NFR-005). Internal and admin only.
    exitList: {
      visibility: 'protected',
      async handler(ctx) {
        const p = principal(ctx, ctx.params);
        if (
          !p.roles.some((r) => ['ROLE_TENANT_ADMIN', 'ROLE_ADMIN', 'ROLE_UTILITY_HQ'].includes(r))
        )
          require('../src/domain-router-policy').deny('Exit package requires a tenant admin');
        const items = [];
        for (let skip = 0; ; skip += 100) {
          const { docs } = await this.object(ctx, 'query', p.tenantId, null, { limit: 100, skip });
          for (const { payload: file } of docs)
            if (file?.fileId)
              items.push({
                fileId: file.fileId,
                fileHash: `sha256:${file.hash || file.fileId}`,
                name: file.name || null,
                mimeType: file.mimeType || null,
                size: file.size ?? null,
                createdAt: file.createdAt || null,
                caseId: file.caseId || null,
                projectIds: file.projectIds || (file.projectId ? [file.projectId] : []),
                sensitivityLevel: file.sensitivityLevel || null,
              });
          if (docs.length < 100) break;
        }
        return { items };
      },
    },
    projectDescribe: {
      visibility: 'protected',
      params: { fileId: { type: 'string', pattern: /^[a-f0-9]{64}$/ } },
      async handler(ctx) {
        if (ctx.meta.projectFileOriginals !== projectPolicy.fileCapability)
          require('../src/domain-router-policy').deny('Use the project workflow');
        const file = await this.readFile(ctx, principal(ctx), ctx.params.fileId);
        return {
          fileId: file.fileId,
          size: file.size,
          sensitivityLevel: file.sensitivityLevel,
          requiredClearance: file.requiredClearance || [],
        };
      },
    },
    retainForProject: {
      visibility: 'protected',
      params: {
        fileId: { type: 'string', pattern: /^[a-f0-9]{64}$/ },
        projectId: projectPolicy.idParam,
      },
      async handler(ctx) {
        if (ctx.meta.projectFileOriginals !== projectPolicy.fileCapability)
          require('../src/domain-router-policy').deny('Use the project workflow');
        const p = principal(ctx);
        const file = await this.readFile(ctx, p, ctx.params.fileId);
        file.projectIds = [
          ...new Set([
            ...(file.projectIds || []),
            ...(file.projectId ? [file.projectId] : []),
            ctx.params.projectId,
          ]),
        ];
        file.projectId ||= ctx.params.projectId;
        delete file.expiresAt;
        await this.object(ctx, 'put', p.tenantId, file.fileId, { payload: file });
        return { retained: true };
      },
    },
    deleteProject: {
      visibility: 'protected',
      params: {
        tenantId: projectPolicy.idParam,
        projectId: projectPolicy.idParam,
        version: { type: 'number', integer: true, equal: 1 },
      },
      async handler(ctx) {
        if (ctx.meta.projectFileOriginals !== projectPolicy.fileCapability)
          require('../src/domain-router-policy').deny('Use the project workflow');
        const p = principal(ctx, ctx.params);
        let removed = 0;
        for (;;) {
          const { docs } = await this.object(ctx, 'query', p.tenantId, null, {
            limit: 1000,
            selector: {
              $or: [
                { 'payload.projectId': ctx.params.projectId },
                { 'payload.projectIds': { $in: [ctx.params.projectId] } },
              ],
            },
          });
          for (const { payload: file } of docs) {
            const remaining = [
              ...new Set([...(file.projectIds || []), ...(file.projectId ? [file.projectId] : [])]),
            ].filter((id) => id !== ctx.params.projectId);
            if (remaining.length) {
              policy.authorizeFile(p, file);
              await this.object(ctx, 'put', p.tenantId, file.fileId, {
                payload: { ...file, projectIds: remaining, projectId: remaining[0] },
              });
            } else {
              await this.removeFile(ctx, p, file.fileId, 'project.delete');
              removed++;
            }
          }
          if (docs.length < 1000) break;
        }
        return { deleted: true, removed };
      },
    },
    upload: fileAction('Store an original file in the authenticated tenant', async function (ctx) {
      const { p } = await this.identity(ctx);
      return this.storeFile(ctx, p, ctx.params);
    }),
    read: fileAction(
      'Resolve an original file for document and table processing',
      async function (ctx) {
        const p = principal(ctx);
        const file = await this.readFile(ctx, p, ctx.params.fileId);
        // A parser failure is a property of the original (damaged or unsupported content), so it
        // reaches the turn as a content error and takes the clarification path (FR-INT-005).
        const document = await extractOriginal(file).catch((error) => {
          if (error?.type === 'FILE_CHANNEL_INVALID') throw error;
          this.logger.warn('File extraction failed', { fileId: file.fileId, error: error.message });
          return policy.fileError('Die Datei ist beschädigt oder in diesem Format nicht lesbar.');
        });
        return {
          ...document,
          reference: {
            ...policy.reference(file),
            // An intake in clarification stays there until its fields are fixed (FR-INT-002).
            processingStatus:
              file.processingStatus === 'clarification'
                ? 'clarification'
                : policy.processingStatus(document),
          },
        };
      }
    ),
    download: fileAction(
      'Download a signed tenant-bound file; audit each retrieval',
      async function (ctx) {
        const { p } = await this.identity(ctx);
        const id = policy.fileId(ctx.params.fileId);
        try {
          const file = await this.readFile(ctx, p, id);
          policy.verifyDownload(ctx.params.ticket, p, file);
          // Fail closed if the audit cannot be persisted before delivering bytes.
          await this.audit(ctx, p, id, 'download', 'allowed');
          return { name: file.name, mimeType: file.mimeType, contentBase64: file.contentBase64 };
        } catch (error) {
          await this.audit(ctx, p, id, 'download', 'denied');
          throw error;
        }
      }
    ),
    remove: fileAction(
      'Physically remove an authorized file and revoke its links',
      async function (ctx) {
        const { p } = await this.identity(ctx);
        return this.removeFile(ctx, p, ctx.params.fileId, 'delete');
      }
    ),
    link: fileAction('Create a seven-day signed link for an authorized file', async function (ctx) {
      const { p } = await this.identity(ctx);
      return this.downloadLink(await this.readFile(ctx, p, ctx.params.fileId));
    }),
    publish: fileAction(
      'Publish generated bytes as a case document and chat download link',
      async function (ctx) {
        const p = principal(ctx);
        if (!ctx.params.caseId) policy.fileError('Fallbezug für erzeugte Dateien erforderlich.');
        const router = this.broker.getLocalService('domain-router');
        await router.loadCase(p, ctx.params.caseId);
        const ref = await this.storeFile(ctx, p, ctx.params);
        const file = await this.readFile(ctx, p, ref.fileId);
        await this.attach(ctx, p, file, ctx.params.caseId);
        const link = this.downloadLink(file);
        return {
          ...ref,
          ...link,
          responseText: `[${file.name.replace(/[\[\]]/g, '')}](${link.url}) (Download sieben Tage gültig; als Fallunterlage abgelegt.)`,
        };
      }
    ),
    attach: fileAction(
      'Attach tenant file references to existing case evidence',
      async function (ctx) {
        const p = principal(ctx);
        await this.broker.getLocalService('domain-router').loadCase(p, ctx.params.caseId);
        for (const id of ctx.params.fileIds || [])
          await this.attach(ctx, p, await this.readFile(ctx, p, id), ctx.params.caseId);
        return { attached: true };
      }
    ),
    purge: fileAction(
      'Apply configured retention and revoke expired file content',
      async function (ctx) {
        const p = principal(ctx);
        const { docs } = await this.object(ctx, 'query', p.tenantId, null, {
          limit: 1000,
          selector: { 'payload.expiresAt': { $lte: Date.now() } },
        });
        let removed = 0;
        for (const doc of docs)
          if (
            !doc.payload.projectId &&
            !doc.payload.projectIds?.length &&
            doc.payload.expiresAt <= Date.now()
          ) {
            const result = await this.removeFile(ctx, p, doc.key, 'retention');
            if (result.deleted) removed++;
          }
        return { removed };
      }
    ),
  },
  methods: {
    async removeFile(ctx, p, id, operation) {
      const { payload: file } = await this.object(ctx, 'get', p.tenantId, policy.fileId(id));
      // Recheck current membership: a purge query may predate project attachment.
      if (operation === 'retention' && (file.projectId || file.projectIds?.length))
        return { deleted: false, fileId: file.fileId };
      policy.authorizeFile(p, { ...file, expiresAt: Number.MAX_SAFE_INTEGER });
      await this.audit(ctx, p, file.fileId, operation, 'allowed');
      if (this.broker.getLocalService('knowledge-rag')?.schema.actions.documentList) {
        const sources = await ctx.call('knowledge-rag.documentList', {});
        for (const source of sources.filter((row) =>
          row.refs?.some((ref) => ref.fileId === file.fileId)
        ))
          await ctx.call('knowledge-rag.documentCorrect', { id: source.id, kind: 'delete' });
      }

      const wb = this.broker.getLocalService('workbench');
      const rows = await wb.evidenceDb.allDocs({ include_docs: true });
      for (const { doc } of rows.rows)
        if (
          doc.tenantId === p.tenantId &&
          (doc.sourceRef?.fileId === file.fileId ||
            doc.extracts?.document?.sourceId === file.fileId)
        )
          await wb.evidenceDb.remove(doc);
      await wb.evidenceDb.compact();
      // Keep the original until derived cleanup succeeds, so failed project cleanup is retryable.
      await this.object(ctx, 'delete', p.tenantId, file.fileId);
      await this.broker.getLocalService('object-store').db.compact();
      return { deleted: true, fileId: file.fileId };
    },
    async identity(ctx) {
      const wb = this.broker.getLocalService('workbench');
      const token = ctx.meta.apiToken;
      const headers = ctx.meta.requestHeaders || {};
      const envelope = {
        channel: 'open-webui',
        openWebuiOrgId: ctx.params.openWebuiOrgId ?? token?.externalOrgId,
        openWebuiUserId: ctx.params.openWebuiUserId ?? headers['x-openwebui-user-id'],
        openWebuiUserEmail: headers['x-openwebui-user-email'],
      };
      // Reuse #736's org check, tenant mapping, roles, clearance and delegation audit.
      return wb.resolveTurnPrincipal(ctx, envelope);
    },
    object(ctx, operation, tenantId, key, extra = {}) {
      return ctx.call(
        `object-store.${operation}`,
        { namespace: policy.namespace(tenantId), ...(key ? { key } : {}), ...extra },
        { meta: { ...ctx.meta, fileStoreCapability: policy.storeCapability } }
      );
    },
    async readFile(ctx, p, id) {
      const { payload } = await this.object(ctx, 'get', p.tenantId, policy.fileId(id));
      policy.authorizeFile(p, payload);
      return payload;
    },
    async storeFile(ctx, p, input) {
      const validated = policy.validateFile(input);
      const intake = require('../src/file-intake-record');
      const channel = policy.intakeChannel(input);
      try {
        intake.assertChannelReleased(p.tenantId, channel);
      } catch (error) {
        // A refused channel keeps the receipt evidence: the audit names the content hash.
        await this.audit(ctx, p, validated.hash, `upload:${channel}`, 'denied');
        throw error;
      }
      const record = intake.intakeRecord(p.tenantId, input);
      require('../src/workbench-evidence').assertSensitivityAllowed(
        validated.sensitivityLevel,
        p.clearance
      );
      const scanner = this.settings.scanAction || process.env.CET_FILE_SCAN_ACTION;
      await require('../src/file-channel-scan').scanOriginal(
        ctx,
        { bytes: validated.bytes, mimeType: validated.mimeType, hash: validated.hash },
        scanner
      );
      const requiredClearance = input.requiredClearance || [];
      if (
        !Array.isArray(requiredClearance) ||
        requiredClearance.some((level) => !['restricted', 'highly_sensitive'].includes(level))
      )
        policy.fileError('Ungültige Vertraulichkeitsfreigabe.');
      for (const level of requiredClearance)
        require('../src/workbench-evidence').assertSensitivityAllowed(level, p.clearance);
      const id = validated.hash;
      try {
        const prior = await this.readFile(ctx, p, id);
        // Changing a boundary requires an explicit new version, never hash-based downgrading.
        if (
          prior.sensitivityLevel !== validated.sensitivityLevel ||
          JSON.stringify(prior.requiredClearance || []) !== JSON.stringify(requiredClearance)
        )
          policy.fileError(
            'Identischer Inhalt hat bereits eine andere Vertraulichkeitsstufe.',
            409
          );
        return { ...policy.reference(prior), duplicate: true };
      } catch (error) {
        if (error.type !== 'OBJECT_NOT_FOUND') throw error;
      }
      const file = {
        ...validated,
        requiredClearance,
        bytes: undefined,
        fileId: id,
        tenantId: p.tenantId,
        actorId: p.actorId,
        contentBase64: validated.bytes.toString('base64'),
        version: randomUUID(),
        createdAt: Date.now(),
        expiresAt: Date.now() + policy.fileSetting('RETENTION_DAYS', 30) * 86400000,
        // Intake record (RFP FR-INT-002): channel of arrival and processing state of the original.
        channel,
        ...record,
      };
      // Serialize per-tenant uploads; ordinary Object Store CAS semantics are unchanged.
      await this.object(ctx, 'put', p.tenantId, id, { payload: file });
      await this.audit(ctx, p, id, 'upload', 'allowed');
      if (record.clarification.length) await this.audit(ctx, p, id, 'intake', 'clarification');
      return { ...policy.reference(file), duplicate: false };
    },
    async attach(ctx, p, file, caseId) {
      const wb = this.broker.getLocalService('workbench');
      const evidence = normalizeEvidenceInput(
        {
          evidenceType: 'generic_document',
          sourceType: 'openwebui_file_ref',
          label: file.name,
          sensitivityLevel: file.sensitivityLevel,
          fileHash: `sha256:${file.hash}`,
          sourceRef: {
            fileId: file.fileId,
            fileName: file.name,
            mimeType: file.mimeType,
            size: file.size,
            fileHash: `sha256:${file.hash}`,
          },
        },
        { ...p, caseId }
      );
      return wb.store.saveEvidence({
        ...evidence,
        tenantId: p.tenantId,
        actorId: p.actorId,
        caseId,
      });
    },
    downloadLink(file) {
      const { ticket, expiresAt } = policy.signDownload(file);
      const base = process.env.CET_FILE_PUBLIC_BASE_URL || '';
      return { url: `${base}/v1/files/${file.fileId}/content?ticket=${ticket}`, expiresAt };
    },
    audit(ctx, p, id, operation, outcome) {
      return ctx.call(
        'object-store.put',
        {
          namespace: policy.namespace(p.tenantId).replace(/^files:/, 'files_audit:'),
          key: randomUUID(),
          payload: {
            tenantId: p.tenantId,
            actorId: p.actorId,
            fileId: id,
            operation,
            outcome,
            at: new Date().toISOString(),
          },
        },
        { meta: { ...ctx.meta, fileStoreCapability: policy.storeCapability } }
      );
    },
  },
  settings: { scanAction: null },
  hooks: {
    before: {
      upload: async function serializeUpload(ctx) {
        // The lock itself is acquired in the action wrapper below through the service queue.
        if (!this.uploadQueues) this.uploadQueues = new Map();
        const tenant = ctx.meta.apiToken?.tenantId || ctx.meta.tenantId;
        const previous = this.uploadQueues.get(tenant) || Promise.resolve();
        let release;
        const next = new Promise((resolve) => {
          release = resolve;
        });
        this.uploadQueues.set(tenant, next);
        ctx.meta.fileUploadRelease = () => {
          release();
          if (this.uploadQueues.get(tenant) === next) this.uploadQueues.delete(tenant);
        };
        await previous;
      },
    },
    after: {
      upload: function releaseUpload(ctx, result) {
        ctx.meta.fileUploadRelease?.();
        return result;
      },
    },
    error: {
      upload: function releaseFailedUpload(ctx, error) {
        ctx.meta.fileUploadRelease?.();
        throw error;
      },
    },
  },
};

for (const kind of ['upload', 'download', 'remove', 'link']) {
  const action = module.exports.actions[kind];
  action.openapi = require('../src/file-channel-openapi').fileOpenApi(kind, action.openapi.summary);
}

// Original uploads and generated outputs share the same per-tenant write queue.
// A concurrent publish must not replace a deduplicated object's link version.
module.exports.hooks.before.publish = module.exports.hooks.before.upload;
module.exports.hooks.after.publish = module.exports.hooks.after.upload;
module.exports.hooks.error.publish = module.exports.hooks.error.upload;

// Project originals share the existing upload queue to preserve all deduplicated memberships.
for (const name of ['retainForProject', 'deleteProject', 'purge', 'remove']) {
  module.exports.hooks.before[name] = module.exports.hooks.before.upload;
  module.exports.hooks.after[name] = module.exports.hooks.after.upload;
  module.exports.hooks.error[name] = module.exports.hooks.error.upload;
}
