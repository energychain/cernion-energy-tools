'use strict';

// Sealing a small JSON secret at rest with AES-256-GCM: the envelope ({ alg, iv, tag, ciphertext,
// keyRef }) goes into a document, the key material comes from the environment and is only named
// (keyRef), never stored. Shared by the workbench mail secret store and the companion vault.

const crypto = require('crypto');

const ALGORITHM = 'aes-256-gcm';

function deriveKey(keyMaterial) {
  return crypto.createHash('sha256').update(String(keyMaterial)).digest();
}

/** Seals a JSON-serialisable value. `keyRef` names the environment variable of the key. */
function sealSecret(value, { keyMaterial, keyRef }) {
  const payload = Buffer.from(JSON.stringify(value), 'utf8');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, deriveKey(keyMaterial), iv);
  const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: ALGORITHM,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    keyRef,
  };
}

/**
 * Opens a sealed value. Throws on an unknown envelope, a wrong key or a changed ciphertext (the
 * GCM tag does not match): no plaintext ever comes out of a failed open.
 */
function openSecret(sealed, { keyMaterial }) {
  if (!isSealed(sealed)) throw new Error('unsupported_sealed_secret');
  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    deriveKey(keyMaterial),
    Buffer.from(sealed.iv, 'base64')
  );
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(sealed.ciphertext, 'base64')),
    decipher.final(),
  ]);
  return JSON.parse(plaintext.toString('utf8'));
}

function isSealed(sealed) {
  return Boolean(
    sealed && sealed.alg === ALGORITHM && sealed.ciphertext && sealed.iv && sealed.tag
  );
}

module.exports = { ALGORITHM, sealSecret, openSecret, isSealed };
