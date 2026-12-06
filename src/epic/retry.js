'use strict';

const { HttpError } = require('../http');

// Retry once with a fresh token on a 401. The operation must call
// tokenManager.getAccessToken() itself so the refreshed token is used.
async function withTokenRetry(tokenManager, operation) {
  try {
    return await operation();
  } catch (err) {
    if (err instanceof HttpError && err.status === 401) {
      tokenManager.invalidate();
      return operation();
    }
    throw err;
  }
}

module.exports = { withTokenRetry };
