'use strict';

// Exit package of a tenant (RFP NFR-005): the agreed object classes, each read through the
// regular access-checked actions of its owning service, with count, content hash, the actions it
// came from and its limits. A class that cannot be read completely says so; nothing is claimed
// as portable that the package does not contain.

const crypto = require('node:crypto');

const hash = (value) =>
  `sha256:${crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;

const items = (result, key = 'items') => (Array.isArray(result?.[key]) ? result[key] : []);

// One entry per object class: how it is read and what it does not contain.
// A case without a stored case state (created before case states existed, or never worked on in a
// conversation) is exported with its record and state null; only other errors are problems.
async function caseState(call, caseId) {
  try {
    return await call('workbench.cases.state', { caseId });
  } catch (error) {
    if (error?.code === 404 && error?.type === 'WORKBENCH_NOT_FOUND') return null;
    throw error;
  }
}

const CLASSES = [
  {
    key: 'cases',
    label: 'Fälle',
    sources: ['workbench.exit.cases', 'workbench.cases.get', 'workbench.cases.state'],
    limits: [
      'Fälle oberhalb der Freigabestufe der exportierenden Administration fehlen; der Export ist je Freigabestufe zu wiederholen.',
    ],
    async collect(call, problems) {
      const list = items(await call('workbench.exit.cases'));
      const cases = [];
      for (const entry of list) {
        const record = { ...entry };
        try {
          record.summary = await call('workbench.cases.get', {
            caseId: entry.caseId,
            includeEvidence: true,
          });
          record.state = await caseState(call, entry.caseId);
        } catch (error) {
          problems.push(`Fall ${entry.caseId}: ${error.message}`);
          record.error = error.message;
        }
        cases.push(record);
      }
      return cases;
    },
  },
  {
    key: 'originalReferences',
    label: 'Originalreferenzen',
    sources: ['files.exitList'],
    limits: [
      'Enthält Hash, Name, Typ, Größe und Fallbezug, nicht den Dateiinhalt. Inhalte über GET /api/files/:fileId/content oder die Sicherung des Objektspeichers; der Hash prüft die Übergabe.',
    ],
    async collect(call) {
      return items(await call('files.exitList'));
    },
  },
  {
    key: 'auditData',
    label: 'Auditdaten',
    sources: ['turn-transcript.list'],
    limits: [
      'Verarbeitungsprotokolle: die letzten 200 Turns (Zusammenfassungen); ältere über GET /api/turn-transcripts?since=.',
      'Sicherheits- und Governance-Ereignisse liegen als hashverkettete JSONL-Dateien des Betriebs (SECURITY_EVENTS_PATH, 180 Tage) und werden vom Betreiber mit Prüfsumme übergeben.',
      'Die Protokolle zum Fallzugriff liegen im Fallereignisspeicher und gehen mit der Sicherung über.',
    ],
    async collect(call) {
      return items(await call('turn-transcript.list', { limit: 200 }));
    },
  },
  {
    key: 'configuration',
    label: 'Konfiguration',
    sources: ['workbench.admin.mappings.list', 'tenant-memory-policy.list'],
    limits: [
      'Kontingente, Arbeitsplatzkontexte und Zustellkanäle sind nicht enthalten; sie werden im Zielsystem neu gesetzt.',
      'Verhaltensbestimmende Programmkonfiguration ist versioniert im Repository (Funktionsmodell, Signal-Katalog, Domänenpakete) und wird über die Version referenziert.',
    ],
    async collect(call) {
      return {
        mappings: await call('workbench.admin.mappings.list'),
        tenantStatements: await call('tenant-memory-policy.list'),
      };
    },
  },
  {
    key: 'taxonomies',
    label: 'Taxonomien',
    sources: ['org-model.current', 'activation.list'],
    limits: [
      'Signal-Katalog und Funktionsmodell sind instanzweit und versioniert im Repository; das Paket nennt ihre Version statt einer Kopie.',
    ],
    async collect(call, problems, p) {
      const current = await call('org-model.current');
      const families = [
        ...new Set(
          (current?.model?.assignments || []).map((item) => item.processFamily).filter(Boolean)
        ),
      ].sort((a, b) => String(a).localeCompare(String(b)));
      return {
        processFamilies: families,
        functionActivation: await call('activation.list', { tenantId: p.tenantId }),
      };
    },
  },
  {
    key: 'roleModels',
    label: 'Rollenmodelle',
    sources: ['org-model.versions', 'org-model.version', 'role-proposals.list'],
    limits: [],
    async collect(call) {
      const versions = items(await call('org-model.versions'), 'versions');
      const full = [];
      for (const entry of versions)
        if (entry?.version) full.push(await call('org-model.version', { version: entry.version }));
      return { orgModelVersions: full, roleProposals: await call('role-proposals.list') };
    },
  },
  {
    key: 'corrections',
    label: 'Korrekturen',
    sources: ['shared-service-learning.list', 'skills.list'],
    limits: ['Korrekturen am Fallumschlag gehören zum Fallzustand und stehen unter Fälle.'],
    async collect(call) {
      return {
        corrections: await call('shared-service-learning.list'),
        tenantSkills: await call('skills.list', { scope: 'tenant', includeRetired: true }),
      };
    },
  },
  {
    key: 'modelAndRuleReferences',
    label: 'Modell-/Regelreferenzen',
    sources: ['model-activation.status', 'model-activation.runs'],
    limits: [
      'Die Regelversionen je Fall (Organisationsmodell, Bereitschaftsregeln, Modellfreigabe) stehen im Fallzustand unter Fälle; Freigabeversionen des Organisationsmodells unter Rollenmodelle.',
    ],
    async collect(call) {
      return {
        activeConfiguration: await call('model-activation.status'),
        regressionRuns: await call('model-activation.runs'),
      };
    },
  },
];

// What the package cannot carry, with the way out and the risk that remains.
const NON_PORTABLE = [
  {
    element: 'Cloud-Modellanbieter',
    affects: 'Verständnis, Antwort, Prüfung',
    migration:
      'Anbieter über LLM_PROVIDER wechseln, Regressionslauf und Freigabe (docs/MODEL_ACTIVATION.md)',
    residualRisk: 'Verhalten des neuen Modells weicht ab, bis es freigegeben ist',
  },
  {
    element: 'Vektorindex (Embeddings)',
    affects: 'Wissenssuche',
    migration: 'Neu berechnen aus Originalen und Wissensquellen mit dem Zielmodell',
    residualRisk: 'Rechenzeit; Trefferqualität hängt vom Zielmodell ab',
  },
  {
    element: 'Chatverlauf in Open WebUI',
    affects: 'Gesprächshistorie',
    migration: 'Export über Open WebUI selbst; CET hält Fallzustand und Protokolle',
    residualRisk: 'Zuordnung Gespräch–Fall nur über die Fall-ID',
  },
];

// Entries of one value: a list counts its items, an object counts as one, anything else as none.
function entries(value) {
  if (Array.isArray(value)) return value.length;
  return value && typeof value === 'object' ? 1 : 0;
}

// Records in a class's content: list items, or the entries of its top-level values.
function count(data) {
  if (Array.isArray(data)) return data.length;
  if (!data || typeof data !== 'object') return 0;
  return Object.values(data).reduce((sum, value) => sum + entries(value), 0);
}

function classStatus(content, problems) {
  if (content === null) return 'error';
  return problems.length ? 'partial' : 'included';
}

async function buildPackage({ call, principal, at = new Date().toISOString(), release = null }) {
  const classes = [];
  const data = {};
  for (const spec of CLASSES) {
    const problems = [];
    let content = null;
    try {
      content = await spec.collect(call, problems, principal);
    } catch (error) {
      problems.push(error.message);
    }
    data[spec.key] = content;
    classes.push({
      key: spec.key,
      label: spec.label,
      status: classStatus(content, problems),
      count: content === null ? 0 : count(content),
      contentHash: content === null ? null : hash(content),
      sources: spec.sources,
      limits: spec.limits,
      problems,
    });
  }
  const manifest = {
    type: 'tenant_exit_package',
    format: 'json',
    tenantId: principal.tenantId,
    createdAt: at,
    createdBy: principal.actorId || null,
    release,
    classes,
    nonPortable: NON_PORTABLE,
    complete: classes.every((entry) => entry.status === 'included'),
  };
  // The package hash covers the content and how it was gathered; who exported it and for which
  // tenant come from the caller's credentials and stand in the manifest, outside the hash.
  const covered = { format: manifest.format, createdAt: at, release, classes, data };
  return { manifest: { ...manifest, packageHash: hash(covered) }, data };
}

module.exports = { CLASSES, NON_PORTABLE, buildPackage };
