'use strict';

const cron = require('node-cron');
const { logger, errorInfo } = require('../logger');
const { buildSummaryPayload } = require('../discord/embeds');
const { deliverPayload, notifyError } = require('../discord/notify');
const { recordRun } = require('./state');
const { formatDuration } = require('../util');

function nextUtcMidnight(now = new Date()) {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0)
  );
}

async function executeClaim({
  client,
  config,
  state,
  claimRunner,
  tokenManager,
  source = 'cron',
  initialDelayMs = 0
}) {
  if (!tokenManager.isLinked()) {
    state.lastCronStatus = 'skipped_no_account';
    logger.warn(`Claim (${source}) skipped: no Epic account is linked.`);
    return null;
  }

  try {
    const result = await claimRunner.run({ source, initialDelayMs });

    if (!result.started) {
      state.lastCronStatus = 'skipped_busy';
      logger.warn(`Claim (${source}) skipped: another claim run is already active.`);
      return null;
    }

    const summary = result.summary;
    state.lastCronStatus = summary.status;
    recordRun(state, summary);

    const delivery = await deliverPayload({
      client,
      config,
      payload: buildSummaryPayload(summary)
    });

    if (!delivery.sent) logger.error(`Claim summary delivery failed: ${delivery.error}`);
    else logger.info(`Claim summary delivered via ${delivery.via}.`);

    logger.info(
      `Claim (${source}) ${summary.status}: ${summary.claimed.length} claimed, ` +
        `${summary.failed.length} failed (${formatDuration(summary.durationMs)}).`
    );

    return summary;
  } catch (err) {
    state.lastCronStatus = 'error';
    state.lastError = { at: new Date().toISOString(), message: err.message };
    logger.error(`Claim (${source}) failed`, errorInfo(err));
    await notifyError({
      client,
      config,
      title: 'Pirate Shop claim failed',
      message: err.message
    }).catch(() => {});
    return null;
  }
}

function startDailyJob({ client, config, state, claimRunner, tokenManager }) {
  if (!config.claim.autoClaimEnabled) {
    logger.info('Daily auto-claim is disabled (AUTO_CLAIM_ENABLED=false).');
    return null;
  }

  const task = cron.schedule(
    config.claim.cronSchedule,
    async () => {
      state.lastCronAt = new Date().toISOString();
      state.nextCronAt = nextUtcMidnight().toISOString();
      logger.info('Scheduled Pirate Shop claim started.');

      await executeClaim({
        client,
        config,
        state,
        claimRunner,
        tokenManager,
        source: 'cron',
        initialDelayMs: config.claim.shopSettleSeconds * 1000
      });
    },
    {
      timezone: config.claim.timezone
    }
  );

  state.nextCronAt = nextUtcMidnight().toISOString();
  logger.info(
    `Daily claim scheduled: "${config.claim.cronSchedule}" (${config.claim.timezone}).`
  );

  return task;
}

module.exports = { startDailyJob, executeClaim, nextUtcMidnight };
