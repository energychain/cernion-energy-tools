'use strict';

// User-visible error (RFP NFR-003): every error a person sees names a reference, the phase, the
// error class, the time and a safe next step, and the same reference is in the log, so support
// finds the failure without the person repeating content. No request content is included.

const { randomUUID } = require('node:crypto');

function safeNextStep(status) {
  if (status === 401) return 'Bitte neu anmelden und die Nachricht erneut senden.';
  if (status === 403)
    return 'Die Berechtigung muss eine befugte Rolle prüfen; nichts wurde ausgeführt.';
  if (status === 413) return 'Bitte die Datei aufteilen oder einen kleineren Ausschnitt senden.';
  if (status === 429) return 'Bitte etwas warten und die Nachricht dann erneut senden.';
  if (status >= 500)
    return 'Bitte die Nachricht erneut senden; der Fall und bisherige Angaben bleiben erhalten.';
  return 'Bitte die Anfrage prüfen und erneut senden.';
}

function errorEnvelope(err, status, { requestId, phase } = {}) {
  const id = /^[A-Za-z0-9._-]{8,80}$/u.test(String(requestId || ''))
    ? String(requestId)
    : randomUUID();
  return {
    correlationId: id,
    phase: String(phase || err?.data?.phase || 'request').slice(0, 60),
    errorClass: String(err?.type || err?.code || 'request_failed').slice(0, 80),
    status,
    at: new Date().toISOString(),
    safeNextStep: safeNextStep(status),
  };
}

module.exports = { errorEnvelope, safeNextStep };
