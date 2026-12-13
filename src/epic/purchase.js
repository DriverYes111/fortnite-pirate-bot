'use strict';

const config = require('../config');
const { request, HttpError } = require('../http');
const { sleep } = require('../util');
const { logger } = require('../logger');

class PurchaseResultError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'PurchaseResultError';
    this.status = options.status ?? null;
    this.epicCode = options.epicCode ?? null;
    this.classification = options.classification || 'failed';
    this.retryable = Boolean(options.retryable);
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

function classifyEpicError(code, message) {
  const text = `${code || ''} ${message || ''}`.toLowerCase();

  if (
    (text.includes('already') && (text.includes('own') || text.includes('entitle'))) ||
    text.includes('exceeding the limit') ||
    text.includes('limit of 0') ||
    (text.includes('purchase_not_allowed') && text.includes('limit'))
  ) {
    return 'owned';
  }
  if (
    text.includes('offer_not_found') ||
    text.includes('no longer available') ||
    text.includes('not available') ||
    text.includes('expired')
  ) {
    return 'unavailable';
  }
  // Some free promotional packs (for example a Rocket Racing starter quest
  // pack) are listed in the shop but have no MtxCurrency price. Epic answers a
  // purchase attempt with "Could not find MtxCurrency- price for catalog item".
  // That is an unbuyable offer, not a dangerous price change, so skip it and
  // keep processing the rest of the shop.
  if (
    (text.includes('could not find') && text.includes('price')) ||
    text.includes('no price') ||
    text.includes('price not found')
  ) {
    return 'unavailable';
  }
  if (text.includes('rate') || text.includes('throttl') || text.includes('too many')) {
    return 'rate_limit';
  }
  if (
    text.includes('not_enough') ||
    text.includes('not enough') ||
    text.includes('insufficient') ||
    text.includes('price')
  ) {
    return 'unsafe';
  }
  if (
    text.includes('unauthorized') ||
    text.includes('oauth') ||
    text.includes('access token') ||
    text.includes('token expired')
  ) {
    return 'auth';
  }
  if (text.includes('entitlement') || text.includes('not eligible') || text.includes('not_eligible')) {
    return 'not_entitled';
  }
  return 'failed';
}

function countGrantedItems(data) {
  let count = 0;
  for (const notification of data?.notifications || []) {
    const items =
      (Array.isArray(notification?.lootResult?.items) && notification.lootResult.items) ||
      (Array.isArray(notification?.items) && notification.items) ||
      [];
    count += items.length;
  }
  return count;
}

async function purchaseOffer({ tokenManager, item }) {
  if (!item || !item.offerId) {
    throw new PurchaseResultError('No offer was supplied.', { classification: 'safety' });
  }
  if (!item.price || item.price.currencyType !== 'MtxCurrency') {
    throw new PurchaseResultError('Safety guard: offer is not MtxCurrency.', {
      classification: 'safety'
    });
  }

  const tokenFree = item.tokenFree === true;
  if (tokenFree) {
    const until = item.tokenUntil ? new Date(item.tokenUntil) : null;
    if (!until || Number.isNaN(until.getTime()) || until.getTime() <= Date.now()) {
      throw new PurchaseResultError(
        'Safety guard: Pirate Shop Access is no longer active for this offer.',
        { classification: 'safety' }
      );
    }
  } else if (Number(item.price.finalPrice) !== 0) {
    throw new PurchaseResultError('Safety guard: offer price is not 0 V-Bucks.', {
      classification: 'safety'
    });
  }

  const token = await tokenManager.getAccessToken();
  const endpoint = `${config.epic.mcpBase}/${encodeURIComponent(
    token.accountId
  )}/client/PurchaseCatalogEntry?profileId=common_core&rvn=-1`;

  const payload = {
    offerId: item.offerId,
    purchaseQuantity: 1,
    currency: 'MtxCurrency',
    currencySubType: item.price.currencySubType || '',
    expectedTotalPrice: 0,
    gameContext: ''
  };

  try {
    const response = await request(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `bearer ${token.accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': config.epic.userAgent
      },
      body: JSON.stringify(payload),
      timeoutMs: config.epic.timeoutMs
    });

    if (response.data?.errorCode) {
      const classification = classifyEpicError(
        response.data.errorCode,
        response.data.errorMessage || ''
      );
      throw new PurchaseResultError(
        response.data.errorMessage || response.data.errorCode,
        {
          status: response.status,
          epicCode: response.data.errorCode,
          classification,
          retryable: classification === 'rate_limit'
        }
      );
    }

    return response.data;
  } catch (err) {
    if (err instanceof PurchaseResultError) throw err;

    if (err instanceof HttpError) {
      const classification = classifyEpicError(err.epicCode, err.epicMessage || err.message);
      throw new PurchaseResultError(
        err.epicMessage || `Epic rejected the purchase (HTTP ${err.status}).`,
        {
          status: err.status,
          epicCode: err.epicCode,
          classification,
          retryable:
            classification === 'rate_limit' ||
            err.status === 429 ||
            err.status >= 500 ||
            err.status === 408,
          retryAfterMs: err.retryAfterMs,
          cause: err
        }
      );
    }

    throw err;
  }
}

function retryDelayMs(err, attempt) {
  if (err?.retryAfterMs) return Math.max(1500, err.retryAfterMs);
  const base = err?.status === 429 ? 5000 : 2000;
  return Math.min(30000, base * 2 ** attempt + Math.floor(Math.random() * 750));
}

async function claimOffer({
  tokenManager,
  item,
  maxRetries = 3,
  sleepFn = sleep,
  onRetry = null,
  purchaseFn = purchaseOffer
}) {
  let attempt = 0;
  let authRetried = false;

  while (true) {
    try {
      const data = await purchaseFn({ tokenManager, item });
      return {
        status: 'claimed',
        message: null,
        attempts: attempt + 1,
        grantedCount: countGrantedItems(data),
        data
      };
    } catch (err) {
      const isPurchaseError = err instanceof PurchaseResultError;
      const classification =
        isPurchaseError && item?.priceProbe && err.classification === 'unsafe'
          ? // The price came from dynamicBundleInfo, which is personalized and
            // cannot be verified from the catalog. Epic rejecting the zero
            // expectedTotalPrice means the bundle is not free right now; it
            // did not charge anything, so this is not a safety stop.
            'unavailable'
          : err.classification;

      if (isPurchaseError) {
        if (classification === 'owned') {
          return { status: 'owned', message: err.message, attempts: attempt + 1 };
        }
        if (classification === 'unavailable') {
          return { status: 'unavailable', message: err.message, attempts: attempt + 1 };
        }
        if (classification === 'safety' || classification === 'unsafe') {
          return {
            status: 'failed',
            message: err.message,
            attempts: attempt + 1,
            safetyStop: true
          };
        }
        if (err.classification === 'auth' && err.status === 401 && !authRetried) {
          authRetried = true;
          attempt += 1;
          tokenManager.invalidate();
          if (onRetry) onRetry({ attempt, reason: 'auth', error: err });
          await sleepFn(1000);
          continue;
        }
        if (err.retryable && attempt < maxRetries) {
          const wait = retryDelayMs(err, attempt);
          attempt += 1;
          logger.warn(
            `Purchase retry ${attempt}/${maxRetries} in ${wait}ms ` +
              `(${err.status || err.classification || 'purchase error'}).`
          );
          if (onRetry) onRetry({ attempt, reason: err.classification, error: err, waitMs: wait });
          await sleepFn(wait);
          continue;
        }
      } else if (attempt < maxRetries) {
        const wait = retryDelayMs(err, attempt);
        attempt += 1;
        logger.warn(
          `Purchase network retry ${attempt}/${maxRetries} in ${wait}ms ` +
            `(${err.status || err.code || 'network error'}).`
        );
        if (onRetry) onRetry({ attempt, reason: 'network', error: err, waitMs: wait });
        await sleepFn(wait);
        continue;
      }

      return { status: 'failed', message: err.message, attempts: attempt + 1 };
    }
  }
}

module.exports = {
  claimOffer,
  purchaseOffer,
  PurchaseResultError,
  classifyEpicError
};
