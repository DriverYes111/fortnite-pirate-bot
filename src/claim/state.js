'use strict';

function recordRun(state, summary) {
  state.lastClaimAt = summary.finishedAt || new Date().toISOString();
  state.lastClaim = {
    status: summary.status,
    source: summary.source,
    claimed: summary.claimed?.length || 0,
    failed: summary.failed?.length || 0,
    at: state.lastClaimAt
  };

  if (summary.status === 'error') {
    state.lastError = {
      at: state.lastClaimAt,
      message: summary.error || 'Unknown error'
    };
  }

  // Persist across restarts so a startup catch-up does not repeat a run
  // that already happened shortly before the crash.
  if (typeof state.persist === 'function') {
    state.persist({
      lastClaimAt: state.lastClaimAt,
      lastClaimStatus: summary.status,
      lastClaimSource: summary.source
    });
  }
}

module.exports = { recordRun };
