'use strict';

// Mitdenken E1: messages CET delivers into a person's own Open WebUI chat without waiting for the
// next turn (services/chat-deliveries.service.js, integrations/open-webui/cet_chat_delivery.py).
// First producer: the addendum of the background reflection (src/workbench-case-state.js).

const { ADDENDUM_LABEL } = require('./case-state');

function chatDeliveryEnabled(env = process.env) {
  return !['0', 'false', 'no', 'off'].includes(
    String(env.CET_CHAT_DELIVERY || '')
      .trim()
      .toLowerCase()
  );
}

function addendumDeliveryKey(p, envelope, turn) {
  return ['addendum', p.tenantId, p.actorId, envelope.channel, envelope.conversationId, turn].join(
    ':'
  );
}

// An addendum about the last answer is delivered right away instead of with the next answer; only
// while no newer turn exists.
async function deliverAddendum(service, p, envelope, merged, reflection, logger) {
  if (
    !chatDeliveryEnabled() ||
    !reflection.addendum ||
    merged?.pendingAddendum !== reflection.addendum ||
    merged.turn !== reflection.turn ||
    envelope.channel !== 'open-webui' ||
    !envelope.conversationId ||
    !envelope.openWebuiOrgId ||
    !(envelope.openWebuiUserId || envelope.openWebuiUserEmail) ||
    !service.broker
  )
    return;
  try {
    await service.broker.call('chat-deliveries.enqueue', {
      tenantId: p.tenantId,
      actorId: p.actorId,
      externalOrgId: envelope.openWebuiOrgId,
      ...(envelope.openWebuiUserId ? { externalUserId: envelope.openWebuiUserId } : {}),
      ...(envelope.openWebuiUserEmail ? { externalUserEmail: envelope.openWebuiUserEmail } : {}),
      conversationId: envelope.conversationId,
      kind: 'reflection_addendum',
      text: `${ADDENDUM_LABEL} ${reflection.addendum}`,
      dedupKey: addendumDeliveryKey(p, envelope, reflection.turn),
    });
  } catch (error) {
    logger?.warn?.(`Workbench addendum delivery not queued: ${error.message}`);
  }
}

// The chat received the addendum (with its label): the case state no longer holds it for the next
// answer. A newer addendum stays.
function withoutDeliveredAddendum(current, deliveredText) {
  const pending = current?.pendingAddendum;
  if (!pending || deliveredText !== `${ADDENDUM_LABEL} ${pending}`) return null;
  return { ...current, pendingAddendum: '', pendingAddendumTurn: 0 };
}

// The next answer showed the addendum itself: the delivery is withdrawn.
function withdrawAddendumDelivery(service, p, envelope, before, after) {
  if (!before?.pendingAddendum || after?.pendingAddendum || !service.broker) return null;
  return service.broker
    .call('chat-deliveries.cancel', {
      tenantId: p.tenantId,
      dedupKey: addendumDeliveryKey(p, envelope, before.pendingAddendumTurn),
    })
    .catch(() => null);
}

module.exports = {
  addendumDeliveryKey,
  chatDeliveryEnabled,
  deliverAddendum,
  withdrawAddendumDelivery,
  withoutDeliveredAddendum,
};
