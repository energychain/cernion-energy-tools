'use strict';

// Suitability of a knowledge document as evidence (RFP FR-EVI-006/007). A released document within
// its validity is used and referenced with version and validity. A draft, an expired document or,
// for tenants that require it, a document without status or owner is not used as evidence: the
// answer warns with the reason, the responsible knowledge function and a clarification path.

const STATUSES = ['released', 'draft', 'expired'];

const strictTenants = (env) =>
  new Set(
    String(env.CET_KNOWLEDGE_REQUIRE_RELEASE || '')
      .split(',')
      .map((tenant) => tenant.trim())
      .filter(Boolean)
  );

function suitability(source = {}, { tenantId, now = Date.now(), env = process.env } = {}) {
  const status = STATUSES.includes(source.status) ? source.status : '';
  const owner = String(source.ownerFunction || '').trim();
  const validTo = Date.parse(source.validTo || '');
  const validFrom = Date.parse(source.validFrom || '');
  if (status === 'draft') return { usable: false, reason: 'Entwurf, nicht freigegeben', owner };
  if (status === 'expired' || (Number.isFinite(validTo) && validTo < now))
    return { usable: false, reason: 'Gültigkeit abgelaufen', owner };
  if (Number.isFinite(validFrom) && validFrom > now)
    return { usable: false, reason: 'noch nicht gültig', owner };
  if (strictTenants(env).has(tenantId) && (!status || !owner))
    return {
      usable: false,
      reason: !status ? 'Freigabestatus nicht hinterlegt' : 'keine zuständige Wissensrolle',
      owner,
    };
  return { usable: true, reason: '', owner };
}

// The note after the answer: one line per unsuitable document.
function knowledgeNote(warnings = []) {
  const rows = (Array.isArray(warnings) ? warnings : []).slice(0, 5);
  if (!rows.length) return '';
  return [
    'Wissensstand:',
    ...rows.map((row) => {
      const version = row.version ? ' (Version ' + row.version + ')' : '';
      const clarify = row.owner
        ? 'Klärung: aktuelle freigegebene Fassung bei ' + row.owner + ' anfragen.'
        : 'Zuständige Wissensrolle fehlt; Klärung über die Wissensredaktion.';
      return `- „${row.title}“${version}: ${row.reason}; nicht als Beleg verwendet. ${clarify}`;
    }),
  ].join('\n');
}

module.exports = { STATUSES, knowledgeNote, suitability };
