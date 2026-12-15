'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { logger, errorInfo } = require('./logger');
const { TokenManager, NotLinkedError } = require('./epic/auth');
const { ClaimRunner } = require('./claim/runner');
const { SecretsStore } = require('./secrets');
const {
  UserVault,
  VaultError,
  generateKey,
  encodeKey,
  parseKey,
  deriveOwnerKey,
  vaultMessageContent,
  parseVaultMessage
} = require('./vault');
const { deliverPayload, waitForReady } = require('./discord/notify');
const { buildSummaryPayload } = require('./discord/embeds');
const { recordRun } = require('./claim/state');
const { sleep } = require('./util');

class VaultLockedError extends Error {
  constructor(message = 'This Epic vault is locked. Run /unlock with your recovery key.') {
    super(message);
    this.name = 'VaultLockedError';
  }
}

class MemoryStore {
  constructor() {
    this.record = null;
  }

  exists() {
    return Boolean(this.record);
  }

  load() {
    return this.record;
  }

  save(record) {
    this.record = record;
  }

  delete() {
    this.record = null;
  }
}

class AccountManager {
  constructor({ client, config, state }) {
    this.client = client;
    this.config = config;
    this.state = state;
    this.accountsDir = path.join(config.dataDir, 'accounts');
    this.ownerKey = deriveOwnerKey(config.masterKey);
    this.entries = new Map();
    this.cycle = null;
    this.started = false;
    // A transient Discord REST failure during startup restore must not leave
    // the owner vault missing until the next deploy. Retry a few times before
    // giving up; tests shorten these delays.
    this.restoreRetryDelaysMs = [2000, 5000];
    this.restoreFailed = new Set();
    // Guild membership checks are cached so every command does not hit the
    // Discord REST API. Positive results last longer than negative ones.
    this.memberCache = new Map();
    this.memberCacheTtlMs = 10 * 60 * 1000;
    this.memberDenyTtlMs = 60 * 1000;

    // In server-wide mode only the owner's vault is restored on startup. Other
    // members' vaults are restored lazily from their own DMs after membership
    // is verified. Without server-wide access, preload the explicit allowlist.
    const initialIds = config.discord.allowGuildMembers
      ? [config.discord.ownerId]
      : config.discord.authorizedIds;
    for (const discordId of initialIds) {
      const entry = this._newEntry(discordId);
      this.entries.set(entry.discordId, entry);
    }
  }

  _newEntry(discordId) {
    const entry = {
      discordId: String(discordId),
      filePath: path.join(this.accountsDir, `${discordId}.json`),
      vault: null,
      tokenManager: null,
      claimRunner: null,
      key: null,
      linked: false,
      unlocked: false,
      displayName: null,
      accountId: null,
      linkedAt: null,
      clientId: null,
      vaultMessageId: null,
      // Bumped whenever the vault identity changes (login/logout/delete). A
      // slow startup restore checks this before overwriting, so it cannot
      // clobber a vault the user just created.
      linkVersion: 0,
      lastLockedNoticeAt: 0,
      lastDigestDate: null,
      lastFailureSignature: null,
      lastFailureNoticeAt: 0,
      lastErrorNoticeAt: 0
    };

    this._attachVault(entry, null);
    entry.linked = entry.vault.exists();
    return entry;
  }

  _attachVault(entry, key) {
    const vault = new UserVault({
      filePath: entry.filePath,
      discordId: entry.discordId,
      key
    });

    vault.onPersist = (envelope) => this._backupVault(entry, envelope);
    vault.onDelete = () => this._deleteVaultBackup(entry);

    entry.vault = vault;
    entry.key = key;
    entry.unlocked = Boolean(key);
    entry.tokenManager = new TokenManager(vault);
    entry.claimRunner = new ClaimRunner({
      tokenManager: entry.tokenManager,
      label: `user-${entry.discordId.slice(-4)}`
    });
    entry.linked = vault.exists();
  }

  _applyRecord(entry, record) {
    entry.displayName = record.displayName || 'Unknown';
    entry.accountId = record.accountId;
    entry.linkedAt = record.linkedAt || null;
    entry.clientId = record.clientId || null;
    entry.linked = true;
  }

  isAuthorized(discordId) {
    return this.entries.has(String(discordId));
  }

  // Server-wide access replaces the old ID allowlist. When enabled, the owner
  // and any current member of the one configured guild may use the bot; IDs in
  // AUTHORIZED_DISCORD_IDS no longer bypass the guild check. When disabled (or
  // when no guild is configured), the owner plus AUTHORIZED_DISCORD_IDS work as
  // before. An entry is created lazily on first use, and its DM vault backup is
  // restored for hosts without a persistent disk.
  async canUse(discordId) {
    const id = String(discordId);
    const ownerId = String(this.config.discord.ownerId);
    const guildMode = Boolean(
      this.config.discord.allowGuildMembers && this.config.discord.guildId
    );
    const explicitlyAllowed =
      id === ownerId ||
      (!guildMode && (this.config.discord.authorizedIds || []).includes(id));

    if (!explicitlyAllowed) {
      if (!guildMode) return false;
      if (!(await this._isGuildMember(id))) return false;
    }

    let entry = this.entries.get(id);
    if (!entry) {
      entry = this._newEntry(id);
      this.entries.set(entry.discordId, entry);
      entry.restorePromise = this._restoreNewEntry(entry).finally(() => {
        entry.restorePromise = null;
      });
    }
    if (entry.restorePromise) await entry.restorePromise;
    return true;
  }

  async _restoreNewEntry(entry) {
    try {
      await this._restoreEntryFromDiscord(entry);
    } catch (err) {
      logger.warn('Could not restore a member vault from Discord', errorInfo(err));
    }
  }

  async _isGuildMember(discordId) {
    const id = String(discordId);
    const cached = this.memberCache.get(id);
    if (cached && Date.now() < cached.expiresAt) return cached.allowed;

    let allowed = false;
    try {
      const guild =
        this.client?.guilds?.cache?.get(this.config.discord.guildId) ||
        (await this.client.guilds.fetch(this.config.discord.guildId));
      if (guild) {
        await guild.members.fetch(id);
        allowed = true;
      }
    } catch (err) {
      // 10007 = Unknown Member, 10004 = Unknown Guild. Anything else is a
      // transient Discord failure; deny for now and retry after a short TTL.
      if (err?.code !== 10007 && err?.code !== 10004) {
        logger.warn('Could not verify Discord guild membership', errorInfo(err));
      }
    }

    this.memberCache.set(id, {
      allowed,
      expiresAt: Date.now() + (allowed ? this.memberCacheTtlMs : this.memberDenyTtlMs)
    });

    if (this.memberCache.size > 5000) {
      const now = Date.now();
      for (const [key, value] of this.memberCache) {
        if (now >= value.expiresAt) this.memberCache.delete(key);
      }
    }

    return allowed;
  }

  entry(discordId) {
    const entry = this.entries.get(String(discordId));
    if (!entry) throw new Error('This Discord user is not allowed to use the bot.');
    return entry;
  }

  isLinked(discordId) {
    return this.entry(discordId).linked;
  }

  isUnlocked(discordId) {
    const entry = this.entry(discordId);
    return entry.linked && entry.unlocked && entry.vault.isUnlocked();
  }

  // True when this vault was unlocked with the MASTER_KEY-derived owner key.
  // The owner has no separate recovery key in that case, so /lock would leave
  // the vault locked until the next restart.
  usesMasterKey(discordId) {
    const entry = this.entry(discordId);
    return Boolean(
      entry.unlocked &&
        Buffer.isBuffer(entry.key) &&
        entry.key.length === this.ownerKey.length &&
        entry.key.equals(this.ownerKey)
    );
  }

  getTokenManager(discordId) {
    const entry = this.entry(discordId);
    if (!entry.linked) throw new NotLinkedError();
    if (!this.isUnlocked(discordId)) throw new VaultLockedError();
    return entry.tokenManager;
  }

  getClaimRunner(discordId) {
    const entry = this.entry(discordId);
    if (!entry.linked) throw new NotLinkedError();
    if (!this.isUnlocked(discordId)) throw new VaultLockedError();
    return entry.claimRunner;
  }

  getAccountSummary(discordId) {
    const entry = this.entry(discordId);
    if (!entry.linked) return null;

    if (!this.isUnlocked(discordId)) {
      return {
        linked: true,
        unlocked: false,
        displayName: null,
        accountId: null,
        linkedAt: null,
        clientId: null
      };
    }

    return {
      linked: true,
      unlocked: true,
      displayName: entry.displayName || 'Unknown',
      accountId: entry.accountId,
      linkedAt: entry.linkedAt,
      clientId: entry.clientId
    };
  }

  async initialize() {
    await this.initializeLocal();
    await this.restoreFromDiscord();
    await this.notifyLockedUsers();
    this.started = true;
  }

  async initializeLocal() {
    fs.mkdirSync(this.accountsDir, { recursive: true, mode: 0o700 });
    this._discoverLocalEntries();
    await this._migrateLegacyOwner();

    for (const entry of this.entries.values()) {
      entry.linked = entry.vault.exists();
      if (entry.discordId === this.config.discord.ownerId && entry.linked) {
        try {
          entry.vault.unlock(this.ownerKey);
          const record = entry.vault.load();
          this._applyRecord(entry, record);
          entry.unlocked = true;
          entry.key = this.ownerKey;
          logger.info('Owner Epic vault unlocked automatically.');
        } catch (err) {
          entry.vault.lock();
          entry.unlocked = false;
          entry.key = null;
          logger.warn('Could not auto-unlock the owner Epic vault', errorInfo(err));
        }
      }
    }
  }

  // Local vault files are the only record of members who linked before a
  // restart on hosts with a persistent disk. On Render they are recreated
  // lazily from each member's own DM backup on their next command.
  _discoverLocalEntries() {
    let files = [];
    try {
      files = fs.readdirSync(this.accountsDir);
    } catch (err) {
      logger.warn('Could not scan the accounts directory', errorInfo(err));
      return;
    }

    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const discordId = file.slice(0, -5);
      if (!/^\d{5,25}$/.test(discordId) || this.entries.has(discordId)) continue;
      const entry = this._newEntry(discordId);
      this.entries.set(entry.discordId, entry);
    }
  }

  async _migrateLegacyOwner() {
    const owner = this.entry(this.config.discord.ownerId);
    if (owner.vault.exists()) return;
    if (!fs.existsSync(this.config.secretsFile)) return;

    try {
      const legacy = new SecretsStore(this.config.secretsFile, this.config.masterKey);
      const record = legacy.load();
      if (!record) return;

      this._attachVault(owner, this.ownerKey);
      // Do not back this up yet: restoreFromDiscord may find a newer backup
      // encrypted with a recovery key the owner chose. If there is no remote
      // backup, ensureBackups() writes this migrated copy afterwards.
      owner.skipNextBackup = true;
      owner.vault.save(record);
      this._applyRecord(owner, record);
      owner.unlocked = true;
      logger.info('Migrated the legacy Epic account into the owner vault.');
    } catch (err) {
      logger.error('Could not migrate the legacy Epic account', errorInfo(err));
    }
  }

  async _findVaultMessage(dm, discordId) {
    let before;
    for (let page = 0; page < 5; page += 1) {
      const messages = await dm.messages.fetch({ limit: 100, before });
      if (!messages || messages.size === 0) break;

      for (const message of messages.values()) {
        if (parseVaultMessage(message.content, discordId)) return message;
      }

      if (messages.size < 100) break;
      before = messages.last()?.id;
      if (!before) break;
    }

    // Old backups may be further back than 500 messages in a busy DM. The bot
    // pins its backup, so check pins as a durable fallback.
    try {
      const pinned = await dm.messages.fetchPinned();
      for (const message of pinned.values()) {
        if (parseVaultMessage(message.content, discordId)) return message;
      }
    } catch {
      // Pinned messages may be unavailable in some DM states.
    }

    return null;
  }

  async _restoreEntryFromDiscord(entry) {
    const version = entry.linkVersion;
    const user = await this.client.users.fetch(entry.discordId);
    const dm = await user.createDM();
    const message = await this._findVaultMessage(dm, entry.discordId);

    // A /login, /logout, or /login force:true may have completed while the
    // Discord request was in flight. Never overwrite that newer vault with an
    // older DM backup.
    if (entry.linkVersion !== version) return;

    if (!message) {
      entry.vaultMessageId = null;
      return;
    }

    const remote = parseVaultMessage(message.content, entry.discordId);
    if (!remote) return;

    entry.vaultMessageId = message.id;
    let local = null;
    try {
      local = entry.vault.getEnvelope();
    } catch (err) {
      logger.warn('Could not read the local vault', errorInfo(err));
    }

    // The DM message is the durable copy. A local file is either the same
    // envelope or a just-migrated legacy secret that may be stale (Render
    // recreates data/secrets.json from an old env var on every boot), so the
    // DM copy always wins unless every encrypted field is identical. Do not
    // trust updatedAt alone: two envelopes can share a millisecond.
    const sameEnvelope =
      local &&
      local.v === remote.v &&
      local.alg === remote.alg &&
      local.iv === remote.iv &&
      local.tag === remote.tag &&
      local.data === remote.data;

    if (!sameEnvelope) {
      entry.vault.setEnvelope(remote);
      entry.linked = true;
      logger.info('Restored an encrypted Epic vault from a Discord DM backup.');
    }
  }

  async restoreFromDiscord() {
    const ready = await waitForReady(this.client, 60000);
    if (!ready) {
      logger.warn('Discord was not ready; encrypted vault backups were not restored.');
      return;
    }

    for (const entry of this.entries.values()) {
      let lastError = null;
      for (let attempt = 0; attempt <= this.restoreRetryDelaysMs.length; attempt += 1) {
        if (attempt > 0) await sleep(this.restoreRetryDelaysMs[attempt - 1]);
        try {
          await this._restoreEntryFromDiscord(entry);
          lastError = null;
          break;
        } catch (err) {
          lastError = err;
        }
      }

      if (lastError) {
        this.restoreFailed.add(entry.discordId);
        logger.warn('Could not restore a vault from Discord DMs', errorInfo(lastError));
      } else {
        this.restoreFailed.delete(entry.discordId);
      }
    }

    // The owner's key is derived from MASTER_KEY and can be unlocked without
    // user interaction. Other users must run /unlock after a restart.
    const owner = this.entry(this.config.discord.ownerId);
    if (owner.vault.exists()) {
      try {
        if (!owner.unlocked) owner.vault.unlock(this.ownerKey);
        const record = owner.vault.load();
        this._applyRecord(owner, record);
        owner.unlocked = true;
        owner.key = this.ownerKey;
      } catch (err) {
        owner.vault.lock();
        owner.unlocked = false;
        owner.key = null;
        logger.info(
          'The owner vault needs its recovery key (it was not encrypted with MASTER_KEY).'
        );
        logger.debug('Owner vault unlock detail', errorInfo(err));
      }
    }

    await this.ensureBackups();
  }

  hasPendingRestores() {
    return this.restoreFailed.size > 0;
  }

  async ensureBackups() {
    if (!this.client?.isReady()) return;

    for (const entry of this.entries.values()) {
      if (!entry.linked || entry.vaultMessageId) continue;
      try {
        const envelope = entry.vault.getEnvelope();
        if (envelope) await this._backupVault(entry, envelope);
      } catch (err) {
        logger.warn('Could not create a Discord DM vault backup', errorInfo(err));
      }
    }
  }

  async _backupVault(entry, envelope) {
    if (entry.skipNextBackup) {
      entry.skipNextBackup = false;
      return null;
    }

    if (!this.client?.isReady()) {
      throw new VaultError('Discord is not ready, so the encrypted DM backup could not be written.');
    }

    const content = vaultMessageContent(entry.discordId, envelope);
    const user = await this.client.users.fetch(entry.discordId);
    const dm = await user.createDM();
    const message = await dm.send({
      content,
      allowedMentions: { parse: [] }
    });

    try {
      await message.pin();
    } catch {
      // Pinning is a convenience; the recent-message search still works.
    }

    const previous = entry.vaultMessageId;
    entry.vaultMessageId = message.id;

    if (previous && previous !== message.id) {
      try {
        const old = await dm.messages.fetch(previous);
        await old.delete();
      } catch {
        // The old backup may already be gone.
      }
    }

    logger.info('Encrypted Epic vault backed up to Discord DMs.');
    return message.id;
  }

  async _deleteVaultBackup(entry) {
    const messageId = entry.vaultMessageId;
    entry.vaultMessageId = null;
    if (!messageId || !this.client?.isReady()) return;

    try {
      const user = await this.client.users.fetch(entry.discordId);
      const dm = await user.createDM();
      const message = await dm.messages.fetch(messageId);
      await message.delete();
    } catch {
      // The user may have deleted the backup already.
    }
  }

  async login(discordId, { code, keyText = null, force = false } = {}) {
    const entry = this.entry(discordId);
    const warnings = [];

    if (entry.linked && !force) {
      throw new Error(
        'An Epic account is already linked to you. Run /logout first, or /login force:true to replace it.'
      );
    }

    const key = keyText ? parseKey(keyText) : generateKey();
    const generated = !keyText;

    // Validate the new code and create the new device auth BEFORE touching the
    // old account. A bad/expired code must never unlink a working account.
    const tempStore = new MemoryStore();
    const tempManager = new TokenManager(tempStore);
    const record = await tempManager.loginWithCode(code);

    if (entry.linked && force) {
      if (this.isUnlocked(discordId)) {
        try {
          const result = await this.logout(discordId, { quiet: true });
          warnings.push(...(result.warnings || []));
        } catch (err) {
          warnings.push(`Could not revoke the previous Epic login: ${err.message}`);
        }
      } else {
        warnings.push(
          'The previous vault was locked, so its Epic device authorization could not be revoked. ' +
            'You can revoke it in your Epic account settings.'
        );
        await entry.vault.delete();
        entry.linked = false;
        entry.unlocked = false;
      }
    }

    // Invalidate any startup restore that is still in flight.
    entry.linkVersion += 1;
    this._attachVault(entry, key);
    entry.vault.save(record);

    try {
      await entry.vault.flush();
    } catch (err) {
      await entry.vault.delete();
      entry.linked = false;
      entry.unlocked = false;
      entry.key = null;
      throw new Error(
        `Epic linked successfully, but the encrypted backup could not be sent to your DMs (${err.message}). ` +
          'Enable DMs from server members and run /login again.'
      );
    }

    this._applyRecord(entry, record);
    entry.unlocked = true;
    entry.key = key;
    if (tempManager.cache) entry.tokenManager.prime(tempManager.cache);

    logger.info('Epic account linked to a user vault.');

    return {
      record: {
        accountId: record.accountId,
        displayName: record.displayName || 'Unknown',
        linkedAt: record.linkedAt
      },
      recoveryKey: generated ? encodeKey(key) : null,
      generated,
      warnings
    };
  }

  async unlock(discordId, keyText) {
    const entry = this.entry(discordId);
    if (!entry.vault.exists()) {
      throw new NotLinkedError();
    }
    if (this.isUnlocked(discordId)) {
      return { alreadyUnlocked: true, summary: this.getAccountSummary(discordId) };
    }

    const key = parseKey(keyText);
    try {
      entry.vault.unlock(key);
      const record = entry.vault.load();
      this._applyRecord(entry, record);
      entry.key = key;
      entry.unlocked = true;
      entry.tokenManager.invalidate();
      logger.info('An Epic vault was unlocked by its owner.');
      return { alreadyUnlocked: false, summary: this.getAccountSummary(discordId) };
    } catch (err) {
      entry.vault.lock();
      entry.key = null;
      entry.unlocked = false;
      throw err;
    }
  }

  lock(discordId) {
    const entry = this.entry(discordId);
    if (!entry.linked) throw new NotLinkedError();

    entry.vault.lock();
    entry.tokenManager.invalidate();
    entry.key = null;
    entry.unlocked = false;
    entry.displayName = null;
    entry.accountId = null;
    entry.linkedAt = null;
    entry.clientId = null;
    return { locked: true };
  }

  async logout(discordId, { quiet = false } = {}) {
    const entry = this.entry(discordId);
    if (!entry.linked) throw new NotLinkedError();
    if (!this.isUnlocked(discordId)) throw new VaultLockedError();

    // A logout must not be undone by a startup restore that is mid-flight.
    entry.linkVersion += 1;
    const result = await entry.tokenManager.logout();
    await entry.vault.flush();

    entry.linked = false;
    entry.unlocked = false;
    entry.key = null;
    entry.tokenManager.invalidate();
    entry.displayName = null;
    entry.accountId = null;
    entry.linkedAt = null;
    entry.clientId = null;
    entry.vaultMessageId = null;

    if (!quiet) logger.info('A user unlinked their Epic account.');
    return result;
  }

  // Deleting a locked vault cannot revoke the Epic device auth because the
  // device secret is encrypted. Warn the user so they can revoke it in Epic.
  async deleteLocked(discordId) {
    const entry = this.entry(discordId);
    if (!entry.linked) throw new NotLinkedError();
    entry.linkVersion += 1;
    if (this.isUnlocked(discordId)) {
      throw new Error('This vault is unlocked. Use /logout to revoke the Epic login properly.');
    }

    await entry.vault.delete();
    entry.tokenManager.invalidate();
    entry.linked = false;
    entry.unlocked = false;
    entry.key = null;
    entry.displayName = null;
    entry.accountId = null;
    entry.linkedAt = null;
    entry.clientId = null;
    entry.vaultMessageId = null;

    logger.info('A locked Epic vault was deleted by its owner.');

    return {
      removed: true,
      warnings: [
        'The Epic device login could not be revoked because the vault was locked. ' +
          'Revoke it at https://www.epicgames.com/account/apps if you want to be sure.'
      ]
    };
  }

  _todayUtc() {
    return new Date().toISOString().slice(0, 10);
  }

  _shouldNotify(entry, summary, force) {
    if (force) return 'direct';
    if (summary.status === 'dry_run') return false;

    const now = Date.now();
    // The daily digest date is only marked after a successful delivery, so a
    // Discord outage cannot silently consume the one digest for the day.
    const daily = () => {
      if (!this.config.claim.dailyDigest) return false;
      return entry.lastDigestDate !== this._todayUtc() ? 'digest' : false;
    };

    // Real progress is always worth a DM.
    if (summary.claimed.length > 0) return 'direct';

    // Persistent failures (for example one bad offer) must not DM every
    // 10 minutes. Notify when the failure set changes, or at most hourly.
    if (summary.failed.length > 0) {
      const signature = summary.failed
        .map((item) => item.offerId || item.label || 'unknown')
        .sort()
        .join('|');
      const changed = signature !== entry.lastFailureSignature;
      const cooldownPassed = now - entry.lastFailureNoticeAt >= 60 * 60 * 1000;

      if (changed || cooldownPassed) {
        entry.lastFailureSignature = signature;
        entry.lastFailureNoticeAt = now;
        return 'direct';
      }
      return daily();
    }

    if (summary.status === 'error') {
      if (now - entry.lastErrorNoticeAt >= 60 * 60 * 1000) {
        entry.lastErrorNoticeAt = now;
        return 'direct';
      }
      return daily();
    }

    return daily();
  }

  async _notifyLocked(entry) {
    const now = Date.now();
    const cooldown = this.config.claim.lockedReminderHours * 60 * 60 * 1000;
    if (now - entry.lastLockedNoticeAt < cooldown) return;
    entry.lastLockedNoticeAt = now;

    const payload = {
      content:
        '🔒 Your Epic vault is locked, so automatic Pirate Shop claims are paused. ' +
        'Run `/unlock` with the recovery key you saved when you linked the account. ' +
        'The bot cannot recover that key for you.'
    };

    const delivery = await deliverPayload({
      client: this.client,
      config: this.config,
      payload,
      recipientId: entry.discordId,
      allowChannelFallback: false
    });

    if (!delivery.sent) {
      logger.warn('Could not send a vault-locked reminder', { error: delivery.error });
    }
  }

  async notifyLockedUsers() {
    for (const entry of this.entries.values()) {
      if (entry.linked && !this.isUnlocked(entry.discordId)) {
        await this._notifyLocked(entry);
      }
    }
  }

  async runClaimCycle({ source = 'cron10', force = false } = {}) {
    if (this.cycle) {
      return { skipped: true, reason: 'cycle_running' };
    }

    this.cycle = this._runClaimCycle({ source, force }).finally(() => {
      this.cycle = null;
    });
    return this.cycle;
  }

  // Wait until no full claim cycle is running. The scheduler uses this to turn
  // a tick that arrived mid-cycle into one deferred catch-up run instead of
  // silently dropping it.
  async waitForIdle(timeoutMs = 30 * 60 * 1000) {
    const deadline = Date.now() + timeoutMs;
    while (this.cycle) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      try {
        await Promise.race([this.cycle, sleep(Math.min(5000, remaining))]);
      } catch {
        // A failed cycle records its own error; waiters only need it to end.
      }
    }
    return true;
  }

  async _waitForEntryIdle(entry, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (entry.claimRunner.isRunning()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await sleep(Math.min(2000, remaining));
    }
    return true;
  }

  // Run one account's token check + claim pass outside the global cycle. Used
  // for an immediate check after /login or /unlock. The per-account runner
  // still guards against overlapping with the scheduled cycle.
  async runAccountCheck(discordId, { source = 'manual', force = false } = {}) {
    if (this.config.claim.autoClaimEnabled === false) {
      return { skipped: true, reason: 'auto_claim_disabled' };
    }

    let entry;
    try {
      entry = this.entry(discordId);
    } catch (err) {
      return { skipped: true, reason: 'unauthorized', error: err.message };
    }

    try {
      return await this._runForEntry(entry, { source, force });
    } catch (err) {
      logger.error('Immediate account check crashed', errorInfo(err));
      return { discordId: entry.discordId, error: err.message };
    }
  }

  // Automatic claim cycles also stop for someone who is no longer a member of
  // the configured server (subject to the same short membership cache).
  async _isAllowedNow(discordId) {
    const id = String(discordId);
    const guildMode = Boolean(
      this.config.discord.allowGuildMembers && this.config.discord.guildId
    );
    if (!guildMode) return true;
    if (id === String(this.config.discord.ownerId)) return true;
    return this._isGuildMember(id);
  }

  async _runForEntry(entry, { source, force }) {
    if (!(await this._isAllowedNow(entry.discordId))) {
      return { discordId: entry.discordId, skipped: 'not_member' };
    }

    if (!entry.linked) {
      return { discordId: entry.discordId, skipped: 'unlinked' };
    }

    if (!this.isUnlocked(entry.discordId)) {
      try {
        await this._notifyLocked(entry);
      } catch (err) {
        logger.warn('Could not send a vault-locked reminder', { error: err.message });
      }
      return { discordId: entry.discordId, skipped: 'locked' };
    }

    if (entry.claimRunner.isRunning()) {
      logger.warn('Skipped a claim because that account is already claiming.');
      return { discordId: entry.discordId, skipped: 'busy' };
    }

    let result;
    try {
      result = await entry.claimRunner.run({ source });
    } catch (err) {
      logger.error('Claim run crashed', errorInfo(err));
      return { discordId: entry.discordId, error: err.message };
    }

    if (!result.started) {
      return { discordId: entry.discordId, skipped: result.reason || 'busy' };
    }

    const summary = result.summary;
    try {
      recordRun(this.state, summary, entry.discordId);
    } catch (err) {
      logger.warn('Could not record a claim run', { error: err.message });
    }

    const notification = this._shouldNotify(entry, summary, force);
    if (notification) {
      try {
        const delivery = await deliverPayload({
          client: this.client,
          config: this.config,
          payload: buildSummaryPayload(summary),
          recipientId: entry.discordId,
          allowChannelFallback: entry.discordId === this.config.discord.ownerId
        });

        if (!delivery.sent) {
          logger.warn('Claim summary delivery failed', { error: delivery.error });
        } else if (notification === 'digest') {
          entry.lastDigestDate = this._todayUtc();
        }
      } catch (err) {
        logger.warn('Claim summary delivery failed', { error: err.message });
      }
    }

    return { discordId: entry.discordId, summary };
  }

  async _runEntrySafely(entry, options) {
    try {
      return await this._runForEntry(entry, options);
    } catch (err) {
      // A single account must never stop the remaining linked accounts from
      // being checked. _runForEntry catches expected failures; this is the
      // last line of defence.
      logger.error('Account cycle entry crashed', errorInfo(err));
      return { discordId: entry.discordId, error: err.message };
    }
  }

  async _runClaimCycle({ source, force }) {
    const summaries = [];

    for (const entry of this.entries.values()) {
      let outcome = await this._runEntrySafely(entry, { source, force });

      // An immediate check after /login or /unlock can still be using this
      // account when the scheduled tick arrives. Do not let that account lose
      // its 10-minute check: wait for the earlier run to finish, then check
      // again so offers added in the meantime are not skipped.
      if (outcome.skipped === 'busy') {
        const idle = await this._waitForEntryIdle(entry, 10 * 60 * 1000);
        if (idle) {
          outcome = await this._runEntrySafely(entry, {
            source: `${source}-retry`,
            force
          });
        } else {
          logger.warn(
            'An account stayed busy for too long; its check will run again next cycle.'
          );
        }
      }

      summaries.push(outcome);

      // Only space out accounts that actually contacted Epic.
      if (!outcome.skipped && Number(this.config.claim.accountGapMs) > 0) {
        await sleep(this.config.claim.accountGapMs);
      }
    }

    this.state.lastCycleAt = new Date().toISOString();
    if (typeof this.state.persist === 'function') {
      this.state.persist({
        lastCycleAt: this.state.lastCycleAt
      });
    }

    const claimed = summaries.reduce(
      (total, item) => total + (item.summary?.claimed?.length || 0),
      0
    );
    logger.info(
      `Claim cycle (${source}) finished: ${summaries.length} account(s), ${claimed} claimed.`
    );

    return { summaries };
  }

  getHealthSummary() {
    const entries = [...this.entries.values()];
    return {
      known: entries.length,
      linked: entries.filter((entry) => entry.linked).length,
      unlocked: entries.filter((entry) => entry.linked && entry.unlocked).length,
      guildAccess: Boolean(
        this.config.discord.allowGuildMembers && this.config.discord.guildId
      ),
      claiming:
        Boolean(this.cycle) ||
        entries.some((entry) => Boolean(entry.claimRunner?.isRunning()))
    };
  }

  shutdown() {
    for (const entry of this.entries.values()) {
      if (entry.vault) entry.vault.lock();
      if (entry.tokenManager) entry.tokenManager.invalidate();
      entry.unlocked = false;
      entry.key = null;
    }
  }
}

module.exports = {
  AccountManager,
  VaultLockedError,
  MemoryStore
};
