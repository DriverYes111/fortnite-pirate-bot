'use strict';

// Cloud bootstrap for hosts with an ephemeral filesystem (Render, etc.).
// The whole .env and the encrypted Epic device auth are supplied as
// base64-encoded environment variables, so no secret files are committed.

const fs = require('node:fs');

function decode(value) {
  return Buffer.from(value, 'base64').toString('utf8');
}

function parseEnv(text) {
  const parsed = {};

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;

    const key = trimmed.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    parsed[key] = value;
  }

  return parsed;
}

function loadEnvFromBase64() {
  const raw = process.env.BOT_ENV_B64;
  if (!raw) return false;

  const values = parseEnv(decode(raw));
  for (const [key, value] of Object.entries(values)) {
    // Real environment variables (Render dashboard) win over the bundle.
    if (process.env[key] === undefined) process.env[key] = value;
  }

  return true;
}

function materializeSecrets(dataDir, secretsFile) {
  const raw = process.env.EPIC_SECRETS_B64;
  if (!raw) return false;

  fs.mkdirSync(dataDir, { recursive: true });
  if (fs.existsSync(secretsFile)) return false;

  fs.writeFileSync(secretsFile, decode(raw), { mode: 0o600 });
  return true;
}

module.exports = { loadEnvFromBase64, materializeSecrets, parseEnv };
