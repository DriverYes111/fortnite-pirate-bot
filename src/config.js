'use strict';

const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

require('dotenv').config({ path: path.join(ROOT, '.env') });

function readString(name, fallback = undefined) {
  const value = process.env[name];
  if (value === undefined || value === '') return fallback;
  return value;
}

function requireString(name) {
  const value = readString(name);
  if (!value) {
    throw new Error(
      `Missing required environment variable ${name}. ` +
        'Copy .env.example to .env and fill it in (run "npm run keygen" for MASTER_KEY).'
    );
  }
  return value;
}

function readInt(name, fallback, { min, max } = {}) {
  const raw = readString(name);
  if (raw === undefined) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value)) throw new Error(`${name} must be an integer.`);
  if (min !== undefined && value < min) throw new Error(`${name} must be >= ${min}.`);
  if (max !== undefined && value > max) throw new Error(`${name} must be <= ${max}.`);
  return value;
}

function readBool(name, fallback) {
  const raw = readString(name);
  if (raw === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

function readList(name) {
  const raw = readString(name);
  if (raw === undefined) return [];
  return raw
    .split(/[\s,]+/)
    .map((value) => value.trim())
    .filter(Boolean);
}

function parseMasterKey(raw) {
  if (!raw) {
    throw new Error('MASTER_KEY is not set. Run "npm run keygen" and put the result in .env.');
  }

  let key;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    key = Buffer.from(raw, 'hex');
  } else {
    key = Buffer.from(raw, 'base64');
  }

  if (key.length !== 32) {
    throw new Error('MASTER_KEY must be exactly 32 bytes (base64) or 64 hex characters.');
  }
  return key;
}

function resolveDataDir(raw) {
  if (!raw) return path.join(ROOT, 'data');
  return path.isAbsolute(raw) ? raw : path.resolve(ROOT, raw);
}

const ownerDiscordId = requireString('OWNER_DISCORD_ID');
const discordClientId = requireString('DISCORD_CLIENT_ID');

for (const [name, value] of [
  ['OWNER_DISCORD_ID', ownerDiscordId],
  ['DISCORD_CLIENT_ID', discordClientId]
]) {
  if (!/^\d{5,25}$/.test(value)) {
    throw new Error(`${name} does not look like a Discord ID (expected digits only).`);
  }
}

const discordGuildId = readString('DISCORD_GUILD_ID');
const summaryChannelId = readString('SUMMARY_CHANNEL_ID');
for (const [name, value] of [
  ['DISCORD_GUILD_ID', discordGuildId],
  ['SUMMARY_CHANNEL_ID', summaryChannelId]
]) {
  if (value && !/^\d{5,25}$/.test(value)) {
    throw new Error(`${name} does not look like a Discord ID (expected digits only).`);
  }
}

// The owner is always allowed. AUTHORIZED_DISCORD_IDS is the allowlist-only
// fallback used when ALLOW_GUILD_MEMBERS is false or DISCORD_GUILD_ID is unset.
const authorizedIds = [
  ...new Set([ownerDiscordId, ...readList('AUTHORIZED_DISCORD_IDS')])
];
for (const id of authorizedIds) {
  if (!/^\d{5,25}$/.test(id)) {
    throw new Error(
      'AUTHORIZED_DISCORD_IDS contains an invalid Discord ID (expected digits only).'
    );
  }
}

const claimDelayMinMs = readInt('CLAIM_DELAY_MIN_MS', 1500, { min: 0, max: 60000 });
const claimDelayMaxMs = readInt('CLAIM_DELAY_MAX_MS', 2000, { min: 0, max: 60000 });
if (claimDelayMaxMs < claimDelayMinMs) {
  throw new Error('CLAIM_DELAY_MAX_MS must be greater than or equal to CLAIM_DELAY_MIN_MS.');
}

const dataDir = resolveDataDir(readString('DATA_DIR'));

module.exports = {
  rootDir: ROOT,
  dataDir,
  secretsFile: path.join(dataDir, 'secrets.json'),
  masterKey: parseMasterKey(readString('MASTER_KEY')),

  discord: {
    token: requireString('DISCORD_TOKEN'),
    clientId: discordClientId,
    ownerId: ownerDiscordId,
    authorizedIds,
    guildId: discordGuildId || null,
    // When the bot is registered in one server, let any member of that server
    // link their own Epic account. Without a guild ID this stays false so the
    // bot cannot accidentally open up to every server it is invited to.
    allowGuildMembers: Boolean(discordGuildId) && readBool('ALLOW_GUILD_MEMBERS', true),
    summaryChannelId: summaryChannelId || null
  },

  epic: {
    clientId: readString('EPIC_CLIENT_ID', 'ec684b8c687f479fadea3cb2ad83f5c6'),
    clientSecret: readString('EPIC_CLIENT_SECRET', 'e1f31c211f28413186262d37a13fc84d'),
    // The PC client can no longer create device auths. Epic's Android client
    // has the account:public:account:deviceAuths permission, so the auth code
    // token is exchanged to this client before the device auth is created.
    deviceAuthClientId: readString(
      'EPIC_DEVICE_AUTH_CLIENT_ID',
      '3f69e56c7649492c8cc29f1af08a8a12'
    ),
    deviceAuthClientSecret: readString(
      'EPIC_DEVICE_AUTH_CLIENT_SECRET',
      'b51ee9cb12234f50a69efa67ef53812e'
    ),
    accountBase: readString('EPIC_ACCOUNT_BASE', 'https://account-public-service-prod.ol.epicgames.com').replace(/\/+$/, ''),
    mcpBase: readString(
      'EPIC_MCP_BASE',
      'https://fngw-mcp-gc-livefn.ol.epicgames.com/fortnite/api/game/v2/profile'
    ).replace(/\/+$/, ''),
    storefrontUrl: readString(
      'EPIC_STOREFRONT_URL',
      'https://fngw-mcp-gc-livefn.ol.epicgames.com/fortnite/api/storefront/v2/catalog'
    ),
    userAgent: readString('EPIC_USER_AGENT', 'PirateShopBot/1.0 (self-hosted)'),
    timeoutMs: readInt('EPIC_HTTP_TIMEOUT_MS', 20000, { min: 1000, max: 120000 }),
    authRedirectUrl: 'https://www.epicgames.com/id/api/redirect',
    logoutUrl: 'https://www.epicgames.com/id/logout'
  },

  claim: {
    autoClaimEnabled: readBool('AUTO_CLAIM_ENABLED', true),
    dryRun: readBool('DRY_RUN', false),
    delayMinMs: claimDelayMinMs,
    delayMaxMs: claimDelayMaxMs,
    shopSettleSeconds: readInt('SHOP_SETTLE_SECONDS', 0, { min: 0, max: 600 }),
    // Every 10 minutes, one minute after the hour. The one-minute offset gives
    // Epic time to publish a refreshed shop.
    cronSchedule: readString('CRON_SCHEDULE', '1,11,21,31,41,51 * * * *'),
    timezone: 'UTC',
    intervalMinutes: readInt('CLAIM_INTERVAL_MINUTES', 10, { min: 1, max: 60 }),
    accountGapMs: readInt('CLAIM_ACCOUNT_GAP_MS', 5000, { min: 0, max: 60000 }),
    startupClaimDelayMs: readInt('STARTUP_CLAIM_DELAY_MS', 15000, {
      min: 0,
      max: 600000
    }),
    lockedReminderHours: readInt('LOCKED_REMINDER_HOURS', 6, { min: 1, max: 168 }),
    dailyDigest: readBool('DAILY_DIGEST', true),
    vbucksBalanceGuard: readBool('VBUCKS_BALANCE_GUARD', true)
  },

  port: readInt('PORT', 3000, { min: 1, max: 65535 }),
  logLevel: (readString('LOG_LEVEL', 'info') || 'info').toLowerCase()
};
