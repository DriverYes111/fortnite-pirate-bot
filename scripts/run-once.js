'use strict';

// One-shot claim used by GitHub Actions (and any other scheduler).
// It does not start the Discord gateway, Express, or the cron scheduler:
// it claims once, DMs the owner a summary, and exits.

const { Client, GatewayIntentBits } = require('discord.js');
const config = require('../src/config');
const { logger, errorInfo } = require('../src/logger');
const { SecretsStore } = require('../src/secrets');
const { TokenManager } = require('../src/epic/auth');
const { ClaimRunner } = require('../src/claim/runner');
const { buildSummaryPayload, buildErrorEmbed } = require('../src/discord/embeds');
const { deliverPayload } = require('../src/discord/notify');

const initialDelayMs = Number.parseInt(process.env.CLAIM_INITIAL_DELAY_MS || '15000', 10);

async function destroyClient(client) {
  try {
    await client.destroy();
  } catch {
    // The process is about to exit.
  }
}

async function deliver(client, payload) {
  const delivery = await deliverPayload({ client, config, payload });
  if (!delivery.sent) throw new Error(`Discord delivery failed: ${delivery.error}`);
  logger.info(`Claim summary delivered via ${delivery.via}.`);
}

async function main() {
  const secrets = new SecretsStore(config.secretsFile, config.masterKey);
  if (!secrets.exists()) throw new Error('data/secrets.json is missing. Run /login first.');

  const tokenManager = new TokenManager(secrets);
  if (!tokenManager.isLinked()) throw new Error('No Epic account is linked.');

  const runner = new ClaimRunner({ tokenManager });
  logger.info(`Cloud claim starting (delay ${initialDelayMs}ms).`);

  const result = await runner.run({ source: 'cloud', initialDelayMs });
  if (!result.started) throw new Error(`Claim did not start: ${result.reason}`);

  const summary = result.summary;
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });

  try {
    await client.login(config.discord.token);
    await deliver(client, buildSummaryPayload(summary));
  } finally {
    await destroyClient(client);
  }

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
}

main().catch(async (err) => {
  logger.error('Cloud claim failed', errorInfo(err));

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
