'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ALGORITHM = 'aes-256-gcm';
const AAD = Buffer.from('fortnite-pirate-shop-bot:secrets:v1', 'utf8');

class SecretsError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'SecretsError';
  }
}

function assertRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new SecretsError('The Epic account record is not valid. Run /login again.');
  }

  for (const key of ['accountId', 'deviceId', 'secret', 'clientId']) {
    if (typeof record[key] !== 'string' || record[key].length === 0) {
      throw new SecretsError(`The Epic account record is missing "${key}". Run /login again.`);
    }
  }

  if (
    record.clientSecret !== undefined &&
    (typeof record.clientSecret !== 'string' || record.clientSecret.length === 0)
  ) {
    throw new SecretsError(
      'The Epic account record contains an invalid clientSecret. Run /login again.'
    );
  }

  if (!/^[0-9a-f]{32}$/i.test(record.accountId)) {
    throw new SecretsError(
      'The Epic account record contains an invalid accountId. Run /login again.'
    );
  }
}

class SecretsStore {
  constructor(filePath, key) {
    if (!Buffer.isBuffer(key) || key.length !== 32) {
      throw new SecretsError('Encryption key must be 32 bytes.');
    }
    this.filePath = filePath;
    this.key = key;
  }

  exists() {
    return fs.existsSync(this.filePath);
  }

  load() {
    if (!this.exists()) return null;

    let envelope;
    try {
      envelope = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch {
      throw new SecretsError(
        'data/secrets.json is not valid JSON. Delete the file and run /login again.'
      );
    }

    if (!envelope || envelope.v !== 1 || envelope.alg !== ALGORITHM) {
      throw new SecretsError(
        'data/secrets.json has an unsupported format. Delete the file and run /login again.'
      );
    }

    let iv;
    let tag;
    let ciphertext;
    try {
      iv = Buffer.from(envelope.iv, 'base64');
      tag = Buffer.from(envelope.tag, 'base64');
      ciphertext = Buffer.from(envelope.data, 'base64');
    } catch {
      throw new SecretsError('data/secrets.json is corrupted. Run /login again.');
    }

    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
      throw new SecretsError('data/secrets.json is corrupted. Run /login again.');
    }

    let record;
    try {
      const decipher = crypto.createDecipheriv(ALGORITHM, this.key, iv);
      decipher.setAAD(AAD);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      record = JSON.parse(plaintext.toString('utf8'));
    } catch {
      throw new SecretsError(
        'Could not decrypt data/secrets.json. MASTER_KEY changed or the file is corrupted. ' +
          'Restore the original MASTER_KEY, or delete the file and run /login again.'
      );
    }

    assertRecord(record);
    return record;
  }

  save(record) {
    assertRecord(record);

    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(ALGORITHM, this.key, iv);
    cipher.setAAD(AAD);
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(record), 'utf8'),
      cipher.final()
    ]);
    const tag = cipher.getAuthTag();

    const envelope = {
      v: 1,
      alg: ALGORITHM,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: ciphertext.toString('base64'),
      updatedAt: new Date().toISOString()
    };

    const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(envelope, null, 2), { mode: 0o600 });
    try {
      fs.chmodSync(tempPath, 0o600);
    } catch {
      // Windows may not support POSIX modes.
    }

    try {
      fs.renameSync(tempPath, this.filePath);
    } catch (err) {
      if (process.platform === 'win32') {
        fs.rmSync(this.filePath, { force: true });
        fs.renameSync(tempPath, this.filePath);
      } else {
        throw err;
      }
    }

    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      // Ignore on platforms without POSIX permissions.
    }
  }

  delete() {
    fs.rmSync(this.filePath, { force: true });
  }
}

module.exports = { SecretsStore, SecretsError, assertRecord };
