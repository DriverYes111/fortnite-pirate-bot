'use strict';

const config = require('../config');
const { request, HttpError } = require('../http');
const { withTokenRetry } = require('./retry');
const { itemList } = require('./profiles');
const { truncate } = require('../util');

class EpicCatalogError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'EpicCatalogError';
  }
}

async function fetchCatalog(tokenManager) {
  try {
    const response = await withTokenRetry(tokenManager, async () => {
      const token = await tokenManager.getAccessToken();
      return request(config.epic.storefrontUrl, {
        method: 'GET',
        headers: {
          Authorization: `bearer ${token.accessToken}`,
          Accept: 'application/json',
          'X-EpicGames-Language': 'en',
          'User-Agent': config.epic.userAgent
        },
        timeoutMs: config.epic.timeoutMs
      });
    });

    if (!response.data || !Array.isArray(response.data.storefronts)) {
      throw new EpicCatalogError('Epic returned an empty Item Shop catalog.');
    }
    return response.data;
  } catch (err) {
    if (err instanceof HttpError) {
      if (err.status === 401) {
        throw new EpicCatalogError(
          'Epic rejected the Item Shop request (401). If this continues, run /logout and /login.',
          { cause: err }
        );
      }
      if (err.status === 403) {
        throw new EpicCatalogError(
          'Epic refused access to the Item Shop (403). Check the Epic client credentials.',
          { cause: err }
        );
      }
      if (err.status === 429) {
        throw new EpicCatalogError('Epic is rate-limiting the Item Shop request. Try again shortly.', {
          cause: err
        });
      }
      throw new EpicCatalogError(
        `Could not fetch the Item Shop (${err.epicMessage || `HTTP ${err.status}`}).`,
        { cause: err }
      );
    }
    if (err instanceof EpicCatalogError) throw err;
    throw new EpicCatalogError(`Could not fetch the Item Shop: ${err.message}`, { cause: err });
  }
}

function flattenOffers(catalog) {
  const byId = new Map();

  for (const storefront of catalog?.storefronts || []) {
    for (const entry of storefront?.catalogEntries || []) {
      if (!entry?.offerId) continue;

      const existing = byId.get(entry.offerId);
      if (existing) {
        if (!existing._storefronts.includes(storefront.name || '')) {
          existing._storefronts.push(storefront.name || '');
        }
        continue;
      }

      byId.set(entry.offerId, {
        ...entry,
        _storefront: storefront.name || '',
        _storefronts: [storefront.name || '']
      });
    }
  }

  return [...byId.values()];
}

// DynamicBundle entries (offerType "DynamicBundle") carry no `prices` array.
// Their personalized price lives in `dynamicBundleInfo`, where Epic already
// subtracts the value of the items the account owns. Ignoring this shape made
// every unowned dynamic bundle look unpurchasable, which silently skipped free
// Item Shop bundles for accounts that do not own the whole set. The purchase
// endpoint accepts these "v2:/..." offer IDs (verified against a fully owned
// bundle, which answered "All items in this bundle are already owned").
function dynamicBundlePrice(entry) {
  const info = entry?.dynamicBundleInfo;
  if (!info || typeof info !== 'object') return null;
  // A real-money price list means the offer is not an Mtx purchase. Invalid
  // Mtx placeholders (finalPrice -1) still fall through to the personalized
  // dynamicBundleInfo price.
  const prices = Array.isArray(entry?.prices) ? entry.prices : [];
  // Compare currency casing loosely: Epic has returned both "MtxCurrency" and
  // "mtxcurrency" for the same field. A placeholder with an empty currency type
  // must not hide the personalized bundle price, but a genuine non-Mtx price
  // (for example RealMoney) still must.
  const nonMtxPrice = prices.some((price) => {
    const currency = String(price?.currencyType || '')
      .trim()
      .toLowerCase();
    return currency.length > 0 && currency !== 'mtxcurrency';
  });
  if (nonMtxPrice) return null;
  if (String(info.currencyType || '').toLowerCase() !== 'mtxcurrency') return null;

  // discountedBasePrice is personalized: Epic subtracts the value of items the
  // account already owns. It can go negative when the owned-value reduction is
  // larger than the bundle price; the effective price is then 0, not invalid.
  const rawFinalPrice = Number(info.discountedBasePrice);
  if (!Number.isFinite(rawFinalPrice)) return null;
  const finalPrice = Math.max(0, rawFinalPrice);

  // Keep a positive "was this paid?" signal for diagnostics. discountedBasePrice
  // is already personalized, so use the largest listed reference price.
  const bundleItems = Array.isArray(info.bundleItems) ? info.bundleItems : [];
  const itemTotal = bundleItems.reduce((sum, item) => {
    const value = Number(item?.regularPrice);
    return sum + (Number.isFinite(value) && value > 0 ? value : 0);
  }, 0);
  const regularBase = Number(info.regularBasePrice);
  const floor = Number(info.floorPrice);
  const regularPrice = Math.max(
    Number.isFinite(regularBase) && regularBase > 0 ? regularBase : 0,
    Number.isFinite(floor) && floor > 0 ? floor : 0,
    itemTotal
  );

  return {
    currencyType: 'MtxCurrency',
    currencySubType: typeof info.currencySubType === 'string' ? info.currencySubType : '',
    regularPrice,
    basePrice: regularPrice,
    finalPrice
  };
}

// True when the offer has no explicit Mtx price list and must be priced from
// dynamicBundleInfo. The purchase path uses this to treat an Epic price
// rejection as "unavailable" instead of a dangerous safety stop.
function isDynamicBundlePriced(entry) {
  if (!entry?.dynamicBundleInfo) return false;
  const prices = Array.isArray(entry?.prices) ? entry.prices : [];
  return !prices.some((price) => {
    if (String(price?.currencyType || '').toLowerCase() !== 'mtxcurrency') return false;
    if (price.finalPrice === null || price.finalPrice === undefined || price.finalPrice === '') {
      return false;
    }
    const finalPrice = Number(price.finalPrice);
    return Number.isFinite(finalPrice) && finalPrice >= 0;
  });
}

function getMtxPrice(entry) {
  const prices = Array.isArray(entry?.prices) ? entry.prices : [];
  const valid = prices.filter((price) => {
    if (String(price?.currencyType || '').toLowerCase() !== 'mtxcurrency') return false;
    if (price.finalPrice === null || price.finalPrice === undefined || price.finalPrice === '') {
      return false;
    }
    const finalPrice = Number(price.finalPrice);
    return Number.isFinite(finalPrice) && finalPrice >= 0;
  });
  if (valid.length === 0) return dynamicBundlePrice(entry);
  // Prefer an explicit 0-price entry if Epic returns more than one Mtx price.
  // A missing/negative price is not a purchasable price and must not make a
  // paid offer look free.
  const chosen = valid.find((price) => Number(price.finalPrice) === 0) || valid[0];
  // Normalize Epic's currency casing so the purchase guard and token-coverage
  // check see exactly one spelling.
  return { ...chosen, currencyType: 'MtxCurrency' };
}

const NON_COSMETIC_ATHENA = /^athena(quest|challenge|battlepass|account|resource|token|currency)/i;

// Rocket Racing / vehicle cosmetics use their own backend prefixes instead of
// Athena*. They are sold in the Item Shop and are covered by Pirate Shop
// Access, but the old allowlist dropped them before they reached the queue.
const VEHICLE_COSMETIC_PREFIX =
  /^(carbody|carskin|cardecal|wheel|booster|boost|drifttrail)(_|$)/i;

function isVehicleCosmeticPrefix(prefix) {
  const value = String(prefix || '').toLowerCase();
  if (
    value === 'vehicle' ||
    value === 'vehiclecosmetic' ||
    value === 'vehiclecosmetics' ||
    value.startsWith('vehiclecosmetics_')
  ) {
    return true;
  }
  return VEHICLE_COSMETIC_PREFIX.test(value);
}

function isVehicleCosmeticTemplate(templateId) {
  const value = String(templateId || '').trim();
  if (!value) return false;
  const colon = value.indexOf(':');
  return isVehicleCosmeticPrefix(colon === -1 ? value : value.slice(0, colon));
}

function isCosmeticTemplate(templateId) {
  if (typeof templateId !== 'string') return false;
  const value = templateId.trim();
  if (!value) return false;

  // Vehicle grants are sometimes delivered as a bare backend id
  // ("CarBody_Lime") instead of the usual "Type:Id" wrapper.
  const colon = value.indexOf(':');
  if (colon === -1) return isVehicleCosmeticPrefix(value);

  const prefix = value.slice(0, colon);
  const lower = prefix.toLowerCase();
  if (lower.startsWith('athena')) return !NON_COSMETIC_ATHENA.test(lower);
  if (lower.startsWith('sparks')) return true;
  if (lower.startsWith('cosmetic')) return true;
  // Banners are cosmetic profile items; they are rarely sold in the Item Shop,
  // but a free or token-covered banner should not be dropped by the filter.
  if (lower.startsWith('homebasebanner')) return true;
  return isVehicleCosmeticPrefix(prefix);
}

function cosmeticGrants(entry) {
  // Epic normally lists granted items in itemGrants. A few offer shapes put
  // bonus cosmetics in additionalGrants instead; missing them would make a
  // partly owned bundle look fully owned and skip a free claim. Merge both
  // lists and de-duplicate so a repeated grant does not turn a single into a
  // bundle.
  const seen = new Set();
  const grants = [];
  const add = (grant) => {
    if (!grant || !isCosmeticTemplate(grant.templateId)) return;
    const key = String(grant.templateId);
    if (seen.has(key)) return;
    seen.add(key);
    grants.push(grant);
  };
  for (const list of [entry?.itemGrants, entry?.additionalGrants]) {
    if (!Array.isArray(list)) continue;
    for (const grant of list) add(grant);
  }
  // DynamicBundles also describe their contents in dynamicBundleInfo. If Epic
  // ever omits itemGrants for one of them, using only the grant arrays would
  // make an unowned bundle look fully owned (or untrackable). The bundle items
  // are exactly what a purchase grants, so merge them with de-duplication.
  for (const bundleItem of entry?.dynamicBundleInfo?.bundleItems || []) {
    const item = bundleItem?.item;
    if (!item) continue;
    add({
      templateId: item.templateId,
      quantity: item.quantity,
      attributes: item.attributes
    });
  }
  return grants;
}

function metaMap(entry) {
  const map = new Map();
  for (const pair of entry?.metaInfo || []) {
    if (pair?.key) map.set(pair.key, pair.value);
  }
  return map;
}

function offerLabel(entry) {
  const meta = metaMap(entry);
  let label = entry?.title || entry?.devName || '';

  label = String(label)
    .replace(/^\[[^\]]*\]\s*/, '')
    .replace(/^\d+\s*x\s*/i, '')
    .replace(/\s+for\s+-?[\d,.]+\s+(?:MtxCurrency|RealMoney).*$/i, '')
    .trim();

  if (!label || /^v2:/i.test(label)) {
    const webUrl = meta.get('webURL') || entry?.meta?.webURL;
    if (webUrl) {
      const slug = String(webUrl).split('/').filter(Boolean).pop() || '';
      label = slug
        .replace(/\.(png|jpe?g|webp)$/i, '')
        .replace(/-/g, ' ')
        .replace(/\b\w/g, (char) => char.toUpperCase());
    }
  }

  if (!label) label = entry?.offerId || 'Unknown offer';
  return truncate(label, 80);
}

function isBundleOffer(entry) {
  const grants = cosmeticGrants(entry);
  const meta = metaMap(entry);
  const haystack = `${entry?.offerType || ''} ${entry?.devName || ''} ${
    meta.get('webURL') || ''
  } ${entry?.catalogGroup || ''}`;
  return grants.length > 1 || /bundle/i.test(haystack);
}

const TOKEN_SHOP_STOREFRONTS = new Set([
  'brweeklystorefront',
  'brdailystorefront',
  'brspecialdaily',
  'brspecialfeatured',
  'brstandalonestorefront',
  'communityvotewinners'
]);

function buildInventory(catalog, ownedTemplateIds, options = {}) {
  const tokenActive = Boolean(options.tokenActive);
  const tokenUntil = options.tokenUntil || null;
  const owned = ownedTemplateIds instanceof Set ? ownedTemplateIds : new Set(ownedTemplateIds || []);
  const offers = flattenOffers(catalog);

  const mtxOffers = [];
  const zeroPriceOffers = [];
  const zeroPricePaidOffers = [];
  const tokenCoveredOffers = [];
  const eligible = [];
  const ownedEligible = [];
  let vehicleOffers = 0;
  let vehicleEligible = 0;
  let vehicleOwned = 0;
  let vehicleSkipped = 0;
  let vehicleSkippedUnowned = 0;
  let vehicleSkippedNoPrice = 0;
  let vehicleSkippedExcluded = 0;
  const vehicleSkippedUnownedItems = [];
  // DynamicBundle offers have no price list; their personalized price lives in
  // dynamicBundleInfo. Count them separately so /health can prove they are
  // being considered.
  let dynamicBundleOffers = 0;
  let dynamicBundleEligible = 0;
  let dynamicBundleOwned = 0;
  // Paid cosmetic offers that are not in any recognized token storefront. This
  // is a diagnostic only: recognize new storefronts deliberately instead of
  // buying everything with a cosmetic grant.
  let uncoveredCosmeticOffers = 0;
  const uncoveredCosmeticItems = [];
  // Unowned cosmetics in a recognized token storefront that have no
  // MtxCurrency price at all. These cannot be purchased through the Mtx
  // endpoint (Epic answers "Could not find MtxCurrency price"), so they are
  // reported instead of queued.
  let unpricedCosmeticOffers = 0;
  const unpricedCosmeticItems = [];

  for (const entry of offers) {
    const price = getMtxPrice(entry);
    const grants = cosmeticGrants(entry);
    const meta = metaMap(entry);
    const storefronts = Array.isArray(entry._storefronts)
      ? entry._storefronts
      : [entry._storefront || ''];
    const dynamicBundle = isDynamicBundlePriced(entry);
    if (dynamicBundle) dynamicBundleOffers += 1;
    // Vehicle cosmetics are Item Shop items even when Epic gives them their
    // own storefront. Their grant type is unambiguous, so token coverage does
    // not depend on the storefront name.
    const hasVehicleGrant = grants.some((grant) =>
      isVehicleCosmeticTemplate(grant?.templateId)
    );
    if (hasVehicleGrant) vehicleOffers += 1;
    const inTokenShop =
      hasVehicleGrant ||
      storefronts.some((name) => TOKEN_SHOP_STOREFRONTS.has(String(name).toLowerCase()));
    const excludedFromToken = [...meta.entries()].some(
      ([key, value]) =>
        String(key).toLowerCase() === 'delilahshopexcluded' &&
        String(value).toLowerCase() === 'true'
    );

    if (price && !dynamicBundle) mtxOffers.push(entry);

    const actualZeroPrice = Boolean(price && Number(price.finalPrice) === 0);
    // A token only makes a real MtxCurrency offer free. Offers with no Mtx
    // price (for example a Rocket Racing quest pack priced in another
    // currency) are not purchasable through the MtxCurrency endpoint; queueing
    // one causes Epic to reject the whole run.
    const tokenCovered =
      tokenActive &&
      !actualZeroPrice &&
      inTokenShop &&
      grants.length > 0 &&
      !excludedFromToken &&
      Boolean(price) &&
      price.currencyType === 'MtxCurrency';

    if (!actualZeroPrice && !tokenCovered) {
      if (
        price &&
        grants.length > 0 &&
        !inTokenShop &&
        !excludedFromToken
      ) {
        const unowned = grants.filter(
          (grant) => grant.templateId && !owned.has(grant.templateId)
        );
        if (unowned.length > 0) {
          uncoveredCosmeticOffers += 1;
          if (uncoveredCosmeticItems.length < 10) {
            uncoveredCosmeticItems.push({
              offerId: entry.offerId,
              label: offerLabel(entry),
              storefronts,
              unownedGrants: unowned
                .map((grant) => grant.templateId)
                .slice(0, 8)
            });
          }
        }
      }

      if (
        !price &&
        !hasVehicleGrant &&
        grants.length > 0 &&
        inTokenShop &&
        !excludedFromToken
      ) {
        const unowned = grants.filter(
          (grant) => grant.templateId && !owned.has(grant.templateId)
        );
        if (unowned.length > 0) {
          unpricedCosmeticOffers += 1;
          if (unpricedCosmeticItems.length < 10) {
            unpricedCosmeticItems.push({
              offerId: entry.offerId,
              label: offerLabel(entry),
              storefronts,
              unownedGrants: unowned
                .map((grant) => grant.templateId)
                .slice(0, 8)
            });
          }
        }
      }

      if (hasVehicleGrant) {
        vehicleSkipped += 1;
        if (!price) vehicleSkippedNoPrice += 1;
        else if (excludedFromToken) vehicleSkippedExcluded += 1;
        const unownedVehicleGrants = grants.filter(
          (grant) => grant.templateId && !owned.has(grant.templateId)
        );
        if (unownedVehicleGrants.length > 0) {
          vehicleSkippedUnowned += 1;
          if (vehicleSkippedUnownedItems.length < 10) {
            vehicleSkippedUnownedItems.push({
              offerId: entry.offerId,
              label: offerLabel(entry),
              reason: !price
                ? 'no_mtx_price'
                : excludedFromToken
                  ? 'excluded'
                  : tokenActive
                    ? 'uncovered'
                    : 'token_inactive',
              unownedGrants: unownedVehicleGrants
                .map((grant) => grant.templateId)
                .slice(0, 8)
            });
          }
        }
      }
      continue;
    }

    if (actualZeroPrice) {
      // Dynamic-bundle prices are personalized from ownership, not token
      // evidence, so they must not distort the pricing fallback ratio.
      if (!dynamicBundle) {
        zeroPriceOffers.push(entry);

        const wasPaid = [price.regularPrice, price.basePrice, price.dynamicRegularPrice].some(
          (value) => Number(value) > 0
        );
        if (wasPaid) zeroPricePaidOffers.push(entry);
      }
    } else {
      tokenCoveredOffers.push(entry);
    }

    if (grants.length === 0) continue;

    const seen = new Set();
    const unownedGrants = [];
    for (const grant of grants) {
      if (!grant.templateId || seen.has(grant.templateId)) continue;
      seen.add(grant.templateId);
      if (!owned.has(grant.templateId)) unownedGrants.push(grant);
    }

    const effectivePrice =
      actualZeroPrice
        ? price
        : {
            ...(price || {}),
            currencyType: 'MtxCurrency',
            currencySubType: price?.currencySubType || '',
            regularPrice:
              Number(price?.regularPrice) || Number(price?.basePrice) || 0,
            finalPrice: 0,
            basePrice: Number(price?.basePrice) || Number(price?.regularPrice) || 0
          };

    const item = {
      offerId: entry.offerId,
      label: offerLabel(entry),
      price: effectivePrice,
      entry,
      grants,
      unownedGrants,
      isBundle: isBundleOffer(entry),
      section: entry._storefront || '',
      tokenFree: tokenCovered,
      tokenUntil: tokenCovered ? tokenUntil : null,
      // A price taken from dynamicBundleInfo is personalized and cannot be
      // independently confirmed. A price rejection from Epic means nothing
      // was bought, so the purchase path records it as unavailable instead of
      // tripping the safety stop.
      priceProbe: dynamicBundle
    };

    if (unownedGrants.length === 0) {
      ownedEligible.push(item);
      if (hasVehicleGrant) vehicleOwned += 1;
      if (dynamicBundle) dynamicBundleOwned += 1;
    } else {
      eligible.push(item);
      if (hasVehicleGrant) vehicleEligible += 1;
      if (dynamicBundle) dynamicBundleEligible += 1;
    }
  }

  return {
    offers,
    mtxOffers,
    zeroPriceOffers,
    zeroPricePaidOffers,
    tokenCoveredOffers,
    eligible,
    ownedEligible,
    eligibleCount: eligible.length,
    ownedCount: ownedEligible.length,
    zeroPriceCosmeticCount: eligible.length + ownedEligible.length,
    naturalFreeEligibleCount: eligible.filter((item) => !item.tokenFree).length,
    tokenCoveredEligibleCount: eligible.filter((item) => item.tokenFree).length,
    tokenCoveredCount: tokenCoveredOffers.length,
    vehicleOffers,
    vehicleEligible,
    vehicleOwned,
    vehicleSkipped,
    vehicleSkippedUnowned,
    vehicleSkippedNoPrice,
    vehicleSkippedExcluded,
    vehicleSkippedUnownedItems,
    dynamicBundleOffers,
    dynamicBundleEligible,
    dynamicBundleOwned,
    uncoveredCosmeticOffers,
    uncoveredCosmeticItems,
    unpricedCosmeticOffers,
    unpricedCosmeticItems
  };
}

function pirateTokenItems(commonCoreProfile) {
  const tokens = [];

  for (const item of itemList(commonCoreProfile)) {
    const templateId = String(item?.templateId || '');
    const match = templateId.match(/^Token:delilahshoptoken_?(\d{4})$/i);
    if (!match) continue;

    tokens.push({
      templateId,
      year: Number(match[1]),
      quantity: Number(item.quantity) || 0,
      attributes: item.attributes || {}
    });
  }

  return tokens;
}

function pirateProfileStatus(commonCoreProfile) {
  const attributes = commonCoreProfile?.stats?.attributes || {};
  const purchases = attributes.in_app_purchases || {};
  const rawUntil =
    purchases.purchaseProcessingOverride?.delilahShopUntil ||
    purchases.delilahShopUntil ||
    null;
  const until = parseDate(rawUntil);
  const rawActivatedTokens = purchases.activatedDelilahTokens;
  const activatedTokenList = Array.isArray(rawActivatedTokens)
    ? rawActivatedTokens
    : typeof rawActivatedTokens === 'string'
      ? rawActivatedTokens.split(/[,;\s]+/).filter(Boolean)
      : rawActivatedTokens && typeof rawActivatedTokens === 'object'
        ? // Some profile revisions store this as a map keyed by token id.
          Object.keys(rawActivatedTokens)
        : [];
  const activatedTokens = activatedTokenList
    .map((value) => {
      if (typeof value === 'string') return value;
      if (value && typeof value === 'object') {
        return value.templateId || value.token || value.id || '';
      }
      return '';
    })
    .filter((value) => typeof value === 'string' && value.length > 0);

  return {
    until: until ? until.toISOString() : null,
    active: Boolean(until && until.getTime() > Date.now()),
    activatedTokens
  };
}

function itemMentionsPirate(item) {
  const pirate = /delilah|pirateshop|plunder/i;
  if (pirate.test(String(item?.templateId || ''))) return true;

  const attributes = item?.attributes;
  if (!attributes || typeof attributes !== 'object') return false;

  for (const [key, value] of Object.entries(attributes)) {
    if (pirate.test(key)) return true;
    if (typeof value === 'string' && pirate.test(value)) return true;
  }
  return false;
}

const EXPIRATION_KEY = /expir|end_?time|end_?date|valid_?until|until/i;
const ACTIVATION_KEY = /activ|start_?time|start_?date|started/i;
const PIRATE_DURATION_MS = 14 * 24 * 60 * 60 * 1000;

function parseDate(value) {
  if (typeof value === 'number') {
    if (value > 1e12) return new Date(value);
    if (value > 1e9) return new Date(value * 1000);
    return null;
  }
  if (typeof value !== 'string') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function findPirateExpiration(items) {
  let latest = null;

  const consider = (date) => {
    if (date && (!latest || date.getTime() > latest.getTime())) latest = date;
  };

  const scan = (value, depth) => {
    if (!value || depth > 5) return;

    if (Array.isArray(value)) {
      for (const entry of value) scan(entry, depth + 1);
      return;
    }

    if (typeof value !== 'object') return;

    for (const [key, entry] of Object.entries(value)) {
      const date = parseDate(entry);
      if (date) {
        if (EXPIRATION_KEY.test(key)) consider(date);
        else if (ACTIVATION_KEY.test(key)) consider(new Date(date.getTime() + PIRATE_DURATION_MS));
      }
      if (entry && typeof entry === 'object') scan(entry, depth + 1);
    }
  };

  for (const item of items) scan(item?.attributes, 0);
  return latest ? latest.toISOString() : null;
}

function detectPirateStatus(commonCoreProfile, inventory) {
  const tokenItems = pirateTokenItems(commonCoreProfile);
  const relatedItems = itemList(commonCoreProfile).filter((item) => itemMentionsPirate(item));
  const itemExpiration = findPirateExpiration(relatedItems);
  const profileStatus = pirateProfileStatus(commonCoreProfile);

  const expirationCandidates = [profileStatus.until, itemExpiration]
    .filter(Boolean)
    .map((value) => new Date(value))
    .filter((date) => !Number.isNaN(date.getTime()));
  let expiration = expirationCandidates.length
    ? new Date(Math.max(...expirationCandidates.map((date) => date.getTime()))).toISOString()
    : null;

  const zeroPriceOffers = Array.isArray(inventory?.zeroPriceOffers)
    ? inventory.zeroPriceOffers
    : [];
  const zeroPricePaidOffers = Array.isArray(inventory?.zeroPricePaidOffers)
    ? inventory.zeroPricePaidOffers
    : [];
  const mtxOffers = Array.isArray(inventory?.mtxOffers) ? inventory.mtxOffers : [];

  const zeroPriceCount = zeroPriceOffers.length;
  const paidButFreeCount = zeroPricePaidOffers.length;
  const mtxOfferCount = mtxOffers.length;
  const freeRatio = mtxOfferCount > 0 ? zeroPriceCount / mtxOfferCount : 0;
  const paidRatio = mtxOfferCount > 0 ? paidButFreeCount / mtxOfferCount : 0;
  const activeFromPricing = mtxOfferCount > 0 && (freeRatio > 0.5 || paidRatio > 0.5);

  // Pricing can prove the token is active even when the profile override is
  // missing, but a past expiration date cannot. Do not display a misleading
  // "active until <past>" date; the runner supplies a short claim grace period.
  if (
    activeFromPricing &&
    expiration &&
    new Date(expiration).getTime() <= Date.now()
  ) {
    expiration = null;
  }

  const itemExpiry = itemExpiration ? new Date(itemExpiration) : null;
  const activeFromProfile = Boolean(
    profileStatus.active || (itemExpiry && itemExpiry.getTime() > Date.now())
  );
  const active = activeFromPricing || activeFromProfile;

  const activatedYears = profileStatus.activatedTokens
    .map((token) => String(token).match(/delilahshoptoken_?(\d{4})/i))
    .filter(Boolean)
    .map((match) => Number(match[1]));

  return {
    active,
    activeFromPricing,
    activeFromProfile,
    ratio: freeRatio,
    freeRatio,
    paidRatio,
    zeroPriceCount,
    paidButFreeCount,
    mtxOfferCount,
    tokenItems,
    tokenOwned: tokenItems.length > 0,
    expiration,
    activeUntil: expiration,
    activatedTokens: profileStatus.activatedTokens,
    activatedYears,
    tokenCoveredCount: Number(inventory?.tokenCoveredCount) || 0,
    source: activeFromProfile ? 'profile' : activeFromPricing ? 'pricing' : 'none'
  };
}

function sortForClaiming(items) {
  return [...items].sort((a, b) => {
    if (a.isBundle !== b.isBundle) return a.isBundle ? -1 : 1;
    if (a.isBundle && b.isBundle) {
      return b.unownedGrants.length - a.unownedGrants.length || a.label.localeCompare(b.label);
    }
    return a.label.localeCompare(b.label);
  });
}

module.exports = {
  fetchCatalog,
  flattenOffers,
  getMtxPrice,
  isDynamicBundlePriced,
  isCosmeticTemplate,
  cosmeticGrants,
  offerLabel,
  isBundleOffer,
  buildInventory,
  detectPirateStatus,
  pirateProfileStatus,
  sortForClaiming,
  EpicCatalogError
};
