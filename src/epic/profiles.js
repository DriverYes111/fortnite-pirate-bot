'use strict';

const config = require('../config');
const { request, HttpError } = require('../http');
const { withTokenRetry } = require('./retry');

class EpicProfileError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'EpicProfileError';
  }
}

function itemList(profile) {
  if (!profile) return [];
  if (Array.isArray(profile.items)) return profile.items;
  if (profile.items && typeof profile.items === 'object') return Object.values(profile.items);
  return [];
}

function profileFromResponse(data) {
  const changes = Array.isArray(data?.profileChanges) ? data.profileChanges : [];
  const change = changes.find((entry) => entry && entry.profile);
  return change?.profile || data?.profile || null;
}

async function queryProfile(tokenManager, profileId) {
  try {
    const response = await withTokenRetry(tokenManager, async () => {
      const token = await tokenManager.getAccessToken();
      const endpoint = `${config.epic.mcpBase}/${encodeURIComponent(
        token.accountId
      )}/client/QueryProfile?profileId=${encodeURIComponent(profileId)}&rvn=-1`;

      return request(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `bearer ${token.accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': config.epic.userAgent
        },
        body: '{}',
        timeoutMs: config.epic.timeoutMs
      });
    });

    if (response.data?.errorCode) {
      throw new EpicProfileError(
        `Epic returned an error for the ${profileId} profile: ${response.data.errorMessage || response.data.errorCode}`
      );
    }

    const profile = profileFromResponse(response.data);
    if (!profile) {
      throw new EpicProfileError(`Epic did not return the ${profileId} profile.`);
    }

    return {
      profileId,
      profile,
      items: itemList(profile),
      raw: response.data,
      serverTime: response.data?.serverTime || profile.serverTime || null,
      profileRev: response.data?.profileRev || profile.rvn || null
    };
  } catch (err) {
    if (err instanceof HttpError) {
      if (err.status === 401) {
        throw new EpicProfileError(
          'Epic rejected the profile request (401). The session may have expired. Run /login again if this persists.',
          { cause: err }
        );
      }
      if (err.status === 403) {
        throw new EpicProfileError(
          'Epic refused access to the Fortnite profile (403). Check the Epic client credentials and that this is a Fortnite account.',
          { cause: err }
        );
      }
      if (err.status === 429) {
        throw new EpicProfileError('Epic is rate-limiting profile requests. Try again in a minute.', {
          cause: err
        });
      }
      throw new EpicProfileError(
        `Could not query the ${profileId} profile (${err.epicMessage || `HTTP ${err.status}`}).`,
        { cause: err }
      );
    }
    if (err instanceof EpicProfileError) throw err;
    throw new EpicProfileError(`Could not query the ${profileId} profile: ${err.message}`, {
      cause: err
    });
  }
}

function collectOwnedTemplateIds(...profiles) {
  const owned = new Set();
  for (const profile of profiles) {
    for (const item of itemList(profile)) {
      if (item?.templateId) owned.add(item.templateId);
    }
  }
  return owned;
}

function getVbucksBalance(commonCoreProfile) {
  let balance = null;
  for (const item of itemList(commonCoreProfile)) {
    if (item?.templateId === 'Currency:MtxPurchased') {
      balance = (balance ?? 0) + (Number(item.quantity) || 0);
    }
  }
  return balance;
}

module.exports = {
  queryProfile,
  collectOwnedTemplateIds,
  getVbucksBalance,
  itemList,
  EpicProfileError
};
