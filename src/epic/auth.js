'use strict';

const config = require('../config');
const { request, formEncode, HttpError } = require('../http');
const { logger, errorInfo } = require('../logger');
const { errorText } = require('../util');

class EpicAuthError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'EpicAuthError';
  }
}

class NotLinkedError extends EpicAuthError {
  constructor() {
    super('No Epic account is linked. Run /login first.');
    this.name = 'NotLinkedError';
  }
}

function basicAuth(clientId = config.epic.clientId, clientSecret = config.epic.clientSecret) {
  const raw = `${clientId}:${clientSecret}`;
  return `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`;
}

function authClient() {
  return { id: config.epic.clientId, secret: config.epic.clientSecret };
}

function deviceAuthClient() {
  return { id: config.epic.deviceAuthClientId, secret: config.epic.deviceAuthClientSecret };
}

function buildAuthorizationUrl() {
  const url = new URL(config.epic.authRedirectUrl);
  url.searchParams.set('clientId', config.epic.clientId);
  url.searchParams.set('responseType', 'code');
  return url.toString();
}

function buildSwitchAccountUrl() {
  const url = new URL(config.epic.logoutUrl);
  url.searchParams.set('redirectUrl', buildAuthorizationUrl());
  return url.toString();
}

function extractAuthorizationCode(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new EpicAuthError(
      'Paste the authorization code from the Epic redirect page. Run /login without options for instructions.'
    );
  }

  const trimmed = input.trim();
  let candidate = null;

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      candidate = parsed.authorizationCode || parsed.code || null;
    } catch {
      // Fall through to the other formats.
    }
  }

  if (!candidate) {
    try {
      const url = new URL(trimmed);
      candidate = url.searchParams.get('code') || url.searchParams.get('authorizationCode');
    } catch {
      // Not a URL.
    }
  }

  if (!candidate) {
    const match =
      trimmed.match(/"authorizationCode"\s*:\s*"([^"]+)"/i) ||
      trimmed.match(/[?&](?:code|authorizationCode)=([^&\s]+)/i);
    if (match) candidate = decodeURIComponent(match[1]);
  }

  if (!candidate) {
    const raw = trimmed.replace(/^["'`]+|["'`]+$/g, '').replace(/\s+/g, '');
    if (/^[A-Za-z0-9._~+/=-]{8,}$/.test(raw)) candidate = raw;
  }

  if (!candidate || !/^[A-Za-z0-9._~+/=-]{8,}$/.test(candidate)) {
    throw new EpicAuthError(
      'That does not look like an Epic authorization code. Copy only the authorizationCode value from the page.'
    );
  }

  return candidate;
}

function describeTokenError(err) {
  if (!(err instanceof HttpError)) return err.message || String(err);

  const combined = `${err.epicCode || ''} ${err.epicMessage || ''}`.toLowerCase();

  if (err.status === 429) {
    return 'Epic is rate-limiting login attempts. Wait a minute and try again.';
  }
  if (combined.includes('invalid_client')) {
    return 'Epic rejected the bot client credentials. Check EPIC_CLIENT_ID and EPIC_CLIENT_SECRET.';
  }
  if (combined.includes('invalid_grant') || combined.includes('authorization_code')) {
    return 'The authorization code is invalid, expired, or already used. Generate a fresh code and paste it within a few minutes.';
  }
  if (combined.includes('device_auth') || combined.includes('device auth')) {
    return 'The saved Epic device authorization is no longer valid. Run /logout, then /login again.';
  }
  if (err.status === 401) {
    return 'Epic rejected the request (401). The login code may have expired. Generate a fresh code and try again.';
  }
  if (err.status === 403) {
    return 'Epic refused access (403). Check that the Epic client IDs are correct.';
  }

  return err.epicMessage || `Epic login failed (HTTP ${err.status}).`;
}

async function requestToken(params, client = authClient()) {
  const headers = {
    Authorization: basicAuth(client.id, client.secret),
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
    'User-Agent': config.epic.userAgent
  };

  try {
    const response = await request(`${config.epic.accountBase}/account/api/oauth/token`, {
      method: 'POST',
      headers,
      body: formEncode(params).toString(),
      timeoutMs: config.epic.timeoutMs
    });

    if (!response.data?.access_token) {
      throw new EpicAuthError('Epic returned no access token.');
    }
    return response.data;
  } catch (err) {
    if (err instanceof HttpError) {
      throw new EpicAuthError(describeTokenError(err), { cause: err });
    }
    if (err instanceof EpicAuthError) throw err;
    throw new EpicAuthError(`Epic login request failed: ${err.message}`, { cause: err });
  }
}

async function exchangeAccessToken(accessToken) {
  try {
    const response = await request(`${config.epic.accountBase}/account/api/oauth/exchange`, {
      method: 'GET',
      headers: {
        Authorization: `bearer ${accessToken}`,
        Accept: 'application/json',
        'User-Agent': config.epic.userAgent
      },
      timeoutMs: config.epic.timeoutMs
    });

    const code = response.data?.code;
    if (!code) {
      throw new EpicAuthError('Epic did not return an exchange code.');
    }
    return code;
  } catch (err) {
    if (err instanceof HttpError) {
      throw new EpicAuthError(
        `Could not create an Epic exchange code (${err.epicMessage || `HTTP ${err.status}`}).`,
        { cause: err }
      );
    }
    throw err;
  }
}

async function createDeviceAuth(accessToken, accountId) {
  const url = `${config.epic.accountBase}/account/api/public/account/${encodeURIComponent(
    accountId
  )}/deviceAuth`;

  try {
    const response = await request(url, {
      method: 'POST',
      headers: {
        Authorization: `bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': config.epic.userAgent
      },
      body: '{}',
      timeoutMs: config.epic.timeoutMs
    });

    const data = response.data || {};
    if (!data.deviceId || !data.secret) {
      throw new EpicAuthError('Epic did not return device credentials. Nothing was saved.');
    }

    return {
      accountId: data.accountId || accountId,
      deviceId: data.deviceId,
      secret: data.secret
    };
  } catch (err) {
    if (err instanceof HttpError) {
      const detail = err.epicMessage || `HTTP ${err.status}`;
      if (/deviceAuths\s+CREATE|deviceAuths/i.test(detail)) {
        throw new EpicAuthError(
          'Epic refused to create the device authorization because this client lacks permission. ' +
            'Set EPIC_DEVICE_AUTH_CLIENT_ID/SECRET to a client with the deviceAuths permission and try a fresh code.',
          { cause: err }
        );
      }
      throw new EpicAuthError(
        `Could not create an Epic device authorization (${detail}). Check the code and try again.`,
        { cause: err }
      );
    }
    throw err;
  }
}

async function revokeDeviceAuth(accessToken, accountId, deviceId) {
  const url = `${config.epic.accountBase}/account/api/public/account/${encodeURIComponent(
    accountId
  )}/deviceAuth/${encodeURIComponent(deviceId)}`;

  await request(url, {
    method: 'DELETE',
    headers: {
      Authorization: `bearer ${accessToken}`,
      Accept: 'application/json',
      'User-Agent': config.epic.userAgent
    },
    timeoutMs: config.epic.timeoutMs
  });
}

function normalizeToken(data, record = {}) {
  const expiresIn = Number(data.expires_in) || 7200;
  return {
    accessToken: data.access_token,
    accountId: data.account_id || record.accountId,
    displayName: data.displayName || record.displayName || null,
    expiresIn,
    expiresAt: Date.now() + expiresIn * 1000
  };
}

class TokenManager {
  constructor(store) {
    this.store = store;
    this.cache = null;
    this.pending = null;
  }

  isLinked() {
    return this.store.exists();
  }

  getRecord() {
    const record = this.store.load();
    if (!record) throw new NotLinkedError();
    return record;
  }

  getAccountSummary() {
    const record = this.getRecord();
    return {
      accountId: record.accountId,
      displayName: record.displayName || 'Unknown',
      linkedAt: record.linkedAt || null,
      clientId: record.clientId
    };
  }

  prime(token) {
    this.cache = {
      accessToken: token.accessToken,
      accountId: token.accountId,
      displayName: token.displayName || null,
      expiresIn: token.expiresIn || 7200,
      expiresAt: token.expiresAt || Date.now() + (token.expiresIn || 7200) * 1000
    };
  }

  invalidate() {
    this.cache = null;
  }

  async getAccessToken({ forceRefresh = false } = {}) {
    if (!forceRefresh && this.cache && this.cache.expiresAt - 120000 > Date.now()) {
      return this.cache;
    }

    if (this.pending) return this.pending;

    this.pending = (async () => {
      const record = this.getRecord();
      const client = {
        id: record.clientId || config.epic.deviceAuthClientId,
        secret:
          record.clientSecret ||
          (record.clientId === config.epic.clientId
            ? config.epic.clientSecret
            : config.epic.deviceAuthClientSecret)
      };

      try {
        const data = await requestToken(
          {
            grant_type: 'device_auth',
            account_id: record.accountId,
            device_id: record.deviceId,
            secret: record.secret,
            token_type: 'eg1'
          },
          client
        );

        if (data.account_id && data.account_id !== record.accountId) {
          throw new EpicAuthError('Epic returned a token for a different account. Nothing was used.');
        }

        const token = normalizeToken(data, record);
        this.cache = token;
        return token;
      } catch (err) {
        this.cache = null;
        if (err instanceof EpicAuthError) {
          throw new EpicAuthError(
            `${err.message} If this keeps happening, run /logout and /login again.`,
            { cause: err }
          );
        }
        throw new EpicAuthError(`Could not refresh the Epic session: ${err.message}`, { cause: err });
      }
    })().finally(() => {
      this.pending = null;
    });

    return this.pending;
  }

  async loginWithCode(input) {
    const code = extractAuthorizationCode(input);
    const exchangeClient = authClient();
    const deviceClient = deviceAuthClient();

    const codeToken = await requestToken(
      {
        grant_type: 'authorization_code',
        code,
        token_type: 'eg1'
      },
      exchangeClient
    );

    const accountId = codeToken.account_id || codeToken.in_app_id;
    if (!accountId) {
      throw new EpicAuthError('Epic did not return an account ID for this code.');
    }

    // The PC client can read the shop and profiles, but it no longer has the
    // account:public:account:deviceAuths permission. Exchange its token for an
    // Android-client token, which can create and refresh the device auth.
    let exchangeCode;
    try {
      exchangeCode = await exchangeAccessToken(codeToken.access_token);
    } catch (err) {
      throw new EpicAuthError(
        `The Epic login succeeded, but the token exchange failed: ${err.message}`,
        { cause: err }
      );
    }

    let deviceToken;
    try {
      deviceToken = await requestToken(
        {
          grant_type: 'exchange_code',
          exchange_code: exchangeCode,
          token_type: 'eg1'
        },
        deviceClient
      );
    } catch (err) {
      throw new EpicAuthError(
        `Epic rejected the device-auth token exchange: ${err.message}`,
        { cause: err }
      );
    }

    if (deviceToken.account_id && deviceToken.account_id !== accountId) {
      throw new EpicAuthError(
        'Epic returned a device-auth token for a different account. Nothing was saved.'
      );
    }

    const device = await createDeviceAuth(deviceToken.access_token, accountId);

    // Verify that the device auth can actually mint tokens with the same client
    // before overwriting anything on disk.
    let freshToken;
    try {
      freshToken = await requestToken(
        {
          grant_type: 'device_auth',
          account_id: device.accountId,
          device_id: device.deviceId,
          secret: device.secret,
          token_type: 'eg1'
        },
        deviceClient
      );
    } catch (err) {
      throw new EpicAuthError(
        'Epic created the device authorization but rejected it when minting a token. Nothing was saved. Try again.',
        { cause: err }
      );
    }

    const record = {
      accountId: device.accountId || accountId,
      displayName: freshToken.displayName || deviceToken.displayName || codeToken.displayName || 'Unknown',
      deviceId: device.deviceId,
      secret: device.secret,
      clientId: deviceClient.id,
      clientSecret: deviceClient.secret,
      linkedAt: new Date().toISOString()
    };

    this.store.save(record);
    this.prime(normalizeToken(freshToken, record));

    // Do not log the Epic display name or account ID: other allowlisted users
    // share this process, and their account data is private to them.
    logger.info('Epic device authorization created and verified.');
    return record;
  }

  async logout() {
    let record = null;
    const warnings = [];

    try {
      record = this.store.load();
    } catch (err) {
      warnings.push(`The existing secrets file could not be read (${err.message}). Deleted it anyway.`);
      logger.warn('Could not read secrets during logout', errorInfo(err));
    }

    if (record) {
      try {
        const token = await this.getAccessToken({ forceRefresh: true });
        await revokeDeviceAuth(token.accessToken, record.accountId, record.deviceId);
      } catch (err) {
        warnings.push(
          `Epic did not confirm revocation (${errorText(err)}). The local credentials were deleted anyway.`
        );
        logger.warn('Device auth revocation failed', errorInfo(err));
      }
    }

    this.store.delete();
    this.cache = null;

    return { removed: Boolean(record), warnings };
  }
}

module.exports = {
  TokenManager,
  EpicAuthError,
  NotLinkedError,
  buildAuthorizationUrl,
  buildSwitchAccountUrl,
  extractAuthorizationCode
};
