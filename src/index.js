'use strict';

const { Client, Events, GatewayIntentBits } = require('discord.js');

const { loadEnvFromBase64, materializeSecrets } = require('./bootstrap-env');

// On Render (and similar hosts) the whole .env is provided as one env var.
// This must run before ./config reads process.env.
loadEnvFromBase64();

const config = require('./config');
const { logger, errorInfo } = require('./logger');
const { AccountManager } = require('./accounts');
const { startClaimScheduler } = require('./claim/scheduler');
const { attachHandlers } = require('./discord/handlers');
const { registerCommands } = require('./discord/commands');
const { createWebServer } = require('./web/server');
const { buildOnlineEmbed } = require('./discord/embeds');
const { deliverPayload } = require('./discord/notify');
const { loadRuntime, saveRuntime } = require('./runtime');

// Render's filesystem is ephemeral. Recreate the legacy encrypted device auth
// so the owner's account can be migrated into a per-user vault. The DM backup
// is authoritative after that.
materializeSecrets(config.dataDir, config.secretsFile);

const runtime = loadRuntime(config.dataDir);
const restarts = Number.parseInt(process.env.SUPERVISOR_RESTARTS || '0', 10) || 0;

const state = {
  startedAt: new Date().toISOString(),
  lastClaimAt: runtime.lastClaimAt || null,
  lastClaim: null,
  lastCronAt: runtime.lastCycleAt || null,
  lastCronStatus: runtime.lastClaimStatus || null,
  lastCycleAt: runtime.lastCycleAt || null,
  nextCronAt: runtime.nextClaimAt || null,
  nextClaimAt: runtime.nextClaimAt || null,
  lastError: null,
  persist: (patch) => saveRuntime(config.dataDir, patch)
};

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const accounts = new AccountManager({ client, config, state });

attachHandlers(client, { client, config, accounts, state });

const app = createWebServer({ config, state, accounts, client });
const server = app.listen(config.port, '0.0.0.0', () => {
  logger.info(`Health server listening on 0.0.0.0:${config.port} (GET /health).`);
});

// Render spins a free web service down after 15 minutes without inbound
// traffic. Ping our own public URL so the bot stays online.
function startRenderKeepAlive() {
  const externalUrl = process.env.RENDER_EXTERNAL_URL;
  if (!externalUrl) return;

  const url = `${externalUrl.replace(/\/+$/, '')}/health`;
  const ping = () => {
    fetch(url, { signal: AbortSignal.timeout(15000) })
      .then((response) => {
        if (!response.ok) logger.warn(`Keep-alive ping returned HTTP ${response.status}.`);
      })
      .catch((err) => logger.warn('Keep-alive ping failed', errorInfo(err)));
  };

  setTimeout(ping, 30000).unref();
  setInterval(ping, 10 * 60 * 1000).unref();
  logger.info('Render keep-alive pings enabled.');
}

startRenderKeepAlive();

let scheduler = null;
let startupNoticeSent = false;

async function onReady(readyClient) {
  logger.info(`Discord bot ready as ${readyClient.user.tag}.`);

  try {
    const result = await registerCommands(readyClient, config);
    logger.info(
      `Registered ${result.count} slash command(s) in ${result.scope}` +
        `${result.guildId ? ` ${result.guildId}` : ''}.`
    );
  } catch (err) {
    logger.error('Failed to register slash commands', errorInfo(err));
  }

  // Restore encrypted vaults from each user's DM backup, auto-unlock the
  // owner's MASTER_KEY-derived vault, and send locked reminders.
  try {
    await accounts.initialize();
  } catch (err) {
    logger.error('Account initialization failed; continuing with local vaults', errorInfo(err));
  }

  // A transient Discord REST failure can leave a vault unrestored at startup.
  // Without this retry the owner would miss every claim until the next deploy.
  if (accounts.hasPendingRestores?.()) {
    let attempt = 0;
    const retryRestore = async () => {
      const before = accounts.getHealthSummary();
      try {
        await accounts.restoreFromDiscord();
      } catch (err) {
        logger.warn('Vault restore retry failed', errorInfo(err));
      }

      if (!accounts.hasPendingRestores()) {
        const after = accounts.getHealthSummary();
        logger.info('Encrypted vault restore retry succeeded.');
        if (after.unlocked > before.unlocked && scheduler?.runNow) {
          scheduler
            .runNow('startup-restore')
            .catch((err) => logger.error('Post-restore claim cycle failed', errorInfo(err)));
        }
        return;
      }

      attempt += 1;
      if (attempt >= 3) {
        logger.error(
          'Vault restore still failing after retries; automatic claims stay paused until the next restart.'
        );
        return;
      }
      setTimeout(retryRestore, attempt === 1 ? 5 * 60 * 1000 : 15 * 60 * 1000).unref();
    };
    setTimeout(retryRestore, 5 * 60 * 1000).unref();
    logger.warn('Some encrypted vaults could not be restored; a retry is scheduled.');
  }

  const health = accounts.getHealthSummary();
  const lastActivityMs = new Date(
    state.lastCycleAt || state.lastClaimAt || 0
  ).getTime();
  const catchUp =
    config.claim.autoClaimEnabled &&
    health.unlocked > 0 &&
    (!lastActivityMs || Date.now() - lastActivityMs > 5 * 60 * 1000);

  // Start the 10-minute cycle once Discord and the vaults are ready. Claims for
  // locked accounts are skipped; the scheduler never touches other users' keys.
  if (!scheduler) {
    scheduler = startClaimScheduler({ accounts, config, state });

    if (catchUp && scheduler?.runNow) {
      logger.info('Startup claim catch-up scheduled after the last cycle gap.');
      setTimeout(() => {
        scheduler
          .runNow('startup')
          .catch((err) => logger.error('Startup claim cycle failed', errorInfo(err)));
      }, config.claim.startupClaimDelayMs).unref();
    }
  } else if (scheduler.runNow && catchUp) {
    setTimeout(() => {
      scheduler
        .runNow('startup')
        .catch((err) => logger.error('Startup claim cycle failed', errorInfo(err)));
    }, config.claim.startupClaimDelayMs).unref();
  }

  // The scheduler owns the next-run estimate and keeps it aligned with the
  // cron minute list; do not overwrite it with now + interval here.

  if (startupNoticeSent) return;

  const noticeAge = runtime.lastStartupNoticeAt
    ? Date.now() - new Date(runtime.lastStartupNoticeAt).getTime()
    : Infinity;
  if (noticeAge <= 15 * 60 * 1000) return;

  startupNoticeSent = true;
  runtime.lastStartupNoticeAt = new Date().toISOString();
  saveRuntime(config.dataDir, { lastStartupNoticeAt: runtime.lastStartupNoticeAt });

  deliverPayload({
    client,
    config,
    payload: {
      embeds: [
        buildOnlineEmbed({
          linkedCount: health.linked,
          unlockedCount: health.unlocked,
          authorizedCount: health.authorized,
          nextClaimAt: state.nextClaimAt,
          lastClaimAt: state.lastClaimAt,
          restarts,
          catchUp
        })
      ]
    }
  })
    .then((delivery) => {
      if (!delivery.sent) logger.warn(`Startup DM not delivered: ${delivery.error}`);
      else logger.info(`Startup notification delivered via ${delivery.via}.`);
    })
    .catch((err) => logger.warn('Startup DM failed', errorInfo(err)));
}

client.once(Events.ClientReady, (readyClient) => {
  onReady(readyClient).catch((err) => logger.error('Discord ready handler failed', errorInfo(err)));
});

client.on(Events.Error, (err) => logger.error('Discord client error', errorInfo(err)));
client.on(Events.Warn, (message) => logger.warn(`Discord warning: ${message}`));

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`Shutting down (${signal})...`);

  try {
    if (scheduler?.task) scheduler.task.stop();
  } catch {
    // The scheduler may not be running.
  }

  try {
    accounts.shutdown();
  } catch (err) {
    logger.warn('Account shutdown error', errorInfo(err));
  }

  try {
    await client.destroy();
  } catch (err) {
    logger.warn('Discord client shutdown error', errorInfo(err));
  }

  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 8000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection', errorInfo(reason));
});
process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception', errorInfo(err));
  shutdown('uncaughtException');
});

client.login(config.discord.token).catch((err) => {
  logger.error('Discord login failed', errorInfo(err));
  setTimeout(() => process.exit(1), 1000).unref();
});
