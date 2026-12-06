'use strict';

// Offline smoke test. No Epic or Discord network calls are made.
// Run with: npm test

const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.MASTER_KEY = crypto.randomBytes(32).toString('base64');
process.env.DISCORD_TOKEN = 'test-token';
process.env.DISCORD_CLIENT_ID = '123456789012345678';
process.env.OWNER_DISCORD_ID = '123456789012345678';
process.env.LOG_LEVEL = 'error';

const SRC = path.join(__dirname, '..', 'src');
const { SecretsStore } = require(path.join(SRC, 'secrets'));
const {
  buildInventory,
  detectPirateStatus,
  sortForClaiming
} = require(path.join(SRC, 'epic', 'catalog'));
const { classifyEpicError } = require(path.join(SRC, 'epic', 'purchase'));
const { extractAuthorizationCode } = require(path.join(SRC, 'epic', 'auth'));
const {
  buildShopCheckEmbed,
  buildProgressEmbed,
  buildSummaryPayload,
  buildLoginEmbed
} = require(path.join(SRC, 'discord', 'embeds'));
const { createWebServer } = require(path.join(SRC, 'web', 'server'));

function testSecrets() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pirate-bot-test-'));
  const file = path.join(dir, 'secrets.json');
  const key = crypto.randomBytes(32);
  const store = new SecretsStore(file, key);
  const record = {
    accountId: 'a'.repeat(32),
    deviceId: 'b'.repeat(32),
    secret: 'c'.repeat(32),
    clientId: 'ec684b8c687f479fadea3cb2ad83f5c6',
    displayName: 'Test Account',
    linkedAt: new Date().toISOString()
  };

  assert.strictEqual(store.exists(), false);
  assert.strictEqual(store.load(), null);
  store.save(record);
  assert.deepStrictEqual(store.load(), record);
  assert.throws(() => new SecretsStore(file, crypto.randomBytes(32)).load());
  store.delete();
  assert.strictEqual(store.exists(), false);

  fs.rmSync(dir, { recursive: true, force: true });
}

function sampleOffer(id, finalPrice, regularPrice, templateIds) {
  return {
    offerId: id,
    devName: `[VIRTUAL]1 x Test ${id} for ${regularPrice} MtxCurrency`,
    offerType: 'StaticPrice',
    prices: [
      {
        currencyType: 'MtxCurrency',
        currencySubType: '',
        regularPrice,
        basePrice: regularPrice,
        finalPrice
      }
    ],
    itemGrants: templateIds.map((templateId) => ({ templateId, quantity: 1 })),
    metaInfo: [{ key: 'webURL', value: `/item-shop/outfits/test-${id}` }]
  };
}

function sampleCatalog() {
  return {
    storefronts: [
      {
        name: 'BRWeeklyStorefront',
        catalogEntries: [
          sampleOffer('bundle1', 0, 3000, ['AthenaCharacter:CID_A', 'AthenaPickaxe:PICK_A']),
          sampleOffer('single1', 0, 1500, ['AthenaCharacter:CID_B']),
          sampleOffer('owned1', 0, 800, ['AthenaDance:EID_A']),
          sampleOffer('paid1', 500, 500, ['AthenaCharacter:CID_C']),
          {
            offerId: 'battlepass',
            devName: '1 x Battle Pass Level',
            offerType: 'StaticPrice',
            prices: [
              {
                currencyType: 'MtxCurrency',
                currencySubType: '',
                regularPrice: 150,
                basePrice: 150,
                finalPrice: 0
              }
            ],
            itemGrants: [{ templateId: 'AthenaBattlePass:Level', quantity: 1 }]
          },
          {
            offerId: 'real-money',
            devName: 'Real money pack',
            prices: [{ currencyType: 'RealMoney', finalPrice: 0, regularPrice: 0 }],
            itemGrants: [{ templateId: 'AthenaCharacter:CID_RM' }]
          }
        ]
      }
    ]
  };
}

function testCatalog() {
  const inventory = buildInventory(sampleCatalog(), new Set(['AthenaDance:EID_A']));

  assert.strictEqual(inventory.mtxOffers.length, 5);
  assert.strictEqual(inventory.zeroPricePaidOffers.length, 4);
  assert.strictEqual(inventory.eligibleCount, 2);
  assert.strictEqual(inventory.ownedCount, 1);
  assert.strictEqual(inventory.zeroPriceCosmeticCount, 3);

  const sorted = sortForClaiming(inventory.eligible);
  assert.strictEqual(sorted[0].offerId, 'bundle1');
  assert.strictEqual(sorted[0].isBundle, true);
  assert.strictEqual(sorted[1].offerId, 'single1');

  const commonCore = {
    items: {
      token: {
        templateId: 'Token:delilahshoptoken2026',
        quantity: 1,
        attributes: {
          expiration: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString()
        }
      }
    }
  };

  const pirate = detectPirateStatus(commonCore, inventory);
  assert.strictEqual(pirate.active, true);
  assert.strictEqual(pirate.activeFromPricing, true);
  assert.strictEqual(pirate.tokenOwned, true);
  assert.ok(pirate.expiration);

  // A shop with only paid offers must not look like an active entitlement.
  const paidOnly = buildInventory(
    {
      storefronts: [
        {
          name: 'BRWeeklyStorefront',
          catalogEntries: [sampleOffer('paid2', 1200, 1200, ['AthenaCharacter:CID_D'])]
        }
      ]
    },
    new Set()
  );
  assert.strictEqual(detectPirateStatus({ items: [] }, paidOnly).active, false);

  // While the token is active, the game catalog still shows regular prices.
  // The common_core purchase override is authoritative and makes Item Shop
  // cosmetics free at purchase time.
  const tokenUntil = new Date(Date.now() + 5 * 86400000).toISOString();
  const excludedOffer = sampleOffer('token-excluded', 800, 800, [
    'AthenaCharacter:CID_EXCLUDED'
  ]);
  excludedOffer.metaInfo.push({ key: 'DelilahShopExcluded', value: 'true' });

  const tokenInventory = buildInventory(
    {
      storefronts: [
        {
          name: 'BRWeeklyStorefront',
          catalogEntries: [
            sampleOffer('token-single', 800, 800, ['AthenaCharacter:CID_TOKEN']),
            sampleOffer('token-owned', 800, 800, ['AthenaDance:EID_A']),
            excludedOffer
          ]
        }
      ]
    },
    new Set(['AthenaDance:EID_A']),
    { tokenActive: true, tokenUntil }
  );

  assert.strictEqual(tokenInventory.tokenCoveredCount, 2);
  assert.strictEqual(tokenInventory.eligibleCount, 1);
  assert.strictEqual(tokenInventory.ownedCount, 1);
  assert.strictEqual(tokenInventory.eligible[0].tokenFree, true);
  assert.strictEqual(tokenInventory.eligible[0].price.finalPrice, 0);
  assert.strictEqual(tokenInventory.eligible[0].tokenUntil, tokenUntil);

  const activeProfile = {
    stats: {
      attributes: {
        in_app_purchases: {
          purchaseProcessingOverride: { delilahShopUntil: tokenUntil },
          activatedDelilahTokens: ['Token:delilahshoptoken2026']
        }
      }
    },
    items: {}
  };
  const activePirate = detectPirateStatus(activeProfile, tokenInventory);
  assert.strictEqual(activePirate.active, true);
  assert.strictEqual(activePirate.source, 'profile');
  assert.strictEqual(activePirate.expiration, tokenUntil);
  assert.deepStrictEqual(activePirate.activatedYears, [2026]);
  assert.strictEqual(activePirate.tokenCoveredCount, 2);
}

function testErrorsAndAuthCode() {
  assert.strictEqual(
    classifyEpicError('errors.com.epicgames.catalog.offer_already_owned', ''),
    'owned'
  );
  assert.strictEqual(classifyEpicError('', 'not enough MTX'), 'unsafe');
  assert.strictEqual(classifyEpicError('', 'too many requests'), 'rate_limit');

  assert.strictEqual(extractAuthorizationCode('{"authorizationCode":"abc12345"}'), 'abc12345');
  assert.strictEqual(
    extractAuthorizationCode('https://www.epicgames.com/id/api/redirect?code=deadbeef1234'),
    'deadbeef1234'
  );
  assert.throws(() => extractAuthorizationCode(''));
}

function testEmbeds() {
  const now = new Date();
  const inventory = {
    eligible: [
      { label: 'Test Outfit', offerId: 'a' },
      { label: 'Test Bundle', offerId: 'b' }
    ],
    ownedEligible: [],
    eligibleCount: 2,
    ownedCount: 1,
    zeroPriceCosmeticCount: 3
  };
  const pirate = {
    active: true,
    source: 'pricing',
    expiration: new Date(Date.now() + 5 * 86400000).toISOString(),
    paidButFreeCount: 40,
    mtxOfferCount: 50,
    tokenOwned: true,
    tokenItems: [{ year: 2026, quantity: 1 }]
  };

  const shopEmbed = buildShopCheckEmbed({
    account: { accountId: 'a'.repeat(32), displayName: 'Test Account' },
    pirate,
    inventory,
    catalogExpiration: new Date(Date.now() + 86400000).toISOString(),
    checkedAt: now
  });
  assert.ok(shopEmbed.data.title.includes('Pirate Shop Check'));

  const progressEmbed = buildProgressEmbed({
    phase: 'singles',
    index: 3,
    total: 10,
    current: 'Test Item',
    summary: { claimed: [1, 2], owned: [1], failed: [] }
  });
  assert.ok(progressEmbed.data.title.includes('Claiming'));

  const baseSummary = {
    source: 'cron',
    dryRun: false,
    status: 'ok',
    startedAt: now.toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: 123456,
    accountId: 'a'.repeat(32),
    displayName: 'Test Account',
    shopExpiresAt: new Date(Date.now() + 3600000).toISOString(),
    pirate: { active: true, expiration: pirate.expiration },
    vbucks: { before: 1000, after: 1000, spent: null, warning: false },
    claimed: Array.from({ length: 20 }, (_, index) => ({
      offerId: `offer-${index}`,
      label: `Test Item ${index}`,
      isBundle: index % 5 === 0,
      grants: []
    })),
    owned: [],
    unavailable: [],
    failed: [],
    coveredByBundles: [],
    warnings: [],
    preview: null,
    error: null,
    safetyStop: false
  };

  const payload = buildSummaryPayload(baseSummary);
  assert.ok(payload.embeds.length > 0);
  assert.strictEqual(payload.files.length, 0);

  const bigSummary = {
    ...baseSummary,
    claimed: Array.from({ length: 500 }, (_, index) => ({
      offerId: `offer-${index}`,
      label: `Test Item ${index}`,
      isBundle: false,
      grants: []
    }))
  };
  const bigPayload = buildSummaryPayload(bigSummary);
  assert.strictEqual(bigPayload.files.length, 1);

  const loginEmbed = buildLoginEmbed({
    authUrl: 'https://example.com/auth',
    switchUrl: 'https://example.com/switch',
    linkedAccount: null
  });
  assert.ok(loginEmbed.data.title.includes('Link'));
}

function testHealthServer() {
  const config = {
    claim: {
      autoClaimEnabled: true,
      cronSchedule: '0 0 * * *',
      timezone: 'UTC'
    }
  };
  const state = {
    nextCronAt: null,
    lastClaimAt: null,
    lastClaim: null,
    lastCronAt: null,
    lastCronStatus: null,
    lastError: null
  };
  const app = createWebServer({
    config,
    state,
    claimRunner: { isRunning: () => false },
    tokenManager: { isLinked: () => false },
    client: { isReady: () => false }
  });

  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', async () => {
      try {
        const port = server.address().port;
        const response = await fetch(`http://127.0.0.1:${port}/health`);
        const body = await response.json();

        assert.strictEqual(response.status, 200);
        assert.strictEqual(body.status, 'ok');
        assert.strictEqual(body.linked, false);
        assert.strictEqual(body.discord, 'starting');

        server.close(resolve);
      } catch (err) {
        server.close(() => reject(err));
      }
    });
    server.on('error', reject);
  });
}

async function main() {
  testSecrets();
  testCatalog();
  testErrorsAndAuthCode();
  testEmbeds();
  await testHealthServer();
  console.log('All smoke tests passed.');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
