'use strict';

const cron = require('node-cron');
const { logger, errorInfo } = require('../logger');

const CATCHUP_TIMEOUT_MS = 30 * 60 * 1000;
const DUPLICATE_WINDOW_MS = 30 * 1000;
const MAX_CATCHUPS_PER_DRAIN = 3;

// node-cron v3 has no getNextRun(), so compute the next fire time for the
// minute-list schedule this bot uses (for example "1,11,21,31,41,51 * * * *").
// Other cron shapes return null and /health keeps its estimate.
function nextScheduledMinute(expression, from = new Date()) {
  const parts = String(expression || '').trim().split(/\s+/);
  if (parts.length !== 5) return null;
  if (parts.slice(1).some((part) => part !== '*')) return null;

  const minutes = new Set();
  for (const piece of parts[0].split(',')) {
    const value = Number(piece);
    if (!Number.isInteger(value) || value < 0 || value > 59) return null;
    minutes.add(value);
  }
  if (minutes.size === 0) return null;

  const next = new Date(from.getTime());
  next.setUTCSeconds(0, 0);
  next.setUTCMinutes(next.getUTCMinutes() + 1);
  for (let step = 0; step < 24 * 60; step += 1) {
    if (minutes.has(next.getUTCMinutes())) return next;
    next.setUTCMinutes(next.getUTCMinutes() + 1);
  }
  return null;
}

// The shop can add free offers at any time; checking only at 00:00 UTC is why
// offers were missed. This scheduler runs a full, non-overlapping claim cycle
// every CLAIM_INTERVAL_MINUTES (10 by default).
function startClaimScheduler({ accounts, config, state }) {
  if (!config.claim.autoClaimEnabled) {
    logger.info('Automatic claiming is disabled (AUTO_CLAIM_ENABLED=false).');
    return { task: null, runNow: null };
  }

  // A fresh process has no cron timestamp yet. Mark the scheduler as started
  // so /health does not look stalled during the startup catch-up delay, which
  // would otherwise let the GitHub fallback run at the same time.
  if (!state.lastCronAt) {
    state.lastCronAt = new Date().toISOString();
    state.lastCronStatus = 'scheduled';
  }

  let lastTriggerAt = 0;
  let task = null;
  let catchUpRequested = false;
  let catchUpTask = null;

  const syncNextRun = () => {
    const next = nextScheduledMinute(config.claim.cronSchedule);
    if (next) {
      state.nextCronAt = next.toISOString();
      state.nextClaimAt = state.nextCronAt;
    }
  };

  const markResult = (source, result) => {
    if (result?.skipped) {
      state.lastCronStatus = 'skipped_busy';
      logger.warn(`Claim cycle (${source}) skipped: ${result.reason}.`);
    } else {
      state.lastCronStatus = 'finished';
    }
    syncNextRun();
  };

  // A cron tick that lands while a slow cycle is still running must not be
  // dropped. Wait for the active cycle and run one extra check, coalescing any
  // additional ticks that arrive during the wait or the catch-up itself.
  const drainDeferred = (source) => {
    if (catchUpTask) return catchUpTask;

    const run = async () => {
      let runs = 0;
      while (catchUpRequested && runs < MAX_CATCHUPS_PER_DRAIN) {
        catchUpRequested = false;
        runs += 1;

        const idle = await accounts.waitForIdle(CATCHUP_TIMEOUT_MS);
        if (!idle) {
          state.lastCronStatus = 'busy_timeout';
          logger.error('The running claim cycle never finished; the deferred check was not run.');
          return;
        }

        state.lastCronAt = new Date().toISOString();
        state.lastCronStatus = 'running';
        logger.info(`Running a deferred claim cycle (${source}-catchup).`);

        let result;
        try {
          result = await accounts.runClaimCycle({ source: `${source}-catchup` });
        } catch (err) {
          state.lastCronStatus = 'error';
          state.lastError = { at: new Date().toISOString(), message: err.message };
          logger.error('Deferred claim cycle failed', errorInfo(err));
          continue;
        }

        if (result?.skipped && result.reason === 'cycle_running') {
          catchUpRequested = true;
          continue;
        }
        markResult(`${source}-catchup`, result);
      }

      if (catchUpRequested) {
        logger.warn('Deferred claim checks remain queued; the next tick will continue them.');
      }
    };

    catchUpTask = run().finally(() => {
      catchUpTask = null;
      // A tick may have arrived just as the final catch-up was finishing.
      if (catchUpRequested) {
        drainDeferred('deferred').catch((err) => {
          logger.error('Deferred claim cycle failed', errorInfo(err));
        });
      }
    });
    return catchUpTask;
  };

  const runCycle = async (source) => {
    // Protect against a delayed timer firing twice or a manual trigger racing
    // the timer. The AccountManager also has a cycle-level guard.
    const now = Date.now();
    if (now - lastTriggerAt < DUPLICATE_WINDOW_MS) {
      logger.debug(`Skipped duplicate ${source} claim trigger.`);
      return { skipped: true, reason: 'debounced' };
    }
    lastTriggerAt = now;

    state.lastCronAt = new Date(now).toISOString();
    state.lastCronStatus = 'running';

    let result;
    try {
      result = await accounts.runClaimCycle({ source });
    } catch (err) {
      state.lastCronStatus = 'error';
      state.lastError = { at: new Date().toISOString(), message: err.message };
      logger.error(`Claim cycle (${source}) failed`, errorInfo(err));
      syncNextRun();
      return { error: err.message };
    }

    if (result?.skipped && result.reason === 'cycle_running') {
      catchUpRequested = true;
      state.lastCronStatus = 'busy_deferred';
      logger.warn(
        `Claim cycle (${source}) arrived while another cycle was running; ` +
          'it was queued as a catch-up instead of being dropped.'
      );
      await drainDeferred(source);
      return { queued: true };
    }

    markResult(source, result);
    return result;
  };

  const intervalMs = config.claim.intervalMinutes * 60 * 1000;
  const firstRun = nextScheduledMinute(config.claim.cronSchedule);
  state.nextCronAt = firstRun
    ? firstRun.toISOString()
    : new Date(Date.now() + intervalMs).toISOString();
  state.nextClaimAt = state.nextCronAt;

  task = cron.schedule(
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

  return {
    task,
    runNow: runCycle,
    waitForDeferred: () => catchUpTask || Promise.resolve()
  };
}

module.exports = { startClaimScheduler, nextScheduledMinute };
