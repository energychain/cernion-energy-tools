'use strict';

// Provider errors may echo prompt fragments. Log only known diagnostics, never payloads.
// The provider's own reason for a rejected request is its leading clause after the SDK prefix
// and the status (e.g. "The specified schema produces a constraint that has too many states for
// serving"). Only that clause, and only as plain words: providers echo offending request values
// after it, in quotes or after a colon, so URLs, quoted text, digits and the rest stay out.
const PROVIDER_MESSAGE_MAX = 160;
const QUOTE_PAIRS = new Map([
  ['"', '"'],
  ["'", "'"],
  ['„', '“'],
]);
// Each quoted span becomes "…"; one pass, an unclosed quote stays as it is.
function withoutQuoted(text) {
  const unclosed = new Set();
  let out = '';
  let i = 0;
  while (i < text.length) {
    const close = QUOTE_PAIRS.get(text[i]);
    const end = close && !unclosed.has(text[i]) ? text.indexOf(close, i + 1) : -1;
    if (close && end < 0) unclosed.add(text[i]);
    if (end < 0) {
      out += text[i];
      i += 1;
    } else {
      out += '…';
      i = end + 1;
    }
  }
  return out;
}
function providerMessage(raw) {
  const unquoted = withoutQuoted(raw.replace(/https?:\/\/\S+/gu, ''));
  const clause = unquoted
    .slice(unquoted.lastIndexOf('] ') + 1)
    .split(/[:;,.(]\s?/u)[0]
    .replace(/\s+/gu, ' ')
    .trim();
  return /^[\p{L} …-]+$/u.test(clause) ? clause.slice(0, PROVIDER_MESSAGE_MAX) : '';
}

function llmErrorDetails(error) {
  const tenantQuota = error.type === 'LLM_QUOTA_EXCEEDED';
  const status = error.status || error.response?.status || error.code;
  const raw = String(error.message || '');
  const reason = !tenantQuota && Number(status) >= 400 ? providerMessage(raw) : '';
  const message = tenantQuota
    ? 'CET tenant quota exceeded'
    : Number(status) === 429
      ? 'LLM provider quota exceeded'
      : /thinking/i.test(raw)
        ? 'Requested thinking configuration is not supported'
        : /timeout|budget/i.test(raw)
          ? 'LLM request exceeded its time budget'
          : /quota|rate.limit|429/i.test(raw)
            ? 'LLM provider quota exceeded'
            : /Invalid Workbench|JSON/i.test(raw)
              ? 'LLM response failed schema validation'
              : 'LLM provider request failed';
  return {
    errorClass: tenantQuota
      ? 'tenant_quota_exceeded'
      : Number(status) === 429
        ? 'provider_quota'
        : error.type || error.name || 'Error',
    ...(tenantQuota
      ? { resetAt: error.data?.resetAt || null, resource: error.data?.resource || null }
      : {}),
    providerStatus: !tenantQuota && Number.isInteger(Number(status)) ? Number(status) : null,
    message,
    ...(reason ? { providerMessage: reason } : {}),
    ...(error.outputLength !== undefined ? { outputLength: error.outputLength } : {}),
    ...(error.truncated !== undefined ? { truncated: error.truncated } : {}),
    // The check that rejected the output (a fixed reason code and masked schema paths), so a
    // rejected answer says which rule rejected it.
    ...(error.fallbackReason ? { fallbackReason: error.fallbackReason } : {}),
    ...(error.schemaErrors?.length ? { schemaErrors: error.schemaErrors.slice(0, 5) } : {}),
  };
}
function logLlmError(logger, phase, error) {
  const details = llmErrorDetails(error);
  if (logger?.warn) logger.warn(`Workbench ${phase} failed`, details);
  else process.stderr.write(JSON.stringify({ level: 'warn', phase, ...details }) + '\n');
}
function quotaMessage(error) {
  if (error?.type !== 'LLM_QUOTA_EXCEEDED') return '';
  const reset = error.data?.resetAt;
  const date = reset && new Date(reset);
  const when =
    date && Number.isFinite(date.getTime())
      ? date.toLocaleString('de-DE', {
          timeZone: 'Europe/Berlin',
          day: '2-digit',
          month: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        }) + ' Uhr'
      : 'dem nächsten Kontingentzeitraum';
  const period =
    error.data?.resource === 'llm_tokens_per_month' ? 'Monatskontingent' : 'Tageskontingent';
  return `Das ${period} für euer Stadtwerk ist erreicht – ab ${when} geht es wieder. Bis dahin kannst du vorhandene Fälle, festgehaltene Aussagen und Datensätze ohne neue Modellbewertung abrufen.`;
}
module.exports = { llmErrorDetails, logLlmError, quotaMessage };
