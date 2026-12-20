'use strict';

/**
 * Cernion Connect tool catalogue (CC-03). Only these tools are exposed on
 * /api/connect/mcp. The free status tools never count against the quota;
 * specialist tools run through core.runTool (access check + usage journal).
 */

const { regulatoryEvidenceTool } = require('./regulatory-evidence');

const DENIAL_TEXT = {
  connection_revoked: 'Diese Verbindung wurde getrennt. Bitte neu verbinden.',
  entitlements_unavailable:
    'Die Berechtigung kann gerade nicht geprüft werden. Es werden keine Daten geliefert.',
  no_active_order: 'Für Ihre Organisation ist kein aktiver Cernion-Connect-Vertrag hinterlegt.',
  outside_term: 'Der Vertragszeitraum Ihrer Organisation ist nicht aktiv.',
  tenant_mismatch: 'Die Zuordnung Ihrer Organisation ist nicht eindeutig.',
  member_not_active: 'Ihr Cernion-Platz ist nicht aktiv.',
  no_fach_access: 'Ihr Zugang umfasst keine Fachabrufe.',
  no_seat: 'Ihnen ist kein Cernion-Platz zugewiesen.',
  module_not_ordered: 'Dieses Fachmodul ist für Ihre Organisation nicht gebucht.',
  module_not_assigned: 'Dieses Fachmodul ist Ihnen nicht freigegeben.',
};

function denied(reason) {
  return {
    status: 'nicht_berechtigt',
    reason,
    hinweis: DENIAL_TEXT[reason] || DENIAL_TEXT.no_active_order,
  };
}

function myContextTool(core) {
  return {
    name: 'my_context',
    title: 'Mein Cernion-Kontext',
    description:
      'Zeigt Organisation, eigene Fachmodule, Vertragszeitraum und Kontingentfenster des angemeldeten ' +
      'Cernion-Connect-Platzes. Kostenfrei, zählt nicht gegen das Kontingent. Enthält keine Preise.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async run(token) {
      const access = await core.authorize(token);
      if (!access.allowed) return denied(access.reason);
      const { snapshot, connection } = access;
      const member = snapshot.members.find((m) => m.memberId === connection.memberId);
      return {
        status: 'belegt',
        organisation: snapshot.tenantId,
        plattform: connection.provider,
        rolle: member.role,
        fachzugang: member.fachAccess === true && member.seat === 'assigned',
        module: member.modules,
        vertrag: { paket: snapshot.plan, laufzeit: snapshot.term },
        kontingent: { abrufe: snapshot.quota.calls, fenster: snapshot.quota.window },
        stand: { berechtigungsVersion: snapshot.version },
      };
    },
  };
}

function usageStatusTool(core) {
  return {
    name: 'usage_status',
    title: 'Kontingentstatus',
    description:
      'Zeigt verbrauchte und verbleibende Fachabrufe Ihrer Organisation im aktuellen Zeitraum ' +
      '(gemeinsam über alle KI-Plattformen). Kostenfrei, ohne personenbezogene Auswertung.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async run(token) {
      const status = await core.usageStatus(token);
      if (status.status === 'nicht_berechtigt') return denied(status.reason);
      return {
        status: 'belegt',
        zeitraum: status.period,
        abrufe: status.calls,
        verbraucht: status.used,
        reserviert: status.reserved,
        verbleibend: status.remaining,
        warnung: status.warn,
      };
    },
  };
}

// Specialist tools run through core.runTool; its refusals carry only a code.
function withReadableRefusals(tool) {
  return {
    ...tool,
    async run(token, args, ctx) {
      const result = await tool.run(token, args, ctx);
      if (result?.status === 'nicht_berechtigt') return denied(result.reason);
      if (result?.status === 'kontingent_erschoepft')
        return {
          ...result,
          hinweis: `Das Kontingent Ihrer Organisation ist für diesen Zeitraum aufgebraucht. Nächster Zeitraum ab ${result.nextWindowStart}.`,
        };
      if (result?.status === 'bereits_verarbeitet')
        return {
          ...result,
          hinweis: 'Diese Anfrage wurde bereits verarbeitet und nicht erneut gezählt.',
        };
      return result;
    },
  };
}

/**
 * @param {object} core              connect core
 * @param {object} [opts]
 * @param {Function} [opts.callAction] broker call for specialist tools; without it only the
 *                                     free status tools are offered.
 */
function buildConnectTools(core, { callAction } = {}) {
  const tools = [myContextTool(core), usageStatusTool(core)];
  if (callAction) tools.push(withReadableRefusals(regulatoryEvidenceTool(core, { callAction })));
  return tools;
}

module.exports = { buildConnectTools, denied, DENIAL_TEXT };
