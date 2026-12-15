'use strict';

// Intake record of an original (RFP FR-INT-001/002/007): which channels a tenant has released,
// the original reference and receipt time from the leading system, where the sensitivity came
// from, and the fields that put the intake into clarification instead of regular processing.

const { fileError } = require('./file-channel-policy');

// Released channels per tenant from CET_INTAKE_CHANNELS ({"tenant": ["open-webui", "api"]});
// a tenant without an entry has every channel released.
function releasedChannels(tenantId, env = process.env) {
  if (!env.CET_INTAKE_CHANNELS) return null;
  let map;
  try {
    map = JSON.parse(env.CET_INTAKE_CHANNELS);
  } catch {
    throw new Error('CET_INTAKE_CHANNELS must be JSON');
  }
  const own = map?.[tenantId];
  return Array.isArray(own) ? new Set(own) : null;
}

function assertChannelReleased(tenantId, channel, env = process.env) {
  const released = releasedChannels(tenantId, env);
  if (released && !released.has(channel))
    fileError(`Kanal ${channel} ist für diesen Mandanten nicht freigegeben.`, 403);
}

// A time is unambiguous only with a time zone (Z or an offset).
const ZONED_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/u;
const strictTenants = (env) =>
  new Set(
    String(env.CET_INTAKE_STRICT_TENANTS || '')
      .split(',')
      .map((tenant) => tenant.trim())
      .filter(Boolean)
  );

// The intake fields of an upload and the fields that need clarification. Missing or invalid
// values never yield a regular processing status; each issue names its field.
function intakeRecord(tenantId, input = {}, env = process.env) {
  const clarification = [];
  const field = (name) => Object.hasOwn(input, name);
  const sourceRef = field('sourceRef') ? String(input.sourceRef ?? '').trim() : null;
  if (field('sourceRef') && !sourceRef)
    clarification.push({ field: 'sourceRef', reason: 'Originalreferenz ist leer.' });
  let receivedAt = null;
  if (field('receivedAt')) {
    const value = String(input.receivedAt ?? '').trim();
    if (ZONED_TIME.test(value) && Number.isFinite(Date.parse(value)))
      receivedAt = new Date(value).toISOString();
    else
      clarification.push({
        field: 'receivedAt',
        reason: 'Eingangszeit fehlt oder hat keine Zeitzone.',
      });
  }
  const knownChannel = require('./file-channel-policy').knownChannel(input.channel);
  if (field('channel') && !knownChannel)
    clarification.push({ field: 'channel', reason: 'Eingangskanal ist nicht bekannt.' });
  // The source of an intake (sender or leading system) as declared; without one, the channel it
  // came through is its source, marked as such (UAT INT-002 rerun 2026-12-15: no source field).
  const source = field('source')
    ? String(input.source ?? '')
        .trim()
        .slice(0, 200)
    : '';
  const declared = Boolean(input.sensitivityLevel);
  if (!declared && strictTenants(env).has(tenantId))
    clarification.push({
      field: 'sensitivityLevel',
      reason: 'Vertraulichkeit ist nicht gekennzeichnet.',
    });
  return {
    source: source || null,
    sourceOrigin: source ? 'declared' : 'channel',
    // A declared channel outside the known list stays visible next to the transport channel.
    declaredChannel:
      field('channel') && !knownChannel ? String(input.channel ?? '').slice(0, 60) : null,
    sourceRef: sourceRef || null,
    originalReceivedAt: receivedAt,
    sensitivitySource: declared ? 'declared' : 'default',
    processingStatus: clarification.length ? 'clarification' : 'received',
    clarification,
  };
}

module.exports = { assertChannelReleased, intakeRecord, releasedChannels };
