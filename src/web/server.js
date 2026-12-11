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
      authorized: 0,
      linked: 0,
      unlocked: 0,
      claiming: false
    };

    res.status(200).json({
      status: 'ok',
      uptimeSeconds: Math.floor(process.uptime()),
      discord:
        typeof client?.isReady === 'function' && client.isReady() ? 'ready' : 'starting',
      accounts: {
        authorized: accountHealth.authorized,
        linked: accountHealth.linked,
        unlocked: accountHealth.unlocked
      },
      linked: accountHealth.linked > 0,
      claiming: Boolean(accountHealth.claiming),
      autoClaim: config.claim.autoClaimEnabled,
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
