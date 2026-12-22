'use strict';

/**
 * Ed25519 signatures of registry skills (docs/skills/contract.md section 5.3).
 *
 * The signed message binds name, version, header hash and content hash:
 *   cet-skill-v1\n<name>\n<version>\n<headerHash>\n<contentHash>
 * Ed25519 signatures are deterministic, so the registry signs when it serves a version and the
 * same key always yields the same signature.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');

function signedMessage({ name, version, headerHash, contentHash }) {
  return Buffer.from(`cet-skill-v1\n${name}\n${version}\n${headerHash}\n${contentHash}`, 'utf8');
}

// Packages (docs/packages/contract.md) are signed with their own message prefix, so a skill
// signature can never be presented as a package signature or the other way round.
function signedPackageMessage({ id, version, contentHash }) {
  return Buffer.from(`cet-package-v1\n${id}\n${version}\n${contentHash}`, 'utf8');
}

function loadPrivateKey(pemOrPath) {
  const pem = String(pemOrPath || '').includes('-----BEGIN')
    ? pemOrPath
    : fs.readFileSync(pemOrPath, 'utf8');
  const key = crypto.createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Signing key must be Ed25519.');
  return key;
}

function sign(entry, privateKey) {
  return crypto.sign(null, signedMessage(entry), privateKey).toString('base64');
}

/**
 * @param {object} entry    name, version, headerHash, contentHash, keyId, signature
 * @param {object} publicKeys  keyId → PEM public key
 */
function verify(entry, publicKeys = {}) {
  const pem = publicKeys[entry.keyId];
  if (!pem || typeof entry.signature !== 'string') return false;
  try {
    const key = crypto.createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') return false;
    return crypto.verify(null, signedMessage(entry), key, Buffer.from(entry.signature, 'base64'));
  } catch {
    return false;
  }
}

function signPackage(entry, privateKey) {
  return crypto.sign(null, signedPackageMessage(entry), privateKey).toString('base64');
}

/** @param {object} entry id, version, contentHash, keyId, signature */
function verifyPackage(entry, publicKeys = {}) {
  const pem = publicKeys[entry.keyId];
  if (!pem || typeof entry.signature !== 'string') return false;
  try {
    const key = crypto.createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') return false;
    return crypto.verify(
      null,
      signedPackageMessage(entry),
      key,
      Buffer.from(entry.signature, 'base64')
    );
  } catch {
    return false;
  }
}

/** Parses SKILLS_REGISTRY_PUBLIC_KEYS: a JSON object keyId → PEM. */
function parsePublicKeys(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

module.exports = {
  loadPrivateKey,
  parsePublicKeys,
  sign,
  signPackage,
  signedMessage,
  signedPackageMessage,
  verify,
  verifyPackage,
};
