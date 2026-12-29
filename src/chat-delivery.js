'use strict';

// Mitdenken E1: messages CET delivers into a person's own Open WebUI chat without waiting for the
// next turn (services/chat-deliveries.service.js, integrations/open-webui/cet_chat_delivery.py).
// Producers: the addendum of the background reflection (src/workbench-case-state.js), the
// background completion of ordered parts a partial delivery lacked (Mitdenken 2.1,
// src/workbench-pending-completion.js) and the outcome of a companion flow a case started
// (services/companion.service.js; not held in the case state, so delivered only).

const { ADDENDUM_LABEL } = require('./case-state');

const COMPLETION_LABEL = 'Nachgereicht – die noch fehlenden Teile meiner letzten Antwort:';

// Kind of delivery, the case-state fields that hold it for the next answer and its label.
const HELD = {
  reflection_addendum: {
    key: 'addendum',
    text: 'pendingAddendum',
    turn: 'pendingAddendumTurn',
    label: ADDENDUM_LABEL,
  },
  pending_parts: {
    key: 'completion',
    text: 'pendingCompletion',
    turn: 'pendingCompletionTurn',
    label: COMPLETION_LABEL,
  },
};

function chatDeliveryEnabled(env = process.env) {
  return !['0', 'false', 'no', 'off'].includes(
    String(env.CET_CHAT_DELIVERY || '')
      .trim()
      .toLowerCase()
  );
}

function deliveryKey(kind, p, envelope, turn) {
  return [
    HELD[kind].key,
    p.tenantId,
    p.actorId,
    envelope.channel,
    envelope.conversationId,
    turn,
  ].join(':');
}

const addendumDeliveryKey = (p, envelope, turn) =>
  deliveryKey('reflection_addendum', p, envelope, turn);

// Only into the person's own Open WebUI chat, with the identity the plugin checks.
function deliverable(service, envelope) {
  return (
    chatDeliveryEnabled() &&
    envelope.channel === 'open-webui' &&
    Boolean(envelope.conversationId) &&
    Boolean(envelope.openWebuiOrgId) &&
    Boolean(envelope.openWebuiUserId || envelope.openWebuiUserEmail) &&
    Boolean(service.broker)
  );
}

// A text the case state holds for the next answer is delivered right away instead; only while no
// newer turn exists and the state still holds exactly this text.
async function deliverHeld(service, p, envelope, merged, { kind, text, turn }, logger) {
  const held = HELD[kind];
  if (!text || merged?.[held.text] !== text || merged.turn !== turn) return;
  if (!deliverable(service, envelope)) return;
  try {
    await service.broker.call('chat-deliveries.enqueue', {
      tenantId: p.tenantId,
      actorId: p.actorId,
      externalOrgId: envelope.openWebuiOrgId,
      ...(envelope.openWebuiUserId ? { externalUserId: envelope.openWebuiUserId } : {}),
      ...(envelope.openWebuiUserEmail ? { externalUserEmail: envelope.openWebuiUserEmail } : {}),
      conversationId: envelope.conversationId,
      kind,
      text: `${held.label} ${text}`,
      dedupKey: deliveryKey(kind, p, envelope, turn),
    });
  } catch (error) {
    logger?.warn?.(`Workbench ${held.key} delivery not queued: ${error.message}`);
  }
}

// An addendum about the last answer is delivered right away instead of with the next answer.
function deliverAddendum(service, p, envelope, merged, reflection, logger) {
  return deliverHeld(
    service,
    p,
    envelope,
    merged,
    { kind: 'reflection_addendum', text: reflection.addendum, turn: reflection.turn },
    logger
  );
}

// The chat received a held text (with its label): the case state no longer holds it for the next
// answer. A newer text stays.
function withoutDelivered(current, deliveredText) {
  for (const held of Object.values(HELD)) {
    const pending = current?.[held.text];
    if (pending && deliveredText === `${held.label} ${pending}`)
      return { ...current, [held.text]: '', [held.turn]: 0 };
  }
  return null;
}

// The next answer showed a held text itself: its delivery is withdrawn.
function withdrawHeldDeliveries(service, p, envelope, before, after) {
  if (!service.broker) return null;
  const withdrawn = Object.entries(HELD)
    .filter(([, held]) => before?.[held.text] && !after?.[held.text])
    .map(([kind, held]) =>
      service.broker
        .call('chat-deliveries.cancel', {
          tenantId: p.tenantId,
          dedupKey: deliveryKey(kind, p, envelope, before[held.turn]),
        })
        .catch(() => null)
    );
  return withdrawn.length ? Promise.all(withdrawn) : null;
}

// Delivered kinds without a held copy in the case state.
const PUSHED_ONLY = ['companion_result', 'routine_notice', 'routine_digest'];

module.exports = {
  COMPLETION_LABEL,
  DELIVERED_KINDS: [...Object.keys(HELD), ...PUSHED_ONLY],
  addendumDeliveryKey,
  chatDeliveryEnabled,
  deliverAddendum,
  deliverHeld,
  deliverable,
  deliveryKey,
  withdrawAddendumDelivery: withdrawHeldDeliveries,
  withdrawHeldDeliveries,
  withoutDelivered,
  withoutDeliveredAddendum: withoutDelivered,
};
