'use strict';

const config = require('../config');
const { logger, errorInfo } = require('../logger');
const { sleep, randomInt } = require('../util');
const { queryProfile, collectOwnedTemplateIds, getVbucksBalance } = require('../epic/profiles');
const {
  fetchCatalog,
  buildInventory,
  detectPirateStatus,
  pirateProfileStatus,
  sortForClaiming
} = require('../epic/catalog');
const { claimOffer } = require('../epic/purchase');

class ClaimRunner {
  constructor({ tokenManager, label, deps = {} }) {
    this.tokenManager = tokenManager;
    this.label = label || null;
    this.active = null;
    this.deps = {
      fetchCatalog,
      queryProfile,
      collectOwnedTemplateIds,
      getVbucksBalance,
      buildInventory,
      detectPirateStatus,
      pirateProfileStatus,
      sortForClaiming,
      claimOffer,
      ...deps
    };
  }

  isRunning() {
    return Boolean(this.active);
  }

  async run(options = {}) {
    if (this.active) {
      return { started: false, reason: 'already_running' };
    }

    const promise = this._run(options);
    this.active = promise;

    try {
      const summary = await promise;
      return { started: true, summary };
    } finally {
      this.active = null;
    }
  }

  async _run({
    source = 'manual',
    dryRun = config.claim.dryRun,
    initialDelayMs = 0,
    onProgress = null
  } = {}) {
    const startedMs = Date.now();
    const summary = {
      source,
      dryRun,
      status: 'running',
      startedAt: new Date(startedMs).toISOString(),
      finishedAt: null,
      durationMs: null,
      accountId: null,
      displayName: null,
      shopExpiresAt: null,
      pirate: null,
      inventory: {
        eligibleCount: 0,
        ownedCount: 0,
        zeroPriceCosmeticCount: 0
      },
      vbucks: {
        guard: config.claim.vbucksBalanceGuard,
        before: null,
        after: null,
        spent: null,
        warning: false,
        error: null
      },
      claimed: [],
      owned: [],
      unavailable: [],
      failed: [],
      coveredByBundles: [],
      warnings: [],
      preview: null,
      error: null,
      safetyStop: false
    };

    let consecutiveAuthFailures = 0;

    const progress = (payload) => {
      if (typeof onProgress !== 'function') return;
      try {
        const result = onProgress(payload);
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch {
        // Progress rendering must never break a claim run.
      }
    };

    try {
      if (initialDelayMs > 0) {
        logger.info(`Waiting ${Math.round(initialDelayMs / 1000)}s for the Item Shop to settle.`);
        await sleep(initialDelayMs);
      }

      const token = await this.tokenManager.getAccessToken();
      summary.accountId = token.accountId;
      summary.displayName = token.displayName || null;

      const [catalog, commonCore, athena] = await Promise.all([
        this.deps.fetchCatalog(this.tokenManager),
        this.deps.queryProfile(this.tokenManager, 'common_core'),
        this.deps.queryProfile(this.tokenManager, 'athena')
      ]);

      summary.shopExpiresAt = catalog.expiration || null;
      summary.vbucks.before = this.deps.getVbucksBalance(commonCore.profile);

      const profileStatus = this.deps.pirateProfileStatus(commonCore.profile);
      const ownedTemplates = this.deps.collectOwnedTemplateIds(athena.profile, commonCore.profile);
      let inventory = this.deps.buildInventory(catalog, ownedTemplates, {
        tokenActive: profileStatus.active,
        tokenUntil: profileStatus.until
      });
      let pirate = this.deps.detectPirateStatus(commonCore.profile, inventory);

      // If the profile override is missing but the catalog itself proves the
      // token is active, rebuild with token coverage. Require a previously
      // activated token so a generic free-item event cannot make paid offers
      // look free.
      if (
        !profileStatus.active &&
        pirate.activeFromPricing &&
        pirate.activatedYears.length > 0
      ) {
        // Pricing was observed only now, so grant a short grace window rather
        // than assuming coverage until the shop rotates. The next cycle
        // re-evaluates the catalog anyway.
        const fallbackUntil = new Date(Date.now() + 60 * 60 * 1000).toISOString();
        inventory = this.deps.buildInventory(catalog, ownedTemplates, {
          tokenActive: true,
          tokenUntil: fallbackUntil
        });
        pirate = this.deps.detectPirateStatus(commonCore.profile, inventory);
        logger.info(
          'Pirate Shop pricing indicates an active token; using the catalog pricing fallback.'
        );
      }

      summary.pirate = {
        active: pirate.active,
        source: pirate.source,
        expiration: pirate.expiration,
        activeUntil: pirate.activeUntil,
        activatedYears: pirate.activatedYears,
        tokenOwned: pirate.tokenOwned,
        tokenYears: pirate.tokenItems.map((item) => item.year),
        zeroPriceCount: pirate.zeroPriceCount,
        paidButFreeCount: pirate.paidButFreeCount,
        mtxOfferCount: pirate.mtxOfferCount,
        tokenCoveredCount: pirate.tokenCoveredCount
      };
      summary.inventory = {
        eligibleCount: inventory.eligibleCount,
        ownedCount: inventory.ownedCount,
        zeroPriceCosmeticCount: inventory.zeroPriceCosmeticCount,
        naturalFreeEligibleCount: inventory.naturalFreeEligibleCount,
        tokenCoveredEligibleCount: inventory.tokenCoveredEligibleCount,
        tokenCoveredCount: inventory.tokenCoveredCount,
        vehicleOffers: inventory.vehicleOffers,
        vehicleEligible: inventory.vehicleEligible,
        vehicleOwned: inventory.vehicleOwned,
        vehicleSkipped: inventory.vehicleSkipped,
        vehicleSkippedUnowned: inventory.vehicleSkippedUnowned,
        vehicleSkippedNoPrice: inventory.vehicleSkippedNoPrice,
        vehicleSkippedExcluded: inventory.vehicleSkippedExcluded,
        vehicleSkippedUnownedItems: inventory.vehicleSkippedUnownedItems,
        dynamicBundleOffers: inventory.dynamicBundleOffers,
        dynamicBundleEligible: inventory.dynamicBundleEligible,
        dynamicBundleOwned: inventory.dynamicBundleOwned,
        uncoveredCosmeticOffers: inventory.uncoveredCosmeticOffers,
        uncoveredCosmeticItems: inventory.uncoveredCosmeticItems,
        unpricedCosmeticOffers: inventory.unpricedCosmeticOffers,
        unpricedCosmeticItems: inventory.unpricedCosmeticItems
      };

      if (pirate.active && inventory.uncoveredCosmeticOffers > 0) {
        logger.warn(
          `${inventory.uncoveredCosmeticOffers} unowned paid cosmetic offer(s) are in a storefront ` +
            'that is not recognized as Pirate Shop coverage; they were not queued.'
        );
      }
      if (pirate.active && inventory.unpricedCosmeticOffers > 0) {
        logger.warn(
          `${inventory.unpricedCosmeticOffers} unowned cosmetic offer(s) have no MtxCurrency price ` +
            'and cannot be purchased directly; they were not queued.'
        );
      }

      progress({ phase: 'loaded', summary });

      // Never stop just because Pirate Shop Access is inactive: naturally free
      // 0 V-Buck offers are still claimable. The price guard in purchase.js
      // independently verifies each item before buying.
      const queue = this.deps.sortForClaiming(inventory.eligible);
      let total = queue.length;

      if (dryRun) {
        summary.status = 'dry_run';
        summary.preview = queue.map((item) => ({
          offerId: item.offerId,
          label: item.label,
          isBundle: item.isBundle,
          grants: item.unownedGrants.map((grant) => grant.templateId)
        }));
        logger.info(`Dry run: ${summary.preview.length} eligible offer(s), nothing purchased.`);
        return summary;
      }

      if (queue.length === 0) {
        summary.status = pirate.active ? 'nothing_to_claim' : 'inactive';
        logger.info(
          pirate.active
            ? 'No unowned free cosmetic offers found in the current shop.'
            : 'Pirate Shop Access is not active and no naturally free cosmetic offers are unowned.'
        );
        return summary;
      }

      let bundles = queue.filter((item) => item.isBundle);
      let singles = queue.filter((item) => !item.isBundle);
      let processed = 0;
      let purchaseCount = 0;

      // Bundle purchases can take a few seconds to appear in QueryProfile.
      // Track the grants locally so a lagging profile does not make us buy a
      // single that the bundle already included (Epic answers that with
      // purchase_not_allowed / "exceeding the limit of 0").
      const claimedGrantIds = new Set();

      const processItem = async (item, phase) => {
        if (purchaseCount > 0) {
          const delay = randomInt(config.claim.delayMinMs, config.claim.delayMaxMs);
          await sleep(delay);
        }
        purchaseCount += 1;
        processed += 1;

        progress({
          phase,
          index: processed,
          total,
          current: item.label,
          summary
        });

        const result = await this.deps.claimOffer({
          tokenManager: this.tokenManager,
          item,
          onRetry: ({ attempt, reason }) => {
            progress({
              phase,
              index: processed,
              total,
              current: `${item.label} (retry ${attempt}: ${reason})`,
              summary
            });
          }
        });

        if (result.status === 'claimed') {
          for (const grant of item.unownedGrants) claimedGrantIds.add(grant.templateId);
          summary.claimed.push({
            offerId: item.offerId,
            label: item.label,
            isBundle: item.isBundle,
            grants: item.unownedGrants.map((grant) => grant.templateId),
            attempts: result.attempts
          });
          consecutiveAuthFailures = 0;
        } else if (result.status === 'owned') {
          summary.owned.push({
            offerId: item.offerId,
            label: item.label,
            message: result.message
          });
          consecutiveAuthFailures = 0;
        } else if (result.status === 'unavailable') {
          summary.unavailable.push({
            offerId: item.offerId,
            label: item.label,
            message: result.message
          });
          consecutiveAuthFailures = 0;
        } else {
          summary.failed.push({
            offerId: item.offerId,
            label: item.label,
            message: result.message,
            attempts: result.attempts
          });
          // The item label and Epic error go only into the user's private DM.
          // The shared process log records that a failure happened, not what
          // another allowlisted user was trying to claim.
          logger.warn(
            `A claim failed (${result.attempts || 0} attempt(s)); details are in the private summary.`
          );

          if (result.safetyStop) summary.safetyStop = true;
          if (/auth|401|session|token/i.test(result.message || '')) {
            consecutiveAuthFailures += 1;
          }

          if (summary.safetyStop || consecutiveAuthFailures >= 3) {
            const error = new Error(
              summary.safetyStop
                ? 'Safety stop: a purchase failed a price/safety check.'
                : 'Stopping after repeated authentication failures.'
            );
            error.abortClaim = true;
            throw error;
          }
        }

        progress({ phase, index: processed, total, current: item.label, summary });
      };

      if (bundles.length > 0) {
        progress({ phase: 'bundles', index: 0, total, summary });

        for (const bundle of bundles) {
          await processItem(bundle, 'bundles');
        }

        // Bundles can include items that are also sold individually.
        // Refresh ownership before touching singles to avoid duplicate claims.
        try {
          const [athenaAfter, commonAfter] = await Promise.all([
            this.deps.queryProfile(this.tokenManager, 'athena'),
            this.deps.queryProfile(this.tokenManager, 'common_core')
          ]);
          const ownedAfter = this.deps.collectOwnedTemplateIds(
            athenaAfter.profile,
            commonAfter.profile
          );

          // The token makes purchases free, but verify the wallet after the
          // bundle batch. If anything was charged, stop before the singles.
          summary.vbucks.after = this.deps.getVbucksBalance(commonAfter.profile);
          if (
            summary.vbucks.before !== null &&
            summary.vbucks.after !== null &&
            summary.vbucks.after < summary.vbucks.before
          ) {
            summary.vbucks.spent = summary.vbucks.before - summary.vbucks.after;
            summary.vbucks.warning = true;
            summary.safetyStop = true;
            const error = new Error(
              `Safety stop: V-Bucks balance dropped from ${summary.vbucks.before} to ${summary.vbucks.after} after bundles.`
            );
            error.abortClaim = true;
            throw error;
          }

          const remainingSingles = [];
          for (const item of singles) {
            const stillMissing = item.unownedGrants.some(
              (grant) =>
                !ownedAfter.has(grant.templateId) && !claimedGrantIds.has(grant.templateId)
            );
            if (stillMissing) remainingSingles.push(item);
            else summary.coveredByBundles.push({ offerId: item.offerId, label: item.label });
          }
          singles = remainingSingles;
          total = processed + singles.length;
        } catch (err) {
          if (err.abortClaim) throw err;
          summary.warnings.push(
            `Could not refresh ownership after bundles: ${errorInfo(err).message}`
          );
          logger.warn('Ownership refresh after bundles failed', errorInfo(err));
        }
      }

      if (singles.length > 0) {
        progress({ phase: 'singles', index: processed, total, summary });
        for (const single of singles) {
          await processItem(single, 'singles');
        }
      }

      // Best-effort final balance check. The per-offer price guard above is the
      // real protection; this catches anything unexpected.
      try {
        const finalCommon = await this.deps.queryProfile(this.tokenManager, 'common_core');
        summary.vbucks.after = this.deps.getVbucksBalance(finalCommon.profile);

        if (
          summary.vbucks.before !== null &&
          summary.vbucks.after !== null &&
          summary.vbucks.after < summary.vbucks.before
        ) {
          summary.vbucks.spent = summary.vbucks.before - summary.vbucks.after;
          summary.vbucks.warning = true;
        }
      } catch (err) {
        summary.vbucks.error = errorInfo(err).message;
        summary.warnings.push(`Final V-Bucks check failed: ${summary.vbucks.error}`);
        logger.warn('Final V-Bucks check failed', errorInfo(err));
      }

      summary.status = summary.failed.length > 0 ? 'partial' : 'ok';
      logger.info(
        `Claim run finished in ${Math.round((Date.now() - startedMs) / 1000)}s: ` +
          `${summary.claimed.length} claimed, ${summary.owned.length} already owned, ` +
          `${summary.unavailable.length} unavailable, ${summary.failed.length} failed`
      );

      return summary;
    } catch (err) {
      summary.status = err.abortClaim ? 'partial' : 'error';
      summary.error = errorInfo(err).message;
      logger.error('Claim run failed', errorInfo(err));
      return summary;
    } finally {
      if (!summary.finishedAt) summary.finishedAt = new Date().toISOString();
      if (summary.durationMs === null) summary.durationMs = Date.now() - startedMs;
      if (summary.status === 'running') summary.status = summary.claimed.length > 0 ? 'partial' : 'error';
    }
  }
}

module.exports = { ClaimRunner };
