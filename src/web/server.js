'use strict';

const express = require('express');
const { logger } = require('../logger');

function createWebServer({ config, state, accounts, client }) {
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.get('/', (req, res) => {
    res.type('text/plain').send('Fortnite Pirate Shop Bot is running. GET /health');
  });

  // UptimeRobot / Render health check. Never exposes credentials, account
  // names, Discord IDs, or vault contents.
  app.get('/health', (req, res) => {
    const accountHealth = accounts?.getHealthSummary?.() || {
      known: 0,
      linked: 0,
      unlocked: 0,
      guildAccess: false,
      claiming: false
    };

    const autoClaim = config.claim.autoClaimEnabled !== false;
    const intervalMs = Math.max(1, Number(config.claim.intervalMinutes) || 10) * 60 * 1000;
    const lastCronMs = state.lastCronAt ? Date.parse(state.lastCronAt) : NaN;
    const lastCronAgeMs = Number.isFinite(lastCronMs) ? Date.now() - lastCronMs : null;
    // A connected Discord gateway is not enough: if the cron task silently
    // stopped, no claims happen. Treat the loop as stale after four missed
    // intervals (40 minutes) so the GitHub fallback can take over. An active
    // cycle is healthy even when it runs long, so the fallback cannot overlap
    // a slow multi-account run.
    const schedulerHealthy =
      !autoClaim ||
      Boolean(accountHealth.claiming) ||
      (lastCronAgeMs !== null && lastCronAgeMs <= Math.max(45 * 60 * 1000, intervalMs * 4));

    res.status(200).json({
      status: 'ok',
      uptimeSeconds: Math.floor(process.uptime()),
      discord:
        typeof client?.isReady === 'function' && client.isReady() ? 'ready' : 'starting',
      schedulerHealthy,
      schedulerAgeSeconds:
        lastCronAgeMs === null ? null : Math.max(0, Math.floor(lastCronAgeMs / 1000)),
      accounts: {
        known: accountHealth.known,
        linked: accountHealth.linked,
        unlocked: accountHealth.unlocked,
        guildAccess: Boolean(accountHealth.guildAccess)
      },
      linked: accountHealth.linked > 0,
      claiming: Boolean(accountHealth.claiming),
      autoClaim,
      claimCycle: {
        schedule: config.claim.cronSchedule,
        timezone: config.claim.timezone,
        everyMinutes: config.claim.intervalMinutes,
        last: state.lastCycleAt || state.lastCronAt || null,
        next: state.nextClaimAt || state.nextCronAt || null
      },
      lastClaimAt: state.lastClaimAt || null,
      lastClaim: state.lastClaim || null,
      lastCronAt: state.lastCronAt || null,
      lastCronStatus: state.lastCronStatus || null,
      lastErrorAt: state.lastError?.at || null,
      time: new Date().toISOString()
    });
  });

  app.use((req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  app.use((err, req, res, next) => {
    logger.error('HTTP request failed', { message: err.message });
    if (res.headersSent) return next(err);
    res.status(500).json({ error: 'internal_error' });
  });

  return app;
}

module.exports = { createWebServer };
