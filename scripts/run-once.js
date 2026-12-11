'use strict';

// One-shot owner claim used by GitHub Actions as a fallback when the Render
// service is unhealthy. It restores the owner's encrypted vault from their
// Discord DM backup (or migrates the legacy secrets file on first run), claims
// once, DMs the owner, and exits. Other users' vaults are never unlocked here.

const { Client, GatewayIntentBits } = require('discord.js');
const config = require('../src/config');
const { logger, errorInfo } = require('../src/logger');
const { AccountManager } = require('../src/accounts');
const { buildSummaryPayload, buildErrorEmbed } = require('../src/discord/embeds');
const { deliverPayload, waitForReady } = require('../src/discord/notify');
const { formatDuration } = require('../src/util');

const initialDelayMs = Number.parseInt(process.env.CLAIM_INITIAL_DELAY_MS || '15000', 10);

async function destroyClient(client) {
  try {
    await client.destroy();
  } catch {
    // The process is about to exit.
  }
}

async function deliver(client, payload) {
  const delivery = await deliverPayload({
    client,
    config,
    payload,
    recipientId: config.discord.ownerId,
    allowChannelFallback: true
  });
  if (!delivery.sent) throw new Error(`Discord delivery failed: ${delivery.error}`);
  logger.info(`Claim summary delivered via ${delivery.via}.`);
}

async function main() {
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  const accounts = new AccountManager({
    client,
    config,
    state: { persist: () => {} }
  });

  try {
    await client.login(config.discord.token);
    if (!(await waitForReady(client, 60000))) {
      throw new Error('Discord did not become ready.');
    }

    await accounts.initializeLocal();
    await accounts.restoreFromDiscord();

    const ownerId = config.discord.ownerId;
    if (!accounts.isLinked(ownerId)) {
      throw new Error('No owner Epic vault or legacy account is available. Run /login first.');
    }
    if (!accounts.isUnlocked(ownerId)) {
      throw new Error(
        'The owner vault is locked with a recovery key, so the cloud fallback cannot use it. ' +
          'Run /unlock in the bot or use /login force:true to migrate to the MASTER_KEY vault.'
      );
    }

    const runner = accounts.getClaimRunner(ownerId);
    logger.info(`Cloud fallback claim starting (delay ${initialDelayMs}ms).`);

    const result = await runner.run({ source: 'cloud', initialDelayMs });
    if (!result.started) throw new Error(`Claim did not start: ${result.reason}`);

    const summary = result.summary;
    await deliver(client, buildSummaryPayload(summary));

    logger.info(
      `Cloud fallback ${summary.status}: ${summary.claimed.length} claimed, ` +
        `${summary.failed.length} failed (${formatDuration(summary.durationMs)}).`
    );

    console.log(
      JSON.stringify(
        {
          status: summary.status,
          claimed: summary.claimed.length,
          failed: summary.failed.length,
          error: summary.error,
          pirate: summary.pirate
            ? {
                active: summary.pirate.active,
                source: summary.pirate.source,
                expiration: summary.pirate.expiration
              }
            : null,
          inventory: summary.inventory,
          shopExpiresAt: summary.shopExpiresAt
        },
        null,
        2
      )
    );

    if (summary.status === 'error') process.exitCode = 1;
  } finally {
    accounts.shutdown();
    await destroyClient(client);
  }
}

main().catch(async (err) => {
  logger.error('Cloud fallback claim failed', errorInfo(err));

  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  try {
    await client.login(config.discord.token);
    await deliver(client, {
      embeds: [buildErrorEmbed('Scheduled cloud claim failed', err.message)]
    });
  } catch (notifyErr) {
    logger.error('Could not send failure notification', errorInfo(notifyErr));
  } finally {
    await destroyClient(client);
  }

  process.exitCode = 1;
});
