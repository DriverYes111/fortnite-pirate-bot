'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { assertRecord, SecretsError } = require('./secrets');

const ALGORITHM = 'aes-256-gcm';
const AAD = Buffer.from('fortnite-pirate-shop-bot:vault:v2', 'utf8');
const KEY_PREFIX = 'fpsb_';
const MESSAGE_PREFIX = 'FPSB-VAULT v1';
const MAX_MESSAGE_LENGTH = 1900;

class VaultError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'VaultError';
  }
}

function generateKey() {
  return crypto.randomBytes(32);
}

function encodeKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new VaultError('Recovery key must be exactly 32 bytes.');
  }
  return `${KEY_PREFIX}${key.toString('base64url')}`;
}

function parseKey(input) {
  const text = String(input || '')
    .trim()
    .replace(/\s+/g, '');

  if (!text) {
    throw new VaultError('Enter your recovery key. Run /login again if you lost it.');
  }

  let key;
  try {
    if (text.startsWith(KEY_PREFIX)) {
      key = Buffer.from(text.slice(KEY_PREFIX.length), 'base64url');
    } else if (/^[0-9a-fA-F]{64}$/.test(text)) {
      key = Buffer.from(text, 'hex');
    } else {
      key = Buffer.from(text, 'base64url');
    }
  } catch {
    throw new VaultError('That recovery key is not valid.');
  }

  if (key.length !== 32) {
    throw new VaultError(
      'That recovery key is not valid. It must be the 32-byte key shown once by /login.'
    );
  }

  return key;
}

function deriveOwnerKey(masterKey) {
  if (!Buffer.isBuffer(masterKey) || masterKey.length !== 32) {
    throw new VaultError('MASTER_KEY must be 32 bytes to derive the owner vault key.');
  }
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      masterKey,
      Buffer.from('fpsb-owner-vault', 'utf8'),
      Buffer.from('vault-key-v2', 'utf8'),
      32
    )
  );
}

function encryptRecord(record, key) {
  assertRecord(record);
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new VaultError('Encryption key must be 32 bytes.');
  }

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(AAD);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(record), 'utf8'),
    cipher.final()
  ]);
  const tag = cipher.getAuthTag();

  return {
    v: 2,
    alg: ALGORITHM,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: ciphertext.toString('base64'),
    updatedAt: new Date().toISOString()
  };
}

function decryptEnvelope(envelope, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new VaultError('Encryption key must be 32 bytes.');
  }
  if (!envelope || envelope.v !== 2 || envelope.alg !== ALGORITHM) {
    throw new VaultError('The encrypted vault has an unsupported format.');
  }

  let iv;
  let tag;
  let ciphertext;
  try {
    iv = Buffer.from(envelope.iv, 'base64');
    tag = Buffer.from(envelope.tag, 'base64');
    ciphertext = Buffer.from(envelope.data, 'base64');
  } catch {
    throw new VaultError('The encrypted vault is corrupted.');
  }

  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new VaultError('The encrypted vault is corrupted.');
  }

  let record;
  try {
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    record = JSON.parse(plaintext.toString('utf8'));
  } catch {
    throw new VaultError(
      'Wrong recovery key, or the encrypted vault is corrupted. The account stays locked.'
    );
  }

  try {
    assertRecord(record);
  } catch (err) {
    if (err instanceof SecretsError) throw new VaultError(err.message, { cause: err });
    throw err;
  }

  return record;
}

function readEnvelope(filePath) {
  if (!fs.existsSync(filePath)) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    throw new VaultError('The encrypted vault is not valid JSON.');
  }
  if (!parsed || parsed.v !== 2 || parsed.alg !== ALGORITHM) {
    throw new VaultError('The encrypted vault has an unsupported format.');
  }
  return parsed;
}

function writeEnvelope(filePath, envelope) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });

  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(envelope, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(tempPath, 0o600);
  } catch {
    // Windows may not support POSIX modes.
  }

  try {
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    if (process.platform === 'win32') {
      fs.rmSync(filePath, { force: true });
      fs.renameSync(tempPath, filePath);
    } else {
      throw err;
    }
  }

  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on platforms without POSIX permissions.
  }
}

function vaultMessageContent(discordId, envelope) {
  const payload = Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64');
  const content =
    `${MESSAGE_PREFIX} ${discordId} ${payload}\n` +
    `Encrypted Epic credential backup for <@${discordId}>. Do not delete this message. ` +
    'The bot restores your linked account from it after a restart. It cannot be read without your recovery key.';

  if (content.length > MAX_MESSAGE_LENGTH) {
    throw new VaultError('The encrypted vault is too large for a Discord backup message.');
  }
  return content;
}

function parseVaultMessage(content, discordId) {
  const text = String(content || '');
  const match = text.match(/^FPSB-VAULT v1 (\d{5,25}) ([A-Za-z0-9+/=]+)/);
  if (!match) return null;
  if (String(discordId) !== match[1]) return null;

  try {
    const envelope = JSON.parse(Buffer.from(match[2], 'base64').toString('utf8'));
    if (!envelope || envelope.v !== 2 || envelope.alg !== ALGORITHM) return null;
    return envelope;
  } catch {
    return null;
  }
}

class UserVault {
  constructor({ filePath, discordId, key = null, onPersist = null, onDelete = null }) {
    this.filePath = filePath;
    this.discordId = String(discordId);
    this.key = key;
    this.cached = null;
    this.onPersist = onPersist;
    this.onDelete = onDelete;
    this.pending = null;
    this.pendingError = null;
  }

  exists() {
    return fs.existsSync(this.filePath);
  }

  isUnlocked() {
    return Boolean(this.key);
  }

  unlock(key) {
    if (!Buffer.isBuffer(key) || key.length !== 32) {
      throw new VaultError('Encryption key must be 32 bytes.');
    }
    this.key = key;
    this.cached = null;
  }

  lock() {
    this.key = null;
    this.cached = null;
  }

  getEnvelope() {
    return readEnvelope(this.filePath);
  }

  setEnvelope(envelope) {
    writeEnvelope(this.filePath, envelope);
    this.cached = null;
  }

  load() {
    if (!this.exists()) return null;
    if (!this.key) {
      throw new VaultError('This Epic vault is locked. Run /unlock with your recovery key.');
    }
    if (this.cached) return this.cached;

    const envelope = readEnvelope(this.filePath);
    const record = decryptEnvelope(envelope, this.key);
    this.cached = record;
    return record;
  }

  save(record) {
    if (!this.key) {
      throw new VaultError('This Epic vault is locked. Run /unlock with your recovery key.');
    }
    const envelope = encryptRecord(record, this.key);
    writeEnvelope(this.filePath, envelope);
    this.cached = record;

    if (typeof this.onPersist === 'function') {
      this.pendingError = null;
      this.pending = Promise.resolve()
        .then(() => this.onPersist(envelope))
        .then(() => {
          this.pendingError = null;
        })
        .catch((err) => {
          // Keep the local copy; the caller can retry the DM backup later.
          this.pendingError = err;
        });
    }

    return envelope;
  }

  async flush() {
    if (this.pending) await this.pending;
    if (this.pendingError) throw this.pendingError;
  }

  async delete() {
    fs.rmSync(this.filePath, { force: true });
    this.cached = null;
    this.key = null;

    if (typeof this.onDelete === 'function') {
      this.pendingError = null;
      this.pending = Promise.resolve()
        .then(() => this.onDelete())
        .catch((err) => {
          this.pendingError = err;
        });
    }

    await this.flush();
  }
}

module.exports = {
  VaultError,
  UserVault,
  generateKey,
  encodeKey,
  parseKey,
  deriveOwnerKey,
  encryptRecord,
  decryptEnvelope,
  readEnvelope,
  writeEnvelope,
  vaultMessageContent,
  parseVaultMessage
};
