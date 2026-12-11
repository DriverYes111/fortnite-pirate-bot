'use strict';

const cron = require('node-cron');
const { logger, errorInfo } = require('../logger');

// The shop can add free offers at any time; checking only at 00:00 UTC is why
// offers were missed. This scheduler runs a full, non-overlapping claim cycle
// every CLAIM_INTERVAL_MINUTES (10 by default).
function startClaimScheduler({ accounts, config, state }) {
  if (!config.claim.autoClaimEnabled) {
    logger.info('Automatic claiming is disabled (AUTO_CLAIM_ENABLED=false).');
    return { task: null, runNow: null };
  }

  let lastTriggerAt = 0;

  const runCycle = async (source) => {
    // Protect against a delayed timer firing twice or a manual trigger racing
    // the timer. The AccountManager also has a cycle-level guard.
    const now = Date.now();
    if (now - lastTriggerAt < 30 * 1000) {
      logger.debug(`Skipped duplicate ${source} claim trigger.`);
      return { skipped: true, reason: 'debounced' };
    }
    lastTriggerAt = now;

    state.lastCronAt = new Date(now).toISOString();
    state.lastCronStatus = 'running';

    try {
      const result = await accounts.runClaimCycle({ source });
      if (result?.skipped) {
        state.lastCronStatus = 'skipped_busy';
        logger.warn(`Claim cycle (${source}) skipped: ${result.reason}.`);
      } else {
        state.lastCronStatus = 'finished';
      }
      return result;
    } catch (err) {
      state.lastCronStatus = 'error';
      state.lastError = { at: new Date().toISOString(), message: err.message };
      logger.error(`Claim cycle (${source}) failed`, errorInfo(err));
      return { error: err.message };
    }
  };

  const intervalMs = config.claim.intervalMinutes * 60 * 1000;
  state.nextCronAt = new Date(Date.now() + intervalMs).toISOString();

  const task = cron.schedule(
    config.claim.cronSchedule,
    () => {
      runCycle('cron10').catch((err) => {
        logger.error('Scheduled claim cycle rejected', errorInfo(err));
      });
    },
    { timezone: config.claim.timezone }
  );

  logger.info(
    `Claim cycle scheduled: "${config.claim.cronSchedule}" (${config.claim.timezone}), ` +
      `every ~${config.claim.intervalMinutes} minutes.`
  );

  return { task, runNow: runCycle };
}

module.exports = { startClaimScheduler };
