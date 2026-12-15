'use strict';

// Offline smoke test. No Epic or Discord network calls are made.
// Run with: npm test

const assert = require('node:assert');
const crypto = require('node:crypto');
const { Collection } = require('discord.js');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.MASTER_KEY = crypto.randomBytes(32).toString('base64');
process.env.DISCORD_TOKEN = 'test-token';
process.env.DISCORD_CLIENT_ID = '123456789012345678';
process.env.OWNER_DISCORD_ID = '123456789012345678';
process.env.LOG_LEVEL = 'error';

const SRC = path.join(__dirname, '..', 'src');
const { SecretsStore } = require(path.join(SRC, 'secrets'));
const {
  buildInventory,
  detectPirateStatus,
  getMtxPrice,
  isDynamicBundlePriced,
  isCosmeticTemplate,
  sortForClaiming
} = require(path.join(SRC, 'epic', 'catalog'));
const {
  claimOffer,
  PurchaseResultError,
  classifyEpicError
} = require(path.join(SRC, 'epic', 'purchase'));
const { ClaimRunner } = require(path.join(SRC, 'claim', 'runner'));
const { extractAuthorizationCode } = require(path.join(SRC, 'epic', 'auth'));
const {
  buildShopCheckEmbed,
  buildProgressEmbed,
  buildSummaryPayload,
  buildLoginEmbed
} = require(path.join(SRC, 'discord', 'embeds'));
const { createWebServer } = require(path.join(SRC, 'web', 'server'));
const {
  generateKey,
  encodeKey,
  parseKey,
  deriveOwnerKey,
  encryptRecord,
  decryptEnvelope,
  vaultMessageContent,
  parseVaultMessage
} = require(path.join(SRC, 'vault'));
const { AccountManager } = require(path.join(SRC, 'accounts'));
const { startClaimScheduler, nextScheduledMinute } = require(path.join(SRC, 'claim', 'scheduler'));
const { commandData } = require(path.join(SRC, 'discord', 'commands'));

function testSecrets() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pirate-bot-test-'));
  const file = path.join(dir, 'secrets.json');
  const key = crypto.randomBytes(32);
  const store = new SecretsStore(file, key);
  const record = {
    accountId: 'a'.repeat(32),
    deviceId: 'b'.repeat(32),
    secret: 'c'.repeat(32),
    clientId: 'ec684b8c687f479fadea3cb2ad83f5c6',
    displayName: 'Test Account',
    linkedAt: new Date().toISOString()
  };

  assert.strictEqual(store.exists(), false);
  assert.strictEqual(store.load(), null);
  store.save(record);
  assert.deepStrictEqual(store.load(), record);
  assert.throws(() => new SecretsStore(file, crypto.randomBytes(32)).load());
  store.delete();
  assert.strictEqual(store.exists(), false);

  fs.rmSync(dir, { recursive: true, force: true });
}

function testVault() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pirate-vault-test-'));
  const file = path.join(dir, 'accounts', '123456789012345678.json');
  const key = generateKey();
  const record = {
    accountId: 'a'.repeat(32),
    deviceId: 'b'.repeat(32),
    secret: 'c'.repeat(32),
    clientId: 'ec684b8c687f479fadea3cb2ad83f5c6',
    displayName: 'Vault Test',
    linkedAt: new Date().toISOString()
  };

  assert.strictEqual(parseKey(encodeKey(key)).length, 32);
  assert.strictEqual(parseKey(key.toString('hex')).length, 32);
  assert.throws(() => parseKey('not-a-key'));

  const envelope = encryptRecord(record, key);
  assert.deepStrictEqual(decryptEnvelope(envelope, key), record);
  assert.throws(() => decryptEnvelope(envelope, generateKey()));

  const { UserVault } = require(path.join(SRC, 'vault'));
  const vault = new UserVault({ filePath: file, discordId: '123456789012345678', key });
  vault.save(record);
  assert.deepStrictEqual(vault.load(), record);

  const message = vaultMessageContent('123456789012345678', envelope);
  assert.strictEqual(parseVaultMessage(message, '123456789012345678').v, 2);
  assert.strictEqual(parseVaultMessage(message, '999999999999999999'), null);

  vault.lock();
  assert.throws(() => vault.load());
  assert.throws(() => vault.save(record));
  vault.unlock(key);
  assert.deepStrictEqual(vault.load(), record);

  fs.rmSync(dir, { recursive: true, force: true });
}

async function testAccounts() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pirate-accounts-test-'));
  const masterKey = crypto.randomBytes(32);
  const ownerId = '111111111111111111';
  const otherId = '222222222222222222';
  const config = {
    dataDir: dir,
    secretsFile: path.join(dir, 'secrets.json'),
    masterKey,
    discord: { ownerId, authorizedIds: [ownerId, otherId] },
    claim: { lockedReminderHours: 6 }
  };
  const record = {
    accountId: 'a'.repeat(32),
    deviceId: 'b'.repeat(32),
    secret: 'c'.repeat(32),
    clientId: 'ec684b8c687f479fadea3cb2ad83f5c6',
    displayName: 'Legacy Owner',
    linkedAt: new Date().toISOString()
  };

  // Simulate the existing single-account install: migrate it into the owner
  // vault without an Epic or Discord network call.
  const legacy = new SecretsStore(config.secretsFile, masterKey);
  legacy.save(record);

  const accounts = new AccountManager({
    client: { isReady: () => false },
    config,
    state: {}
  });

  assert.strictEqual(accounts.isAuthorized(ownerId), true);
  assert.strictEqual(accounts.isAuthorized(otherId), true);
  assert.strictEqual(accounts.isAuthorized('333333333333333333'), false);

  await accounts.initializeLocal();
  assert.strictEqual(accounts.isLinked(ownerId), true);
  assert.strictEqual(accounts.isLinked(otherId), false);
  assert.strictEqual(accounts.isUnlocked(ownerId), true);
  assert.strictEqual(accounts.getAccountSummary(ownerId).displayName, 'Legacy Owner');
  assert.strictEqual(accounts.usesMasterKey(ownerId), true);
  assert.strictEqual(accounts.usesMasterKey(otherId), false);

  accounts.lock(ownerId);
  assert.strictEqual(accounts.isUnlocked(ownerId), false);
  assert.strictEqual(accounts.usesMasterKey(ownerId), false);
  assert.strictEqual(accounts.getAccountSummary(ownerId).displayName, null);
  await assert.rejects(() => accounts.unlock(ownerId, encodeKey(generateKey())));

  const result = await accounts.unlock(ownerId, encodeKey(deriveOwnerKey(masterKey)));
  assert.strictEqual(result.summary.displayName, 'Legacy Owner');
  assert.strictEqual(accounts.isUnlocked(ownerId), true);
  assert.strictEqual(accounts.usesMasterKey(ownerId), true);

  accounts.lock(ownerId);
  await accounts.deleteLocked(ownerId);
  assert.strictEqual(accounts.isLinked(ownerId), false);

  fs.rmSync(dir, { recursive: true, force: true });
}

function testGuildMembershipAccess() {
  return (async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pirate-guild-test-'));
    const ownerId = '111111111111111111';
    const legacyId = '222222222222222222';
    const memberId = '444444444444444444';
    const outsiderId = '555555555555555555';
    const guildId = '999999999999999999';
    const fetched = [];
    const guild = {
      id: guildId,
      members: {
        fetch: async (id) => {
          fetched.push(id);
          if (id === memberId || id === ownerId) return { id };
          const err = new Error('Unknown Member');
          err.code = 10007;
          throw err;
        }
      }
    };
    const client = {
      isReady: () => true,
      guilds: { cache: new Map([[guildId, guild]]) },
      users: {
        fetch: async () => {
          const err = new Error('Unknown User');
          err.code = 10013;
          throw err;
        }
      }
    };
    const baseConfig = {
      dataDir: dir,
      secretsFile: path.join(dir, 'secrets.json'),
      masterKey: crypto.randomBytes(32),
      discord: {
        ownerId,
        authorizedIds: [ownerId, legacyId],
        guildId,
        allowGuildMembers: true
      },
      claim: { lockedReminderHours: 6 }
    };

    const accounts = new AccountManager({ client, config: baseConfig, state: {} });

    // Any member of the configured server is accepted and gets a personal entry.
    assert.strictEqual(await accounts.canUse(memberId), true);
    assert.strictEqual(accounts.entries.has(memberId), true);
    assert.ok(accounts.entry(memberId).filePath.includes(memberId));
    assert.notStrictEqual(accounts.entry(memberId).vault, accounts.entry(ownerId).vault);
    assert.strictEqual(accounts.isLinked(memberId), false);

    // Membership is cached, so repeated commands do not hammer Discord.
    assert.strictEqual(await accounts.canUse(memberId), true);
    assert.deepStrictEqual(fetched, [memberId]);

    // Outsiders are rejected and no entry or vault is created for them.
    assert.strictEqual(await accounts.canUse(outsiderId), false);
    assert.strictEqual(accounts.entries.has(outsiderId), false);

    // The old ID allowlist no longer bypasses guild membership in server mode.
    assert.strictEqual(await accounts.canUse(legacyId), false);
    assert.strictEqual(accounts.entries.has(legacyId), false);

    // The owner is always allowed without a guild lookup.
    assert.strictEqual(await accounts.canUse(ownerId), true);
    assert.deepStrictEqual(fetched, [memberId, outsiderId, legacyId]);

    // With guild access disabled, existing allowlisted IDs work again.
    const closed = new AccountManager({
      client,
      config: {
        ...baseConfig,
        discord: { ...baseConfig.discord, allowGuildMembers: false }
      },
      state: {}
    });
    assert.strictEqual(await closed.canUse(memberId), false);
    assert.strictEqual(await closed.canUse(ownerId), true);
    assert.strictEqual(await closed.canUse(legacyId), true);
    assert.strictEqual(closed.entries.has(memberId), false);
    assert.strictEqual(closed.entries.has(legacyId), true);

    // Removing someone from the server stops automatic claims on the next cycle.
    assert.strictEqual(await accounts._isAllowedNow(memberId), true);
    assert.strictEqual(await accounts._isAllowedNow(legacyId), false);
    assert.strictEqual(await accounts._isAllowedNow(ownerId), true);

    fs.rmSync(dir, { recursive: true, force: true });
  })();
}

function testDailyDigestDecision() {
  const manager = Object.create(AccountManager.prototype);
  manager.config = { claim: { dailyDigest: true } };
  const entry = {
    lastDigestDate: null,
    lastFailureSignature: null,
    lastFailureNoticeAt: 0,
    lastErrorNoticeAt: 0
  };
  const silent = { status: 'nothing_to_claim', claimed: [], failed: [] };

  // The digest date is not consumed until a delivery actually succeeds.
  assert.strictEqual(manager._shouldNotify(entry, silent, false), 'digest');
  assert.strictEqual(entry.lastDigestDate, null);
  entry.lastDigestDate = manager._todayUtc();
  assert.strictEqual(manager._shouldNotify(entry, silent, false), false);

  const failure = {
    status: 'partial',
    claimed: [],
    failed: [{ offerId: 'bad-offer' }]
  };
  assert.strictEqual(manager._shouldNotify(entry, failure, false), 'direct');
  assert.strictEqual(manager._shouldNotify(entry, failure, false), false);
  assert.strictEqual(manager._shouldNotify(entry, failure, true), 'direct');
}

async function testAccountCycleBusyRetry() {
  const config = {
    dataDir: os.tmpdir(),
    masterKey: crypto.randomBytes(32),
    discord: { ownerId: '1', authorizedIds: ['1'] },
    claim: { accountGapMs: 0, intervalMinutes: 10 }
  };
  const accounts = new AccountManager({ client: {}, config, state: {} });
  const entry = {
    discordId: '1',
    linked: true,
    unlocked: true,
    claimRunner: { isRunning: () => false }
  };
  accounts.entries = new Map([['1', entry]]);

  const sources = [];
  accounts._runForEntry = async (target, { source }) => {
    sources.push(source);
    if (sources.length === 1) {
      // Simulates an immediate /login check still holding the account.
      return { discordId: target.discordId, skipped: 'busy' };
    }
    return {
      discordId: target.discordId,
      summary: { claimed: [], failed: [] }
    };
  };

  const result = await accounts._runClaimCycle({ source: 'cron10', force: false });
  assert.deepStrictEqual(sources, ['cron10', 'cron10-retry']);
  assert.strictEqual(result.summaries.length, 1);
  assert.strictEqual(result.summaries[0].skipped, undefined);
}

async function testSchedulerCatchUp() {
  assert.strictEqual(
    nextScheduledMinute(
      '1,11,21,31,41,51 * * * *',
      new Date('2026-12-13T20:35:31.775Z')
    ).toISOString(),
    '2026-12-13T20:41:00.000Z'
  );
  assert.strictEqual(
    nextScheduledMinute('1,11,21,31,41,51 * * * *', new Date('2026-12-13T20:41:00.000Z'))
      .toISOString(),
    '2026-12-13T20:51:00.000Z'
  );
  assert.strictEqual(nextScheduledMinute('*/10 * * * *'), null);

  const calls = [];
  let busy = true;
  const accounts = {
    runClaimCycle: async ({ source }) => {
      calls.push(source);
      if (busy) {
        busy = false;
        return { skipped: true, reason: 'cycle_running' };
      }
      return { summaries: [] };
    },
    waitForIdle: async () => true
  };
  const config = {
    claim: {
      autoClaimEnabled: true,
      intervalMinutes: 10,
      cronSchedule: '0 0 1 1 *',
      timezone: 'UTC'
    }
  };
  const state = {};

  const scheduler = startClaimScheduler({ accounts, config, state });
  const result = await scheduler.runNow('cron10');
  await scheduler.waitForDeferred();
  scheduler.task.stop();

  assert.deepStrictEqual(calls, ['cron10', 'cron10-catchup']);
  assert.strictEqual(result.queued, true);
  assert.strictEqual(state.lastCronStatus, 'finished');
}

async function testDiscordRestore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pirate-restore-test-'));
  const masterKey = crypto.randomBytes(32);
  const ownerId = '444444444444444444';
  const config = {
    dataDir: dir,
    secretsFile: path.join(dir, 'secrets.json'),
    masterKey,
    discord: { ownerId, authorizedIds: [ownerId] },
    claim: { lockedReminderHours: 6 }
  };
  const ownerKey = deriveOwnerKey(masterKey);
  const stale = {
    accountId: 'a'.repeat(32),
    deviceId: 'b'.repeat(32),
    secret: 'c'.repeat(32),
    clientId: 'ec684b8c687f479fadea3cb2ad83f5c6',
    displayName: 'Stale Local',
    linkedAt: new Date().toISOString()
  };
  const fresh = {
    ...stale,
    displayName: 'Fresh DM Backup',
    linkedAt: new Date().toISOString()
  };

  const { UserVault } = require(path.join(SRC, 'vault'));
  const local = new UserVault({
    filePath: path.join(dir, 'accounts', `${ownerId}.json`),
    discordId: ownerId,
    key: ownerKey
  });
  local.save(stale);

  const envelope = encryptRecord(fresh, ownerKey);
  const message = {
    id: '900000000000000001',
    content: vaultMessageContent(ownerId, envelope)
  };
  const dm = {
    messages: {
      fetch: async () => new Collection([[message.id, message]])
    }
  };
  const client = {
    isReady: () => true,
    users: {
      fetch: async () => ({ createDM: async () => dm })
    }
  };

  const accounts = new AccountManager({ client, config, state: {} });
  await accounts.initializeLocal();
  assert.strictEqual(accounts.getAccountSummary(ownerId).displayName, 'Stale Local');

  await accounts.restoreFromDiscord();
  assert.strictEqual(accounts.isUnlocked(ownerId), true);
  assert.strictEqual(accounts.getAccountSummary(ownerId).displayName, 'Fresh DM Backup');

  fs.rmSync(dir, { recursive: true, force: true });
}

async function testColdRestore() {
  // The state Render is in after EPIC_SECRETS_B64 is removed: empty disk, no
  // local vault, no legacy secrets file, only the encrypted DM backup.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pirate-cold-restore-test-'));
  const masterKey = crypto.randomBytes(32);
  const ownerId = '555555555555555555';
  const config = {
    dataDir: dir,
    secretsFile: path.join(dir, 'secrets.json'),
    masterKey,
    discord: { ownerId, authorizedIds: [ownerId] },
    claim: { lockedReminderHours: 6 }
  };
  const ownerKey = deriveOwnerKey(masterKey);
  const record = {
    accountId: 'd'.repeat(32),
    deviceId: 'e'.repeat(32),
    secret: 'f'.repeat(32),
    clientId: 'ec684b8c687f479fadea3cb2ad83f5c6',
    displayName: 'Cold Restore',
    linkedAt: new Date().toISOString()
  };

  const envelope = encryptRecord(record, ownerKey);
  const message = {
    id: '900000000000000002',
    content: vaultMessageContent(ownerId, envelope)
  };
  const dm = {
    messages: {
      fetch: async () => new Collection([[message.id, message]])
    }
  };
  const client = {
    isReady: () => true,
    users: {
      fetch: async () => ({ createDM: async () => dm })
    }
  };

  assert.strictEqual(fs.existsSync(config.secretsFile), false);

  const accounts = new AccountManager({ client, config, state: {} });
  await accounts.initializeLocal();
  assert.strictEqual(accounts.isUnlocked(ownerId), false);

  await accounts.restoreFromDiscord();
  assert.strictEqual(accounts.isUnlocked(ownerId), true);
  assert.strictEqual(accounts.getAccountSummary(ownerId).linked, true);
  assert.strictEqual(accounts.getAccountSummary(ownerId).displayName, 'Cold Restore');

  fs.rmSync(dir, { recursive: true, force: true });
}

async function testRestoreRetry() {
  // A transient Discord failure at startup must not leave the owner vault
  // missing until the next deploy. The restore retries before giving up.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pirate-restore-retry-test-'));
  const masterKey = crypto.randomBytes(32);
  const ownerId = '666666666666666666';
  const config = {
    dataDir: dir,
    secretsFile: path.join(dir, 'secrets.json'),
    masterKey,
    discord: { ownerId, authorizedIds: [ownerId] },
    claim: { lockedReminderHours: 6 }
  };
  const ownerKey = deriveOwnerKey(masterKey);
  const record = {
    accountId: 'a'.repeat(32),
    deviceId: 'b'.repeat(32),
    secret: 'c'.repeat(32),
    clientId: 'ec684b8c687f479fadea3cb2ad83f5c6',
    displayName: 'Retry Restore',
    linkedAt: new Date().toISOString()
  };
  const message = {
    id: '900000000000000003',
    content: vaultMessageContent(ownerId, encryptRecord(record, ownerKey))
  };
  const dm = {
    messages: {
      fetch: async () => new Collection([[message.id, message]])
    }
  };
  let fetches = 0;
  const client = {
    isReady: () => true,
    users: {
      fetch: async () => {
        fetches += 1;
        if (fetches < 3) throw new Error('temporary Discord failure');
        return { createDM: async () => dm };
      }
    }
  };

  const accounts = new AccountManager({ client, config, state: {} });
  accounts.restoreRetryDelaysMs = [0, 0];
  await accounts.initializeLocal();
  await accounts.restoreFromDiscord();

  assert.strictEqual(fetches, 3);
  assert.strictEqual(accounts.isUnlocked(ownerId), true);
  assert.strictEqual(accounts.getAccountSummary(ownerId).displayName, 'Retry Restore');
  assert.strictEqual(accounts.hasPendingRestores(), false);

  fs.rmSync(dir, { recursive: true, force: true });
}

async function testRestoreFailureIsTracked() {
  // After all retries fail, the manager must expose the pending restore so the
  // process can schedule another attempt instead of silently missing claims.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pirate-restore-fail-test-'));
  const masterKey = crypto.randomBytes(32);
  const ownerId = '888888888888888888';
  const config = {
    dataDir: dir,
    secretsFile: path.join(dir, 'secrets.json'),
    masterKey,
    discord: { ownerId, authorizedIds: [ownerId] },
    claim: { lockedReminderHours: 6 }
  };
  const accounts = new AccountManager({
    client: {
      isReady: () => true,
      users: {
        fetch: async () => {
          throw new Error('Discord unavailable');
        }
      }
    },
    config,
    state: {}
  });
  accounts.restoreRetryDelaysMs = [0, 0];

  await accounts.initializeLocal();
  await accounts.restoreFromDiscord();

  assert.strictEqual(accounts.hasPendingRestores(), true);
  assert.strictEqual(accounts.isLinked(ownerId), false);

  fs.rmSync(dir, { recursive: true, force: true });
}

async function testRestoreDoesNotClobberNewLogin() {
  // If a user links while a startup restore is waiting on Discord, the restore
  // must detect the newer vault and not overwrite it with the old DM backup.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pirate-restore-race-test-'));
  const masterKey = crypto.randomBytes(32);
  const ownerId = '777777777777777777';
  const config = {
    dataDir: dir,
    secretsFile: path.join(dir, 'secrets.json'),
    masterKey,
    discord: { ownerId, authorizedIds: [ownerId] },
    claim: { lockedReminderHours: 6 }
  };
  const ownerKey = deriveOwnerKey(masterKey);
  const record = {
    accountId: 'd'.repeat(32),
    deviceId: 'e'.repeat(32),
    secret: 'f'.repeat(32),
    clientId: 'ec684b8c687f479fadea3cb2ad83f5c6',
    displayName: 'Old Backup',
    linkedAt: new Date().toISOString()
  };
  const message = {
    id: '900000000000000004',
    content: vaultMessageContent(ownerId, encryptRecord(record, ownerKey))
  };
  const dm = {
    messages: {
      fetch: async () => new Collection([[message.id, message]])
    }
  };

  const accounts = new AccountManager({
    client: {
      isReady: () => true,
      users: {
        fetch: async () => {
          accounts.entry(ownerId).linkVersion += 1;
          return { createDM: async () => dm };
        }
      }
    },
    config,
    state: {}
  });
  accounts.restoreRetryDelaysMs = [0, 0];

  await accounts.initializeLocal();
  await accounts.restoreFromDiscord();

  assert.strictEqual(accounts.isLinked(ownerId), false);
  assert.strictEqual(fs.existsSync(path.join(dir, 'accounts', `${ownerId}.json`)), false);

  fs.rmSync(dir, { recursive: true, force: true });
}

function testCommands() {
  const names = commandData.map((command) => command.toJSON().name);
  for (const name of [
    'help',
    'login',
    'unlock',
    'lock',
    'logout',
    'accounts',
    'shopcheck',
    'claimall'
  ]) {
    assert.ok(names.includes(name), `missing /${name}`);
  }
}

function sampleOffer(id, finalPrice, regularPrice, templateIds) {
  return {
    offerId: id,
    devName: `[VIRTUAL]1 x Test ${id} for ${regularPrice} MtxCurrency`,
    offerType: 'StaticPrice',
    prices: [
      {
        currencyType: 'MtxCurrency',
        currencySubType: '',
        regularPrice,
        basePrice: regularPrice,
        finalPrice
      }
    ],
    itemGrants: templateIds.map((templateId) => ({ templateId, quantity: 1 })),
    metaInfo: [{ key: 'webURL', value: `/item-shop/outfits/test-${id}` }]
  };
}

function sampleCatalog() {
  return {
    storefronts: [
      {
        name: 'BRWeeklyStorefront',
        catalogEntries: [
          sampleOffer('bundle1', 0, 3000, ['AthenaCharacter:CID_A', 'AthenaPickaxe:PICK_A']),
          sampleOffer('single1', 0, 1500, ['AthenaCharacter:CID_B']),
          sampleOffer('owned1', 0, 800, ['AthenaDance:EID_A']),
          sampleOffer('paid1', 500, 500, ['AthenaCharacter:CID_C']),
          {
            offerId: 'battlepass',
            devName: '1 x Battle Pass Level',
            offerType: 'StaticPrice',
            prices: [
              {
                currencyType: 'MtxCurrency',
                currencySubType: '',
                regularPrice: 150,
                basePrice: 150,
                finalPrice: 0
              }
            ],
            itemGrants: [{ templateId: 'AthenaBattlePass:Level', quantity: 1 }]
          },
          {
            offerId: 'real-money',
            devName: 'Real money pack',
            prices: [{ currencyType: 'RealMoney', finalPrice: 0, regularPrice: 0 }],
            itemGrants: [{ templateId: 'AthenaCharacter:CID_RM' }]
          }
        ]
      }
    ]
  };
}

function testCatalog() {
  // Rocket Racing / vehicle cosmetics must pass the same cosmetic filter as
  // outfits. Non-cosmetic vehicle mods must stay excluded.
  for (const templateId of [
    'CarBody_Lime',
    'CarSkin_Lime1',
    'CarDecal_Lime1',
    'Wheel_Lime2',
    'Booster_SoulReaper',
    'Boost_SoulReaper',
    'DriftTrail_SoulReaper',
    'Vehicle:CarBody_Lime',
    'VehicleCosmetics_Wheel:Wheel_Lime2',
    'vehiclecosmetics_wheel:wheel_lime2',
    'athenaCharacter:CID_CASE',
    'HomebaseBannerIcon:StandardBanner_1',
    'HomebaseBannerColor:DefaultColorBanner',
    'AthenaBanner:Banner_Test'
  ]) {
    assert.strictEqual(isCosmeticTemplate(templateId), true, templateId);
  }
  assert.strictEqual(isCosmeticTemplate('VehicleMod:Handling'), false);
  assert.strictEqual(isCosmeticTemplate('AthenaToken:Delilah'), false);

  // A negative/missing Mtx price is not purchasable. If Epic returns both a
  // placeholder and a real 0-price entry, prefer the free one.
  assert.deepStrictEqual(
    getMtxPrice({
      prices: [
        { currencyType: 'MtxCurrency', finalPrice: -1, currencySubType: 'bad' },
        { currencyType: 'MtxCurrency', finalPrice: 0, currencySubType: 'free' }
      ]
    }).currencySubType,
    'free'
  );
  assert.strictEqual(
    getMtxPrice({ prices: [{ currencyType: 'MtxCurrency', finalPrice: -1 }] }),
    null
  );
  assert.strictEqual(
    getMtxPrice({ prices: [{ currencyType: 'RealMoney', finalPrice: 0 }] }),
    null
  );
  // Epic is normally consistent, but a casing drift in the currency field must
  // not make a free Item Shop offer invisible.
  const lowercaseMtx = getMtxPrice({
    prices: [{ currencyType: 'mtxcurrency', finalPrice: 0, currencySubType: 'free' }]
  });
  assert.strictEqual(lowercaseMtx.currencyType, 'MtxCurrency');
  assert.strictEqual(lowercaseMtx.finalPrice, 0);
  assert.strictEqual(lowercaseMtx.currencySubType, 'free');
  assert.strictEqual(
    getMtxPrice({ prices: [{ currencyType: 'MTXCURRENCY', finalPrice: 500 }] }).finalPrice,
    500
  );

  // DynamicBundle offers have an empty `prices` array; their personalized
  // price lives in dynamicBundleInfo. They must not be treated as unpriced.
  assert.strictEqual(
    isDynamicBundlePriced({ offerType: 'DynamicBundle', prices: [], dynamicBundleInfo: {} }),
    true
  );
  assert.strictEqual(
    isDynamicBundlePriced({
      prices: [{ currencyType: 'MtxCurrency', finalPrice: 0 }],
      dynamicBundleInfo: {}
    }),
    false
  );
  const dynamicPrice = getMtxPrice({
    offerType: 'DynamicBundle',
    prices: [],
    dynamicBundleInfo: {
      currencyType: 'MtxCurrency',
      discountedBasePrice: 1200,
      regularBasePrice: 1200,
      floorPrice: 400,
      bundleItems: [
        { regularPrice: 800, item: { templateId: 'AthenaCharacter:CID_DYN' } },
        { regularPrice: 0, item: { templateId: 'AthenaBackpack:BID_DYN' } }
      ]
    }
  });
  assert.strictEqual(dynamicPrice.currencyType, 'MtxCurrency');
  assert.strictEqual(dynamicPrice.finalPrice, 1200);
  assert.strictEqual(dynamicPrice.regularPrice, 1200);
  assert.strictEqual(
    getMtxPrice({
      prices: [],
      dynamicBundleInfo: { currencyType: 'GameItem', discountedBasePrice: 0 }
    }),
    null
  );
  assert.strictEqual(
    getMtxPrice({
      prices: [],
      dynamicBundleInfo: { currencyType: 'MtxCurrency', discountedBasePrice: -1 }
    }).finalPrice,
    0
  );
  // An invalid Mtx placeholder must not hide the personalized bundle price.
  assert.strictEqual(
    getMtxPrice({
      prices: [{ currencyType: 'MtxCurrency', finalPrice: -1 }],
      dynamicBundleInfo: { currencyType: 'MtxCurrency', discountedBasePrice: 600 }
    }).finalPrice,
    600
  );
  assert.strictEqual(
    isDynamicBundlePriced({
      prices: [{ currencyType: 'MtxCurrency', finalPrice: -1 }],
      dynamicBundleInfo: { currencyType: 'MtxCurrency', discountedBasePrice: 600 }
    }),
    true
  );
  // An explicit RealMoney price list must win over dynamicBundleInfo.
  assert.strictEqual(
    getMtxPrice({
      prices: [{ currencyType: 'RealMoney', finalPrice: 0 }],
      dynamicBundleInfo: { currencyType: 'MtxCurrency', discountedBasePrice: 0 }
    }),
    null
  );
  // Currency casing must not hide a dynamic bundle. Epic has returned both
  // spellings for the same field, and an empty placeholder must fall through.
  assert.strictEqual(
    getMtxPrice({
      prices: [{ currencyType: 'mtxcurrency', finalPrice: -1 }],
      dynamicBundleInfo: { currencyType: 'MtxCurrency', discountedBasePrice: 900 }
    }).finalPrice,
    900
  );
  assert.strictEqual(
    getMtxPrice({
      prices: [{ currencyType: ' MtxCurrency ', finalPrice: -1 }],
      dynamicBundleInfo: { currencyType: 'MtxCurrency', discountedBasePrice: 700 }
    }).finalPrice,
    700
  );

  // Epic occasionally lists bonuses in additionalGrants instead of itemGrants.
  // They must count toward ownership, or a free bundle whose main items are
  // owned but whose bonus is not would be skipped. Duplicate grants must not
  // turn a single item into a "bundle".
  const bonusInventory = buildInventory(
    {
      storefronts: [
        {
          name: 'BRWeeklyStorefront',
          catalogEntries: [
            {
              offerId: 'bonus-only',
              devName: 'Bonus only',
              offerType: 'StaticPrice',
              prices: [{ currencyType: 'MtxCurrency', finalPrice: 0, regularPrice: 0 }],
              itemGrants: [],
              additionalGrants: [{ templateId: 'AthenaCharacter:CID_BONUS' }],
              metaInfo: []
            },
            {
              offerId: 'bonus-partial',
              devName: 'Bonus partial',
              offerType: 'StaticPrice',
              prices: [{ currencyType: 'MtxCurrency', finalPrice: 0, regularPrice: 0 }],
              itemGrants: [{ templateId: 'AthenaCharacter:CID_MAIN' }],
              additionalGrants: [{ templateId: 'AthenaBackpack:BID_BONUS' }],
              metaInfo: []
            },
            {
              offerId: 'bonus-dup',
              devName: 'Bonus duplicate',
              offerType: 'StaticPrice',
              prices: [{ currencyType: 'MtxCurrency', finalPrice: 0, regularPrice: 0 }],
              itemGrants: [{ templateId: 'AthenaCharacter:CID_DUP' }],
              additionalGrants: [{ templateId: 'AthenaCharacter:CID_DUP' }],
              metaInfo: []
            }
          ]
        }
      ]
    },
    new Set(['AthenaCharacter:CID_MAIN'])
  );
  assert.strictEqual(bonusInventory.eligibleCount, 3);
  const bonusOnly = bonusInventory.eligible.find((item) => item.offerId === 'bonus-only');
  assert.ok(bonusOnly);
  assert.strictEqual(bonusOnly.isBundle, false);
  assert.deepStrictEqual(
    bonusOnly.unownedGrants.map((grant) => grant.templateId),
    ['AthenaCharacter:CID_BONUS']
  );
  const bonusPartial = bonusInventory.eligible.find((item) => item.offerId === 'bonus-partial');
  assert.ok(bonusPartial);
  assert.deepStrictEqual(
    bonusPartial.unownedGrants.map((grant) => grant.templateId),
    ['AthenaBackpack:BID_BONUS']
  );
  const bonusDup = bonusInventory.eligible.find((item) => item.offerId === 'bonus-dup');
  assert.ok(bonusDup);
  assert.strictEqual(bonusDup.grants.length, 1);
  assert.strictEqual(bonusDup.isBundle, false);

  const inventory = buildInventory(sampleCatalog(), new Set(['AthenaDance:EID_A']));

  assert.strictEqual(inventory.mtxOffers.length, 5);
  assert.strictEqual(inventory.zeroPricePaidOffers.length, 4);
  assert.strictEqual(inventory.eligibleCount, 2);
  assert.strictEqual(inventory.ownedCount, 1);
  assert.strictEqual(inventory.zeroPriceCosmeticCount, 3);
  assert.strictEqual(inventory.naturalFreeEligibleCount, 2);
  assert.strictEqual(inventory.tokenCoveredEligibleCount, 0);
  assert.strictEqual(inventory.uncoveredCosmeticOffers, 0);
  // The sample real-money offer sits in an Item Shop storefront but has no
  // MtxCurrency price, so it is reported rather than queued.
  assert.strictEqual(inventory.unpricedCosmeticOffers, 1);
  assert.strictEqual(inventory.unpricedCosmeticItems[0].offerId, 'real-money');

  // A paid cosmetic in an unrecognized storefront is reported for diagnostics
  // but is not queued; a genuinely 0-price offer is still claimable there.
  const unknownStore = buildInventory(
    {
      storefronts: [
        {
          name: 'CollabStorefront',
          catalogEntries: [
            sampleOffer('unknown1', 1500, 1500, ['AthenaCharacter:CID_X']),
            sampleOffer('unknown-free', 0, 0, ['AthenaCharacter:CID_Y'])
          ]
        }
      ]
    },
    new Set()
  );
  assert.strictEqual(unknownStore.uncoveredCosmeticOffers, 1);
  assert.strictEqual(unknownStore.uncoveredCosmeticItems[0].offerId, 'unknown1');
  assert.strictEqual(unknownStore.eligibleCount, 1);
  const unknownStoreToken = buildInventory(
    {
      storefronts: [
        {
          name: 'CollabStorefront',
          catalogEntries: [
            sampleOffer('unknown1', 1500, 1500, ['AthenaCharacter:CID_X']),
            sampleOffer('unknown-free', 0, 0, ['AthenaCharacter:CID_Y'])
          ]
        }
      ]
    },
    new Set(),
    { tokenActive: true, tokenUntil: new Date(Date.now() + 86400000).toISOString() }
  );
  assert.strictEqual(unknownStoreToken.eligibleCount, 1);
  assert.strictEqual(unknownStoreToken.eligible[0].offerId, 'unknown-free');
  assert.strictEqual(unknownStoreToken.uncoveredCosmeticOffers, 1);

  const sorted = sortForClaiming(inventory.eligible);
  assert.strictEqual(sorted[0].offerId, 'bundle1');
  assert.strictEqual(sorted[0].isBundle, true);
  assert.strictEqual(sorted[1].offerId, 'single1');

  const commonCore = {
    items: {
      token: {
        templateId: 'Token:delilahshoptoken2026',
        quantity: 1,
        attributes: {
          expiration: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString()
        }
      }
    }
  };

  const pirate = detectPirateStatus(commonCore, inventory);
  assert.strictEqual(pirate.active, true);
  assert.strictEqual(pirate.activeFromPricing, true);
  assert.strictEqual(pirate.tokenOwned, true);
  assert.ok(pirate.expiration);

  // A shop with only paid offers must not look like an active entitlement.
  const paidOnly = buildInventory(
    {
      storefronts: [
        {
          name: 'BRWeeklyStorefront',
          catalogEntries: [sampleOffer('paid2', 1200, 1200, ['AthenaCharacter:CID_D'])]
        }
      ]
    },
    new Set()
  );
  assert.strictEqual(detectPirateStatus({ items: [] }, paidOnly).active, false);

  // Owning an unused token is not the same as having an active entitlement.
  // The bot must report the token but never claim or activate it by itself.
  const ownedInactive = detectPirateStatus(
    {
      items: {
        token: { templateId: 'Token:delilahshoptoken2027', quantity: 1, attributes: {} }
      }
    },
    paidOnly
  );
  assert.strictEqual(ownedInactive.tokenOwned, true);
  assert.strictEqual(ownedInactive.active, false);

  // Token naming and activated-token shapes can drift; neither variation may
  // disable the pricing fallback or hide an owned token.
  const underscoreToken = detectPirateStatus(
    {
      items: {
        token: { templateId: 'Token:DelilahShopToken_2027', quantity: 1, attributes: {} }
      }
    },
    paidOnly
  );
  assert.strictEqual(underscoreToken.tokenOwned, true);
  assert.strictEqual(underscoreToken.tokenItems[0].year, 2027);
  const objectActivated = detectPirateStatus(
    {
      stats: {
        attributes: {
          in_app_purchases: {
            activatedDelilahTokens: [{ templateId: 'Token:delilahshoptoken_2026' }]
          }
        }
      }
    },
    paidOnly
  );
  assert.deepStrictEqual(objectActivated.activatedYears, [2026]);
  const mapActivated = detectPirateStatus(
    {
      stats: {
        attributes: {
          in_app_purchases: {
            activatedDelilahTokens: { 'Token:delilahshoptoken_2027': true }
          }
        }
      }
    },
    paidOnly
  );
  assert.deepStrictEqual(mapActivated.activatedYears, [2027]);

  // While the token is active, the game catalog still shows regular prices.
  // The common_core purchase override is authoritative and makes Item Shop
  // cosmetics free at purchase time.
  const tokenUntil = new Date(Date.now() + 5 * 86400000).toISOString();
  const excludedOffer = sampleOffer('token-excluded', 800, 800, [
    'AthenaCharacter:CID_EXCLUDED'
  ]);
  excludedOffer.metaInfo.push({ key: 'DelilahShopExcluded', value: 'true' });

  const tokenInventory = buildInventory(
    {
      storefronts: [
        {
          name: 'BRWeeklyStorefront',
          catalogEntries: [
            sampleOffer('token-single', 800, 800, ['AthenaCharacter:CID_TOKEN']),
            sampleOffer('token-owned', 800, 800, ['AthenaDance:EID_A']),
            excludedOffer
          ]
        }
      ]
    },
    new Set(['AthenaDance:EID_A']),
    { tokenActive: true, tokenUntil }
  );

  assert.strictEqual(tokenInventory.tokenCoveredCount, 2);
  assert.strictEqual(tokenInventory.eligibleCount, 1);
  assert.strictEqual(tokenInventory.ownedCount, 1);
  assert.strictEqual(tokenInventory.naturalFreeEligibleCount, 0);
  assert.strictEqual(tokenInventory.tokenCoveredEligibleCount, 1);
  assert.strictEqual(tokenInventory.eligible[0].tokenFree, true);
  assert.strictEqual(tokenInventory.eligible[0].price.finalPrice, 0);
  assert.strictEqual(tokenInventory.eligible[0].tokenUntil, tokenUntil);

  // Vehicle bundles (Start Your Engines / BLEACH / TMNT) are token-covered
  // too. These were previously dropped by the grant filter.
  const vehicleUntil = new Date(Date.now() + 5 * 86400000).toISOString();
  const vehicleInventory = buildInventory(
    {
      storefronts: [
        {
          name: 'BRVehicleStorefront',
          catalogEntries: [
            sampleOffer('vehicle-bundle', 1500, 1500, [
              'CarBody_Lime',
              'CarSkin_Lime1',
              'Wheel_Lime2',
              'Booster_SoulReaper',
              'DriftTrail_SoulReaper'
            ]),
            sampleOffer('vehicle-free', 0, 400, ['Wheel_Hakka']),
            {
              offerId: 'vehicle-no-mtx',
              devName: 'Fuse Starter Quest Pack',
              offerType: 'StaticPrice',
              prices: [{ currencyType: 'RealMoney', finalPrice: 0, regularPrice: 0 }],
              itemGrants: [{ templateId: 'CarBody_Fuse', quantity: 1 }],
              metaInfo: []
            },
            {
              offerId: 'vehicle-excluded',
              devName: 'Excluded vehicle',
              offerType: 'StaticPrice',
              prices: [
                {
                  currencyType: 'MtxCurrency',
                  currencySubType: '',
                  regularPrice: 400,
                  basePrice: 400,
                  finalPrice: 400
                }
              ],
              itemGrants: [{ templateId: 'CarBody_Excluded', quantity: 1 }],
              metaInfo: [{ key: 'DelilahShopExcluded', value: 'true' }]
            }
          ]
        }
      ]
    },
    new Set(),
    { tokenActive: true, tokenUntil: vehicleUntil }
  );
  assert.strictEqual(vehicleInventory.eligibleCount, 2);
  assert.strictEqual(vehicleInventory.vehicleOffers, 4);
  assert.strictEqual(vehicleInventory.vehicleEligible, 2);
  assert.strictEqual(vehicleInventory.vehicleOwned, 0);
  assert.strictEqual(vehicleInventory.vehicleSkipped, 2);
  assert.strictEqual(vehicleInventory.vehicleSkippedUnowned, 2);
  assert.strictEqual(vehicleInventory.vehicleSkippedNoPrice, 1);
  assert.strictEqual(vehicleInventory.vehicleSkippedExcluded, 1);
  assert.strictEqual(vehicleInventory.vehicleSkippedUnownedItems.length, 2);
  assert.ok(
    vehicleInventory.vehicleSkippedUnownedItems.some(
      (item) => item.offerId === 'vehicle-no-mtx' && item.reason === 'no_mtx_price'
    )
  );
  assert.ok(
    vehicleInventory.vehicleSkippedUnownedItems.some(
      (item) => item.offerId === 'vehicle-excluded' && item.reason === 'excluded'
    )
  );
  assert.ok(
    !vehicleInventory.eligible.some((item) => item.offerId === 'vehicle-no-mtx'),
    'offers without a MtxCurrency price must not be queued'
  );
  const vehicleBundle = vehicleInventory.eligible.find(
    (item) => item.offerId === 'vehicle-bundle'
  );
  assert.ok(vehicleBundle);
  assert.strictEqual(vehicleBundle.isBundle, true);
  assert.strictEqual(vehicleBundle.grants.length, 5);
  assert.strictEqual(vehicleBundle.tokenFree, true);
  assert.strictEqual(vehicleBundle.price.finalPrice, 0);
  assert.strictEqual(vehicleBundle.tokenUntil, vehicleUntil);
  const vehicleFree = vehicleInventory.eligible.find((item) => item.offerId === 'vehicle-free');
  assert.ok(vehicleFree);
  assert.strictEqual(vehicleFree.tokenFree, false);
  assert.strictEqual(vehicleFree.price.finalPrice, 0);

  // Dynamic bundles are claimable: their personalized price comes from
  // dynamicBundleInfo, and their "v2:/..." offer IDs are accepted by the
  // purchase endpoint. They must never be counted as token-pricing evidence.
  const dynamicUntil = new Date(Date.now() + 5 * 86400000).toISOString();
  const dynamicBundle = {
    offerId: 'v2:/dynamic-bundle',
    devName: "[VIRTUAL]1 x Raphael, 1 x Raph's Sai Holster for 1200 MtxCurrency",
    offerType: 'DynamicBundle',
    prices: [],
    dynamicBundleInfo: {
      currencyType: 'MtxCurrency',
      currencySubType: '',
      discountedBasePrice: 1200,
      regularBasePrice: 1200,
      floorPrice: 400,
      bundleItems: [
        {
          regularPrice: 800,
          discountedPrice: 800,
          alreadyOwnedPriceReduction: 0,
          item: { templateId: 'AthenaCharacter:CID_DYNAMIC' }
        },
        {
          regularPrice: 0,
          discountedPrice: 0,
          alreadyOwnedPriceReduction: 0,
          item: { templateId: 'AthenaBackpack:BID_DYNAMIC' }
        }
      ]
    },
    itemGrants: [
      { templateId: 'AthenaCharacter:CID_DYNAMIC', quantity: 1 },
      { templateId: 'AthenaBackpack:BID_DYNAMIC', quantity: 1 }
    ],
    metaInfo: []
  };
  const dynamicInventory = buildInventory(
    {
      storefronts: [
        {
          name: 'BRWeeklyStorefront',
          catalogEntries: [
            dynamicBundle,
            {
              ...dynamicBundle,
              offerId: 'v2:/dynamic-owned',
              dynamicBundleInfo: {
                ...dynamicBundle.dynamicBundleInfo,
                discountedBasePrice: 0,
                bundleItems: [
                  {
                    regularPrice: 800,
                    discountedPrice: 800,
                    alreadyOwnedPriceReduction: 800,
                    item: { templateId: 'AthenaCharacter:CID_OWNED' }
                  },
                  {
                    regularPrice: 0,
                    discountedPrice: 0,
                    alreadyOwnedPriceReduction: 0,
                    item: { templateId: 'AthenaBackpack:BID_OWNED' }
                  }
                ]
              },
              itemGrants: [
                { templateId: 'AthenaCharacter:CID_OWNED', quantity: 1 },
                { templateId: 'AthenaBackpack:BID_OWNED', quantity: 1 }
              ]
            }
          ]
        }
      ]
    },
    new Set([
      'AthenaCharacter:CID_OWNED',
      'AthenaBackpack:BID_OWNED'
    ]),
    { tokenActive: true, tokenUntil: dynamicUntil }
  );
  // The fully owned bundle is not queued; the unowned one is queued for 0.
  assert.strictEqual(dynamicInventory.dynamicBundleOffers, 2);
  assert.strictEqual(dynamicInventory.dynamicBundleOwned, 1);
  assert.strictEqual(dynamicInventory.dynamicBundleEligible, 1);
  assert.strictEqual(dynamicInventory.eligibleCount, 1);
  const dynamicItem = dynamicInventory.eligible[0];
  assert.strictEqual(dynamicItem.offerId, 'v2:/dynamic-bundle');
  assert.strictEqual(dynamicItem.tokenFree, true);
  assert.strictEqual(dynamicItem.price.finalPrice, 0);
  assert.strictEqual(dynamicItem.priceProbe, true);
  assert.strictEqual(dynamicItem.isBundle, true);
  // Ownership-personalized bundle prices must not look like token evidence.
  assert.strictEqual(dynamicInventory.mtxOffers.length, 0);
  assert.strictEqual(dynamicInventory.zeroPriceOffers.length, 0);
  assert.strictEqual(detectPirateStatus({ items: [] }, dynamicInventory).active, false);

  // Without the token a paid dynamic bundle is not queued.
  const dynamicInactive = buildInventory(
    { storefronts: [{ name: 'BRWeeklyStorefront', catalogEntries: [dynamicBundle] }] },
    new Set(),
    { tokenActive: false }
  );
  assert.strictEqual(dynamicInactive.eligibleCount, 0);
  assert.strictEqual(dynamicInactive.dynamicBundleEligible, 0);

  // If the personalized bundle price is already 0, the remaining item is a
  // legitimate naturally free claim even without the token.
  const zeroDynamicBundle = {
    ...dynamicBundle,
    offerId: 'v2:/dynamic-free',
    dynamicBundleInfo: { ...dynamicBundle.dynamicBundleInfo, discountedBasePrice: 0 }
  };
  const dynamicFree = buildInventory(
    { storefronts: [{ name: 'BRWeeklyStorefront', catalogEntries: [zeroDynamicBundle] }] },
    new Set(),
    { tokenActive: false }
  );
  assert.strictEqual(dynamicFree.eligibleCount, 1);
  assert.strictEqual(dynamicFree.eligible[0].tokenFree, false);
  assert.strictEqual(dynamicFree.eligible[0].priceProbe, true);

  // If Epic omits itemGrants, the bundleItems list still describes exactly what
  // the bundle grants. Missing that fallback would silently skip a claimable
  // dynamic bundle.
  const bundleItemsOnly = {
    ...dynamicBundle,
    offerId: 'v2:/dynamic-items-only',
    itemGrants: [],
    additionalGrants: []
  };
  const bundleItemsInventory = buildInventory(
    {
      storefronts: [
        { name: 'BRWeeklyStorefront', catalogEntries: [bundleItemsOnly] }
      ]
    },
    new Set(),
    { tokenActive: true, tokenUntil: dynamicUntil }
  );
  assert.strictEqual(bundleItemsInventory.eligibleCount, 1);
  assert.strictEqual(bundleItemsInventory.eligible[0].grants.length, 2);
  assert.strictEqual(bundleItemsInventory.eligible[0].isBundle, true);
  assert.strictEqual(bundleItemsInventory.eligible[0].tokenFree, true);

  const activeProfile = {
    stats: {
      attributes: {
        in_app_purchases: {
          purchaseProcessingOverride: { delilahShopUntil: tokenUntil },
          activatedDelilahTokens: ['Token:delilahshoptoken2026']
        }
      }
    },
    items: {}
  };
  const activePirate = detectPirateStatus(activeProfile, tokenInventory);
  assert.strictEqual(activePirate.active, true);
  assert.strictEqual(activePirate.source, 'profile');
  assert.strictEqual(activePirate.expiration, tokenUntil);
  assert.deepStrictEqual(activePirate.activatedYears, [2026]);
  assert.strictEqual(activePirate.tokenCoveredCount, 2);
}

async function testClaimRunnerFreeOffers() {
  const now = Date.now();
  const catalog = {
    expiration: new Date(now + 60 * 60 * 1000).toISOString(),
    storefronts: [
      {
        name: 'BRWeeklyStorefront',
        catalogEntries: [
          {
            offerId: 'free-single',
            devName: 'Free Outfit',
            offerType: 'StaticPrice',
            prices: [
              {
                currencyType: 'MtxCurrency',
                currencySubType: '',
                regularPrice: 0,
                basePrice: 0,
                finalPrice: 0
              }
            ],
            itemGrants: [{ templateId: 'AthenaCharacter:free_outfit', quantity: 1 }],
            metaInfo: []
          },
          {
            offerId: 'paid-single',
            devName: 'Paid Outfit',
            offerType: 'StaticPrice',
            prices: [
              {
                currencyType: 'MtxCurrency',
                currencySubType: '',
                regularPrice: 800,
                basePrice: 800,
                finalPrice: 800
              }
            ],
            itemGrants: [{ templateId: 'AthenaCharacter:paid_outfit', quantity: 1 }],
            metaInfo: []
          }
        ]
      }
    ]
  };
  const profiles = {
    common_core: { profile: { items: {} } },
    athena: { profile: { items: {} } }
  };
  const claimed = [];

  const runner = new ClaimRunner({
    tokenManager: {
      getAccessToken: async () => ({
        accountId: 'a'.repeat(32),
        displayName: 'Test Account'
      })
    },
    deps: {
      fetchCatalog: async () => catalog,
      queryProfile: async (_tokenManager, profileId) => profiles[profileId],
      getVbucksBalance: () => 1000,
      claimOffer: async ({ item }) => {
        claimed.push(item.offerId);
        return { status: 'claimed', attempts: 1 };
      }
    }
  });

  const result = await runner.run({ source: 'test', dryRun: false });
  assert.strictEqual(result.started, true);
  assert.strictEqual(result.summary.pirate.active, false);
  assert.strictEqual(result.summary.status, 'ok');
  assert.deepStrictEqual(claimed, ['free-single']);
  assert.strictEqual(result.summary.claimed.length, 1);
  assert.strictEqual(result.summary.inventory.naturalFreeEligibleCount, 1);
  assert.strictEqual(result.summary.inventory.tokenCoveredEligibleCount, 0);
}

async function testClaimRunnerPricingFallback() {
  const now = Date.now();
  const mtx = (offerId, label, finalPrice, regularPrice) => ({
    offerId,
    devName: label,
    offerType: 'StaticPrice',
    prices: [
      {
        currencyType: 'MtxCurrency',
        currencySubType: '',
        regularPrice,
        basePrice: regularPrice,
        finalPrice
      }
    ],
    itemGrants: [{ templateId: `AthenaCharacter:${offerId}`, quantity: 1 }],
    metaInfo: []
  });
  const catalog = {
    expiration: new Date(now + 60 * 60 * 1000).toISOString(),
    storefronts: [
      {
        name: 'BRWeeklyStorefront',
        catalogEntries: [
          mtx('free-a', 'Free A', 0, 0),
          mtx('free-b', 'Free B', 0, 800),
          mtx('paid-c', 'Paid C', 800, 800)
        ]
      }
    ]
  };
  const profiles = {
    // Profile override is missing, but two of three Mtx offers are free and a
    // previously activated token exists. The runner must trust that pricing
    // signal and rebuild the inventory with token coverage so `paid-c` is not
    // missed.
    common_core: {
      profile: {
        stats: {
          attributes: {
            in_app_purchases: {
              activatedDelilahTokens: ['Token:delilahshoptoken2026']
            }
          }
        },
        items: {}
      }
    },
    athena: {
      profile: {
        items: {
          ownedA: { templateId: 'AthenaCharacter:free-a' },
          ownedB: { templateId: 'AthenaCharacter:free-b' }
        }
      }
    }
  };
  const claimed = [];

  const runner = new ClaimRunner({
    tokenManager: {
      getAccessToken: async () => ({
        accountId: 'b'.repeat(32),
        displayName: 'Pricing Test'
      })
    },
    deps: {
      fetchCatalog: async () => catalog,
      queryProfile: async (_tokenManager, profileId) => profiles[profileId],
      getVbucksBalance: () => 1000,
      claimOffer: async ({ item }) => {
        claimed.push(item.offerId);
        return { status: 'claimed', attempts: 1 };
      }
    }
  });

  const result = await runner.run({ source: 'test', dryRun: false });
  assert.strictEqual(result.started, true);
  assert.strictEqual(result.summary.pirate.active, true);
  assert.strictEqual(result.summary.pirate.source, 'pricing');
  assert.strictEqual(result.summary.status, 'ok');
  assert.deepStrictEqual(claimed, ['paid-c']);
  assert.strictEqual(result.summary.inventory.tokenCoveredEligibleCount, 1);
  assert.strictEqual(result.summary.inventory.naturalFreeEligibleCount, 0);
}

function testErrorsAndAuthCode() {
  assert.strictEqual(
    classifyEpicError('errors.com.epicgames.catalog.offer_already_owned', ''),
    'owned'
  );
  assert.strictEqual(classifyEpicError('', 'not enough MTX'), 'unsafe');
  assert.strictEqual(classifyEpicError('', 'price changed from 0 to 500'), 'unsafe');
  // Free promotional packs can be listed without an MtxCurrency price. Epic's
  // "could not find ... price" reply must skip that offer, not safety-stop the
  // entire run before the vehicle cosmetics are reached.
  assert.strictEqual(
    classifyEpicError(
      '',
      'Could not find MtxCurrency- price for catalog item FB27C57541709E7A87D78597289E2681'
    ),
    'unavailable'
  );
  assert.strictEqual(classifyEpicError('', 'too many requests'), 'rate_limit');
  // Bundle singles are attempted after the bundle is claimed; Epic reports the
  // already-granted item as purchase_not_allowed with an "exceeding the limit
  // of 0" message. That is already owned, not a real failure.
  assert.strictEqual(
    classifyEpicError(
      'errors.com.epicgames.modules.gamesubcatalog.purchase_not_allowed',
      'Could not purchase catalog offer [VIRTUAL]1 x Posty’s Claymore for 800 MtxCurrency, ' +
        'item AthenaPickaxe:pickaxe_hotranchpit x 1 (exceeding the limit of 0)'
    ),
    'owned'
  );

  assert.strictEqual(extractAuthorizationCode('{"authorizationCode":"abc12345"}'), 'abc12345');
  assert.strictEqual(
    extractAuthorizationCode('https://www.epicgames.com/id/api/redirect?code=deadbeef1234'),
    'deadbeef1234'
  );
  assert.throws(() => extractAuthorizationCode(''));
}

async function testDynamicBundlePurchaseProbe() {
  const unsafeError = () =>
    new PurchaseResultError('The offer price is no longer 0.', { classification: 'unsafe' });

  // A dynamic bundle price comes from personalized catalog data. Epic rejecting
  // the zero expectedTotalPrice means it was not free; nothing was bought, so
  // this must be "unavailable", not a run-wide safety stop.
  const probed = await claimOffer({
    tokenManager: {},
    item: { offerId: 'v2:/dynamic', priceProbe: true },
    maxRetries: 0,
    purchaseFn: async () => {
      throw unsafeError();
    }
  });
  assert.strictEqual(probed.status, 'unavailable');
  assert.strictEqual(probed.safetyStop, undefined);

  // The same reply for a normally priced offer must still stop the run.
  const strict = await claimOffer({
    tokenManager: {},
    item: { offerId: 'priced-offer' },
    maxRetries: 0,
    purchaseFn: async () => {
      throw unsafeError();
    }
  });
  assert.strictEqual(strict.status, 'failed');
  assert.strictEqual(strict.safetyStop, true);

  const claimed = await claimOffer({
    tokenManager: {},
    item: { offerId: 'v2:/dynamic', priceProbe: true },
    maxRetries: 0,
    purchaseFn: async () => ({ notifications: [{ lootResult: { items: [1, 2] } }] })
  });
  assert.strictEqual(claimed.status, 'claimed');
  assert.strictEqual(claimed.grantedCount, 2);
}

function testEmbeds() {
  const now = new Date();
  const inventory = {
    eligible: [
      { label: 'Test Outfit', offerId: 'a' },
      { label: 'Test Bundle', offerId: 'b' }
    ],
    ownedEligible: [],
    eligibleCount: 2,
    ownedCount: 1,
    zeroPriceCosmeticCount: 3
  };
  const pirate = {
    active: true,
    source: 'pricing',
    expiration: new Date(Date.now() + 5 * 86400000).toISOString(),
    paidButFreeCount: 40,
    mtxOfferCount: 50,
    tokenOwned: true,
    tokenItems: [{ year: 2026, quantity: 1 }]
  };

  const shopEmbed = buildShopCheckEmbed({
    account: { accountId: 'a'.repeat(32), displayName: 'Test Account' },
    pirate,
    inventory,
    catalogExpiration: new Date(Date.now() + 86400000).toISOString(),
    checkedAt: now
  });
  assert.ok(shopEmbed.data.title.includes('Pirate Shop Check'));

  const progressEmbed = buildProgressEmbed({
    phase: 'singles',
    index: 3,
    total: 10,
    current: 'Test Item',
    summary: { claimed: [1, 2], owned: [1], failed: [] }
  });
  assert.ok(progressEmbed.data.title.includes('Claiming'));

  const baseSummary = {
    source: 'cron',
    dryRun: false,
    status: 'ok',
    startedAt: now.toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: 123456,
    accountId: 'a'.repeat(32),
    displayName: 'Test Account',
    shopExpiresAt: new Date(Date.now() + 3600000).toISOString(),
    pirate: { active: true, expiration: pirate.expiration },
    inventory: {
      eligibleCount: 2,
      ownedCount: 1,
      tokenCoveredCount: 2,
      vehicleOffers: 3,
      vehicleEligible: 1,
      vehicleOwned: 2
    },
    vbucks: { before: 1000, after: 1000, spent: null, warning: false },
    claimed: Array.from({ length: 20 }, (_, index) => ({
      offerId: `offer-${index}`,
      label: `Test Item ${index}`,
      isBundle: index % 5 === 0,
      grants: []
    })),
    owned: [],
    unavailable: [],
    failed: [],
    coveredByBundles: [],
    warnings: [],
    preview: null,
    error: null,
    safetyStop: false
  };

  const payload = buildSummaryPayload(baseSummary);
  assert.ok(payload.embeds.length > 0);
  assert.strictEqual(payload.files.length, 0);
  assert.ok(
    payload.embeds[0].data.fields.some(
      (item) => item.name === 'Shop coverage' && item.value.includes('Vehicles')
    )
  );

  const bigSummary = {
    ...baseSummary,
    claimed: Array.from({ length: 500 }, (_, index) => ({
      offerId: `offer-${index}`,
      label: `Test Item ${index}`,
      isBundle: false,
      grants: []
    }))
  };
  const bigPayload = buildSummaryPayload(bigSummary);
  assert.strictEqual(bigPayload.files.length, 1);

  const loginEmbed = buildLoginEmbed({
    authUrl: 'https://example.com/auth',
    switchUrl: 'https://example.com/switch',
    linkedAccount: null
  });
  assert.ok(loginEmbed.data.title.includes('Link'));
}

function testNoTokenActivation() {
  const files = [
    'src/accounts.js',
    'src/claim/runner.js',
    'src/epic/catalog.js',
    'src/epic/profiles.js',
    'src/epic/purchase.js'
  ];

  for (const file of files) {
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.ok(
      !/ActivateDelilahShopToken|activateDelilahShopToken/i.test(source),
      `${file} must never activate the Pirate Shop token`
    );
  }
}

function testHealthServer() {
  const config = {
    claim: {
      autoClaimEnabled: true,
      cronSchedule: '1,11,21,31,41,51 * * * *',
      timezone: 'UTC',
      intervalMinutes: 10
    }
  };
  const state = {
    nextCronAt: null,
    nextClaimAt: null,
    lastClaimAt: null,
    lastClaim: null,
    lastCronAt: new Date().toISOString(),
    lastCronStatus: 'finished',
    lastError: null
  };
  let claiming = false;
  const app = createWebServer({
    config,
    state,
    accounts: {
      getHealthSummary: () => ({
        known: 3,
        linked: 1,
        unlocked: 1,
        guildAccess: true,
        claiming
      })
    },
    client: { isReady: () => false }
  });

  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', async () => {
      try {
        const port = server.address().port;
        const response = await fetch(`http://127.0.0.1:${port}/health`);
        const body = await response.json();

        assert.strictEqual(response.status, 200);
        assert.strictEqual(body.status, 'ok');
        assert.strictEqual(body.linked, true);
        assert.strictEqual(body.discord, 'starting');
        assert.deepStrictEqual(body.accounts, {
          known: 3,
          linked: 1,
          unlocked: 1,
          guildAccess: true
        });
        assert.strictEqual(body.claimCycle.everyMinutes, 10);
        assert.strictEqual(body.schedulerHealthy, true);

        // A connected gateway with a dead cron loop is still unhealthy; the
        // GitHub fallback uses this flag to take over.
        state.lastCronAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        const stale = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
        assert.strictEqual(stale.schedulerHealthy, false);

        // A long but still-running cycle must not look stalled, or the GitHub
        // fallback would overlap it and race the same account.
        claiming = true;
        const running = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
        assert.strictEqual(running.claiming, true);
        assert.strictEqual(running.schedulerHealthy, true);
        claiming = false;

        server.close(resolve);
      } catch (err) {
        server.close(() => reject(err));
      }
    });
    server.on('error', reject);
  });
}

async function main() {
  testSecrets();
  testVault();
  await testAccounts();
  await testGuildMembershipAccess();
  testDailyDigestDecision();
  await testAccountCycleBusyRetry();
  await testSchedulerCatchUp();
  await testDiscordRestore();
  await testColdRestore();
  await testRestoreRetry();
  await testRestoreFailureIsTracked();
  await testRestoreDoesNotClobberNewLogin();
  testCommands();
  testCatalog();
  await testClaimRunnerFreeOffers();
  await testClaimRunnerPricingFallback();
  testNoTokenActivation();
  testErrorsAndAuthCode();
  await testDynamicBundlePurchaseProbe();
  testEmbeds();
  await testHealthServer();
  console.log('All smoke tests passed.');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
