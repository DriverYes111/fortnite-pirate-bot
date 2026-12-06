'use strict';

// Keeps the bot alive on this PC.
// - starts src/index.js as a child process
// - restarts it with exponential backoff if it crashes
// - restarts it if the /health endpoint stays unhealthy
// - logs everything to logs/supervisor.log
//
// Normally launched by the Windows Scheduled Task "FortnitePirateBot".

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const LOG_DIR = path.join(ROOT, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'supervisor.log');
const HEALTH_PORT = Number.parseInt(process.env.PORT || '3000', 10) || 3000;
const HEALTH_URL = `http://127.0.0.1:${HEALTH_PORT}/health`;

const MIN_BACKOFF_MS = 5 * 1000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const STABLE_MS = 5 * 60 * 1000;
const HEALTH_INTERVAL_MS = 60 * 1000;
const HEALTH_TIMEOUT_MS = 8000;
const HEALTH_FAIL_LIMIT = 5;
const READY_GRACE_MS = 3 * 60 * 1000;
const STOP_TIMEOUT_MS = 15 * 1000;
const MAX_LOG_BYTES = 5 * 1024 * 1024;

fs.mkdirSync(LOG_DIR, { recursive: true });

function rotateLog() {
  try {
    const stat = fs.statSync(LOG_FILE);
    if (stat.size > MAX_LOG_BYTES) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
  } catch {
    // No log file yet.
  }
}

function appendLog(text) {
  try {
    fs.appendFileSync(LOG_FILE, text);
  } catch {
    // Never let logging take the supervisor down.
  }
}

function log(message) {
  const line = `[${new Date().toISOString()}] [supervisor] ${message}`;
  console.log(line);
  appendLog(`${line}\n`);
}

async function isHealthy({ allowStarting = false } = {}) {
  try {
    const response = await fetch(HEALTH_URL, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
    });
    if (!response.ok) return { ok: false, reason: `HTTP ${response.status}` };
    const body = await response.json();
    if (body.status !== 'ok') return { ok: false, reason: `status=${body.status}` };
    if (body.claiming === true) return { ok: true, claiming: true };
    if (body.discord !== 'ready') {
      return {
        ok: allowStarting && body.status === 'ok',
        reason: `discord=${body.discord}`
      };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err.message || 'health check failed' };
  }
}

// A healthy bot may already be running (manual start). Do not add a second
// instance that would immediately crash on EADDRINUSE.
async function alreadyRunning() {
  const health = await isHealthy({ allowStarting: true });
  return health.ok === true;
}

let child = null;
let childStartedAt = 0;
let restarts = 0;
let backoffMs = MIN_BACKOFF_MS;
let restartTimer = null;
let watchdogTimer = null;
let healthFailures = 0;
let stopping = false;
let starting = false;

function startChild() {
  if (stopping || child || starting) return;
  starting = true;
  rotateLog();

  log(`Starting bot (restart #${restarts}).`);
  childStartedAt = Date.now();
  healthFailures = 0;

  const env = {
    ...process.env,
    SUPERVISOR_RESTARTS: String(restarts),
    SUPERVISOR_STARTED_AT: new Date().toISOString()
  };

  const proc = spawn(process.execPath, ['src/index.js'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });

  child = proc;
  starting = false;

  proc.stdout.on('data', (chunk) => {
    process.stdout.write(chunk);
    appendLog(chunk.toString());
  });
  proc.stderr.on('data', (chunk) => {
    process.stderr.write(chunk);
    appendLog(chunk.toString());
  });

  proc.on('error', (err) => {
    log(`Could not start the bot: ${err.message}`);
    child = null;
    scheduleRestart();
  });

  proc.on('exit', (code, signal) => {
    if (child !== proc) return;
    child = null;
    const uptimeMs = Date.now() - childStartedAt;
    log(`Bot exited (code=${code}, signal=${signal}, uptime=${Math.round(uptimeMs / 1000)}s).`);

    if (stopping) {
      process.exit(0);
      return;
    }

    if (uptimeMs >= STABLE_MS) backoffMs = MIN_BACKOFF_MS;
    scheduleRestart();
  });
}

function scheduleRestart() {
  if (stopping || restartTimer) return;
  restarts += 1;

  const waitMs = backoffMs;
  backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
  log(`Restarting in ${Math.round(waitMs / 1000)}s...`);

  restartTimer = setTimeout(() => {
    restartTimer = null;
    startChild();
  }, waitMs);
}

async function watchdog() {
  if (stopping || !child) return;

  const health = await isHealthy();
  if (health.ok) {
    healthFailures = 0;
    return;
  }

  const childUptime = Date.now() - childStartedAt;
  if (childUptime < READY_GRACE_MS && /discord=starting/.test(health.reason || '')) {
    return;
  }

  healthFailures += 1;
  log(
    `Health check failed (${healthFailures}/${HEALTH_FAIL_LIMIT}): ${health.reason}.`
  );

  if (healthFailures < HEALTH_FAIL_LIMIT) return;

  healthFailures = 0;
  log('Bot is unresponsive. Killing it so it can restart.');
  killChild('watchdog');
}

function killChild(reason) {
  if (!child) return;
  log(`Stopping bot (${reason}).`);

  const proc = child;
  try {
    proc.kill('SIGTERM');
  } catch {
    // Already gone.
  }

  const forceTimer = setTimeout(() => {
    if (child === proc) {
      log('Bot did not exit in time. Forcing termination.');
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore'
          });
        } else {
          proc.kill('SIGKILL');
        }
      } catch {
        // Nothing else to do.
      }
    }
  }, STOP_TIMEOUT_MS);

  forceTimer.unref();
}

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log(`Supervisor shutting down (${signal}).`);

  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (watchdogTimer) {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }

  if (!child) {
    process.exit(0);
    return;
  }

  const proc = child;
  const timer = setTimeout(() => {
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore'
        });
      } else {
        proc.kill('SIGKILL');
      }
    } catch {
      // Ignore.
    }
    setTimeout(() => process.exit(0), 1000);
  }, 10000);
  timer.unref();

  proc.once('exit', () => process.exit(0));
  try {
    proc.kill('SIGTERM');
  } catch {
    process.exit(0);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (err) => log(`Supervisor exception: ${err.stack || err.message}`));
process.on('unhandledRejection', (err) => log(`Supervisor rejection: ${err?.stack || err}`));

async function main() {
  log(`Supervisor starting in ${ROOT}.`);
  log(`Node ${process.version}, platform ${process.platform}.`);

  if (await alreadyRunning()) {
    log('A healthy bot is already running. Supervisor will exit.');
    process.exit(0);
  }

  startChild();
  watchdogTimer = setInterval(() => {
    watchdog().catch((err) => log(`Watchdog error: ${err.message}`));
  }, HEALTH_INTERVAL_MS);
  watchdogTimer.unref();
}

main().catch((err) => {
  log(`Supervisor failed to start: ${err.stack || err.message}`);
  process.exit(1);
});
