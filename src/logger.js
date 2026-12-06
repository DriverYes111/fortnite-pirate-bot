'use strict';

const config = require('./config');

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const threshold = LEVELS[config.logLevel] ?? LEVELS.info;

function emit(level, message, meta) {
  if (LEVELS[level] > threshold) return;
  const line = `[${new Date().toISOString()}] [${level.toUpperCase()}] ${message}`;
  const output = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  if (meta === undefined) output(line);
  else output(line, meta);
}

const logger = {
  level: config.logLevel,
  error: (message, meta) => emit('error', message, meta),
  warn: (message, meta) => emit('warn', message, meta),
  info: (message, meta) => emit('info', message, meta),
  debug: (message, meta) => emit('debug', message, meta)
};

// Safe, secret-free error shape for logs and Discord messages.
function errorInfo(err) {
  if (!err) return { name: 'Error', message: 'Unknown error' };
  return {
    name: err.name || 'Error',
    message: err.message || String(err),
    code: err.code || null,
    status: typeof err.status === 'number' ? err.status : null,
    epicCode: err.epicCode || null,
    epicMessage: err.epicMessage || null
  };
}

module.exports = { logger, errorInfo };
