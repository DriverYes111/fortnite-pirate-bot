'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { logger, errorInfo } = require('./logger');

function runtimeFile(dataDir) {
  return path.join(dataDir, 'runtime.json');
}

function loadRuntime(dataDir) {
  try {
    const raw = fs.readFileSync(runtimeFile(dataDir), 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    if (err.code !== 'ENOENT') {
      logger.warn('Could not read runtime state', errorInfo(err));
    }
    return {};
  }
}

function saveRuntime(dataDir, patch) {
  const next = {
    ...loadRuntime(dataDir),
    ...(patch || {}),
    updatedAt: new Date().toISOString()
  };

  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const target = runtimeFile(dataDir);
    const temp = `${target}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(next, null, 2));
    fs.renameSync(temp, target);
  } catch (err) {
    logger.warn('Could not write runtime state', errorInfo(err));
  }

  return next;
}

module.exports = { loadRuntime, saveRuntime, runtimeFile };
