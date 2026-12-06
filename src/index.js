'use strict';

const { Client, Events, GatewayIntentBits } = require('discord.js');

const { loadEnvFromBase64, materializeSecrets } = require('./bootstrap-env');

// On Render (and similar hosts) the whole .env is provided as one env var.
// This must run before ./config reads process.env.
loadEnvFromBase64();

const config = require('./config');
const { logger, errorInfo } = require('./logger');
const { SecretsStore } = require('./secrets');
const { TokenManager } = require('./epic/auth');
const { ClaimRunner } = require('./claim/runner');
const { startDailyJob, executeClaim } = require('./claim/daily');
const { attachHandlers } = require('./discord/handlers');
const { registerCommands } = require('./discord/commands');
const { createWebServer } = require('./web/server');
const { buildOnlineEmbed } = require('./discord/embeds');
const { deliverPayload } = require('./discord/notify');
const { loadRuntime, saveRuntime } = require('./runtime');

// Render's filesystem is ephemeral. Recreate the encrypted device auth from
// the environment before the token manager is constructed.
materializeSecrets(config.dataDir, config.secretsFile);

const runtime = loadRuntime(config.dataDir);
const restarts = Number.parseInt(process.env.SUPERVISOR_RESTARTS || '0', 10) || 0;

const state = {
  startedAt: new Date().toISOString(),
  lastClaimAt: runtime.lastClaimAt || null,
  lastClaim: null,
  lastCronAt: null,
  lastCronStatus: null,
  nextCronAt: null,
  lastError: null,
  persist: (patch) => saveRuntime(config.dataDir, patch)
};

const secretsStore = new SecretsStore(config.secretsFile, config.masterKey);
const tokenManager = new TokenManager(secretsStore);
const claimRunner = new ClaimRunner({ tokenManager });

// If the PC was off during the shop reset, the cron never fired. Run a
// catch-up claim after startup when the last claim is more than 6 hours old.
const CATCH_UP_AFTER_MS = 6 * 60 * 60 * 1000;
const lastClaimMs = state.lastClaimAt ? new Date(state.lastClaimAt).getTime() : 0;
const catchUp =
  config.claim.autoClaimEnabled &&
  tokenManager.isLinked() &&
  (!lastClaimMs || Date.now() - lastClaimMs > CATCH_UP_AFTER_MS);

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
attachHandlers(client, { client, config, tokenManager, claimRunner, state });

const app = createWebServer({ config, state, claimRunner, tokenManager, client });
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

// Schedule immediately: the daily run should not depend on Discord being ready.
// Notifications wait for the client when needed.
startDailyJob({ client, config, state, claimRunner, tokenManager });

client.once(Events.ClientReady, async (readyClient) => {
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

  // Tell the owner the bot is back. Throttled so a crash loop cannot spam.
  const noticeAge = runtime.lastStartupNoticeAt
    ? Date.now() - new Date(runtime.lastStartupNoticeAt).getTime()
    : Infinity;
  if (noticeAge > 15 * 60 * 1000) {
    runtime.lastStartupNoticeAt = new Date().toISOString();
    saveRuntime(config.dataDir, { lastStartupNoticeAt: runtime.lastStartupNoticeAt });

    deliverPayload({
      client,
      config,
      payload: {
        embeds: [
          buildOnlineEmbed({
            linked: tokenManager.isLinked(),
            nextCronAt: state.nextCronAt,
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

  if (catchUp) {
    logger.info('Startup catch-up claim scheduled (last claim is older than 6 hours).');
    executeClaim({
      client,
      config,
      state,
      claimRunner,
      tokenManager,
      source: 'startup',
      initialDelayMs: 15000
    }).catch((err) => logger.error('Startup catch-up claim failed', errorInfo(err)));
  }
});

client.on(Events.Error, (err) => logger.error('Discord client error', errorInfo(err)));
client.on(Events.Warn, (message) => logger.warn(`Discord warning: ${message}`));

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`Shutting down (${signal})...`);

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
