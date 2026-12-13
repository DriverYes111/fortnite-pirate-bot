'use strict';

function recordRun(state, summary, discordId = null) {
  const at = summary.finishedAt || new Date().toISOString();
  const entry = {
    status: summary.status,
    source: summary.source,
    claimed: summary.claimed?.length || 0,
    failed: summary.failed?.length || 0,
    durationMs: Number.isFinite(summary.durationMs) ? summary.durationMs : null,
    inventory: summary.inventory || null,
    at
  };

  state.lastClaimAt = at;
  state.lastClaim = entry;

  if (discordId) {
    state.users = state.users || {};
    state.users[discordId] = {
      ...(state.users[discordId] || {}),
      lastClaimAt: at,
      lastClaim: entry
    };
  }

  if (summary.status === 'error') {
    state.lastError = {
      at,
      message: summary.error || 'Unknown error'
    };
  }

  // Persist only aggregate, credential-free state. Per-user claim times stay in
  // memory so another user's Discord ID is not written to disk unnecessarily.
  if (typeof state.persist === 'function') {
    state.persist({
      lastClaimAt: state.lastClaimAt,
      lastClaimStatus: summary.status,
      lastClaimSource: summary.source
    });
  }
}

module.exports = { recordRun };
