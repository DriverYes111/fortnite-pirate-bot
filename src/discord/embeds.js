'use strict';

const { EmbedBuilder, AttachmentBuilder } = require('discord.js');
const { chunk, truncate, formatDuration, maskId } = require('../util');

const COLORS = {
  green: 0x2ecc71,
  red: 0xe74c3c,
  yellow: 0xf1c40f,
  blue: 0x3498db,
  dark: 0x2b2d31
};

function unix(date) {
  const value = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(value.getTime())) return null;
  return Math.floor(value.getTime() / 1000);
}

function discordTime(date, style = 'F') {
  const seconds = unix(date);
  return seconds === null ? 'Unknown' : `<t:${seconds}:${style}>`;
}

function field(name, value, inline = false) {
  return { name, value: truncate(value || '—', 1020), inline };
}

function pirateStatusText(pirate) {
  if (!pirate) return 'Unknown — the profile could not be checked.';

  if (pirate.active) {
    const lines = ['✅ **Active**'];

    if (pirate.source === 'profile') {
      const activated =
        Array.isArray(pirate.activatedYears) && pirate.activatedYears.length > 0
          ? ` Token activated: **${pirate.activatedYears.join(', ')}**.`
          : '';
      lines.push(`Detected from the \`common_core\` purchase override.${activated}`);
    } else if (pirate.source === 'pricing') {
      lines.push(
        `Detected from live pricing: **${pirate.zeroPriceCount ?? pirate.paidButFreeCount}/${
          pirate.mtxOfferCount
        }** Mtx offers are 0 V-Bucks.`
      );
    } else {
      lines.push('Detected from the `common_core` profile.');
    }

    if (pirate.expiration) {
      lines.push(`Expiration: ${discordTime(pirate.expiration, 'F')} (${discordTime(pirate.expiration, 'R')})`);
    } else {
      lines.push('Expiration: not exposed by Epic.');
    }

    return lines.join('\n');
  }

  const lines = ['⛔ **Inactive**'];
  if (pirate.tokenOwned) {
    lines.push(
      'The Pirate Shop token is owned but not active. Activate it in-game: **Item Shop → Plunder the Item Shop**.'
    );
  } else {
    lines.push('No `Token:delilahshoptoken` item was found on this account.');
  }
  return lines.join('\n');
}

function tokenText(pirate) {
  if (!pirate) return 'Unknown';
  if (!pirate.tokenItems || pirate.tokenItems.length === 0) {
    return pirate.active
      ? 'No unused token item found (the active entitlement may have consumed it).'
      : 'No Pirate Shop token item found.';
  }

  const labels = new Map();
  for (const token of pirate.tokenItems) labels.set(token.year, token.quantity);
  return [...labels.entries()]
    .map(([year, quantity]) => `• **${year}**: owned${quantity > 1 ? ` (x${quantity})` : ''}`)
    .join('\n');
}

function buildShopCheckEmbed({ account, pirate, inventory, catalogExpiration, checkedAt = new Date() }) {
  const unowned = inventory.eligible.map((item) => `• ${item.label}`);
  const unownedList =
    unowned.length === 0
      ? 'Nothing left to claim.'
      : truncate(
          `${unowned.slice(0, 15).join('\n')}${
            unowned.length > 15 ? `\n…and ${unowned.length - 15} more` : ''
          }`,
          1020
        );

  const embed = new EmbedBuilder()
    .setTitle('🏴‍☠️ Pirate Shop Check')
    .setColor(pirate.active ? COLORS.green : COLORS.red)
    .setAuthor({ name: account.displayName || 'Epic account' })
    .addFields(
      field('Pirate Shop Access', pirateStatusText(pirate)),
      field('Token Items', tokenText(pirate), true),
      field('Linked Account', `${maskId(account.accountId)}`, true),
      field(
        'Item Shop',
        [
          `**${inventory.zeroPriceCosmeticCount}** free cosmetic offer(s) live`,
          Number(inventory.tokenCoveredCount) > 0
            ? `**${inventory.tokenCoveredCount}** covered by Pirate Shop Access`
            : null,
          `**${inventory.eligibleCount}** not owned — claimable`,
          `**${inventory.ownedCount}** already owned`
        ]
          .filter(Boolean)
          .join('\n')
      ),
      field('Unowned Offers', unownedList)
    );

  if (pirate.active) {
    embed.addFields(
      field(
        'Note',
        'While Pirate Shop Access is active, the bot treats unowned Item Shop cosmetics as free ' +
          'but still sends every purchase with `expectedTotalPrice: 0`. Epic rejects any claim that is not actually free.'
      )
    );
  }

  const footer = [`Checked ${discordTime(checkedAt, 'R')}`];
  if (catalogExpiration) footer.push(`Shop expires ${discordTime(catalogExpiration, 'R')}`);
  embed.setFooter({ text: truncate(footer.join(' • '), 2040) });

  return embed;
}

function buildProgressEmbed({ phase, index, total, current, summary }) {
  const phaseLabel =
    phase === 'bundles' ? 'Bundles' : phase === 'singles' ? 'Items' : 'Preparing';

  const counts = [
    `Claimed **${summary.claimed?.length || 0}**`,
    `Already owned **${summary.owned?.length || 0}**`,
    `Failed **${summary.failed?.length || 0}**`
  ].join(' • ');

  return new EmbedBuilder()
    .setTitle('🏴‍☠️ Claiming Pirate Shop items…')
    .setColor(COLORS.blue)
    .setDescription(
      `${phaseLabel}: **${index}/${total}**\n` +
        `Current: **${truncate(current || '—', 120)}**\n${counts}`
    )
    .setFooter({ text: 'Only 0 V-Buck offers are purchased. Do not restart the bot mid-run.' });
}

function statusTitle(status) {
  switch (status) {
    case 'ok':
      return { title: 'Pirate Shop Claim Complete', color: COLORS.green };
    case 'partial':
      return { title: 'Pirate Shop Claim Finished With Issues', color: COLORS.yellow };
    case 'inactive':
      return { title: 'Pirate Shop Access Is Not Active', color: COLORS.red };
    case 'dry_run':
      return { title: 'Pirate Shop Dry Run', color: COLORS.blue };
    case 'nothing_to_claim':
      return { title: 'Nothing Left To Claim', color: COLORS.green };
    case 'error':
    default:
      return { title: 'Pirate Shop Claim Failed', color: COLORS.red };
  }
}

function statusDescription(summary) {
  if (summary.error) return truncate(summary.error, 4096);
  if (summary.status === 'inactive') {
    return summary.pirate?.tokenOwned
      ? 'The token is owned but not active. Activate it in the Item Shop under **Plunder the Item Shop**.'
      : 'No active Pirate Shop Access was detected on this account.';
  }
  if (summary.status === 'dry_run') return 'Preview only. **No purchases were made.**';
  if (summary.status === 'nothing_to_claim') {
    return 'Every eligible free cosmetic offer in the current Item Shop is already owned. The bot checks again in about 10 minutes.';
  }
  if (summary.safetyStop) {
    return 'A safety check stopped the run. Review the errors below.';
  }
  if (summary.pirate && !summary.pirate.active) {
    return 'Pirate Shop Access is not active on this account, so only naturally free 0 V-Buck offers were claimed.';
  }
  return null;
}

function vbucksText(summary) {
  const before = summary.vbucks?.before;
  const after = summary.vbucks?.after;

  if (before === null || before === undefined) return 'Unknown';
  const start = Number(before).toLocaleString('en-US');
  if (after === null || after === undefined) return `${start} (start)`;

  const end = Number(after).toLocaleString('en-US');
  if (summary.vbucks.warning) {
    return `${start} → ${end}\n⚠️ **Spent ${Number(summary.vbucks.spent || 0).toLocaleString('en-US')}**`;
  }
  return `${start} → ${end} ✅ unchanged`;
}

function summaryText(summary) {
  const lines = [
    'Fortnite Pirate Shop claim summary',
    `Status: ${summary.status}`,
    `Source: ${summary.source}`,
    `Account: ${summary.displayName || 'Unknown'} (${summary.accountId || 'unknown'})`,
    `Started: ${summary.startedAt}`,
    `Finished: ${summary.finishedAt}`,
    `Duration: ${formatDuration(summary.durationMs)}`,
    `Pirate Shop: ${summary.pirate?.active ? 'active' : 'inactive'}`,
    ''
  ];

  const section = (title, values) => {
    lines.push(`${title} (${values.length})`);
    if (values.length === 0) lines.push('- none');
    else for (const value of values) lines.push(`- ${value}`);
    lines.push('');
  };

  section(
    'Claimed',
    summary.claimed.map((item) => `${item.isBundle ? '[bundle] ' : ''}${item.label} (${item.offerId})`)
  );
  section(
    'Already owned',
    summary.owned.map((item) => `${item.label} (${item.offerId})`)
  );
  section(
    'Covered by bundles',
    summary.coveredByBundles.map((item) => `${item.label} (${item.offerId})`)
  );
  section(
    'Unavailable',
    summary.unavailable.map((item) => `${item.label}: ${item.message || 'unavailable'}`)
  );
  section(
    'Failed',
    summary.failed.map((item) => `${item.label} (${item.offerId}): ${item.message || 'unknown error'}`)
  );
  section('Warnings', summary.warnings || []);
  section('Preview', (summary.preview || []).map((item) => item.label));

  return lines.join('\n');
}

function buildClaimedFields(claimed) {
  const groups = chunk(claimed, 12);
  return groups.map((group, index) => ({
    name: `Claimed (${index + 1}/${groups.length})`,
    value: truncate(
      group.map((item) => `• ${item.isBundle ? '📦 ' : ''}${item.label}`).join('\n'),
      1020
    )
  }));
}

function buildFailureFields(summary) {
  const failures = [];
  for (const item of summary.failed) {
    failures.push(`• ${item.label}: ${truncate(item.message || 'Unknown error', 200)}`);
  }
  if (summary.vbucks?.warning) {
    failures.push(
      `• V-Bucks wallet dropped by ${Number(summary.vbucks.spent || 0).toLocaleString('en-US')}.`
    );
  }

  const groups = chunk(failures, 8);
  return groups.map((group, index) => ({
    name: `Errors & warnings (${index + 1}/${groups.length})`,
    value: truncate(group.join('\n'), 1020)
  }));
}

function embedTextLength(embeds) {
  let total = 0;
  for (const embed of embeds) {
    const data = embed.data || {};
    total += (data.title || '').length;
    total += (data.description || '').length;
    total += (data.footer?.text || '').length;
    total += (data.author?.name || '').length;
    for (const item of data.fields || []) {
      total += (item.name || '').length + (item.value || '').length;
    }
  }
  return total;
}

function sourceLabel(source) {
  switch (source) {
    case 'cron10':
      return 'Automatic (10-min check)';
    case 'cron':
      return 'Scheduled';
    case 'startup':
      return 'Startup catch-up';
    case 'cloud':
      return 'Cloud fallback';
    default:
      return 'Manual';
  }
}

function buildSummaryPayload(summary) {
  const { title, color } = statusTitle(summary.status);
  const description = statusDescription(summary);

  const overview = new EmbedBuilder()
    .setTitle(`🏴‍☠️ ${title}`)
    .setColor(color)
    .addFields(
      field(
        'Claimed',
        summary.dryRun ? `${summary.preview?.length || 0} eligible offer(s)` : `${summary.claimed.length}`,
        true
      ),
      field('Already Owned', `${summary.owned.length + summary.coveredByBundles.length}`, true),
      field('Failed', `${summary.failed.length}`, true),
      field('V-Bucks', vbucksText(summary), true),
      field('Duration', formatDuration(summary.durationMs), true),
      field('Source', sourceLabel(summary.source), true)
    );

  if (summary.shopExpiresAt) {
    overview.addFields(
      field('Shop Expires', `${discordTime(summary.shopExpiresAt, 'F')} (${discordTime(summary.shopExpiresAt, 'R')})`)
    );
  }

  if (summary.pirate) {
    overview.addFields(
      field(
        'Pirate Shop',
        summary.pirate.active
          ? `Active${summary.pirate.expiration ? ` until ${discordTime(summary.pirate.expiration, 'R')}` : ''}`
          : 'Inactive',
        true
      )
    );
  }

  if (summary.inventory) {
    const inventory = summary.inventory;
    overview.addFields(
      field(
        'Shop coverage',
        [
          `Unowned: **${inventory.eligibleCount ?? 0}** • Owned: **${inventory.ownedCount ?? 0}**`,
          `Claimable: **${inventory.naturalFreeEligibleCount ?? 0}** free • **${
            inventory.tokenCoveredEligibleCount ?? 0
          }** token`,
          `Token-covered: **${inventory.tokenCoveredCount ?? 0}**`,
          `Vehicles: **${inventory.vehicleEligible ?? 0}** unowned • **${
            inventory.vehicleOwned ?? 0
          }** owned`,
          Number(inventory.vehicleSkipped ?? 0) > 0
            ? `Vehicle skips: **${inventory.vehicleSkipped}** (**${
                inventory.vehicleSkippedUnowned ?? 0
              }** unowned)`
            : null
        ]
          .filter(Boolean)
          .join('\n')
      )
    );

    const skippedUnowned = Array.isArray(inventory.vehicleSkippedUnownedItems)
      ? inventory.vehicleSkippedUnownedItems
      : [];
    if (skippedUnowned.length > 0) {
      overview.addFields(
        field(
          'Unowned vehicle skips',
          truncate(
            skippedUnowned
              .map((item) => `• ${item.label} (${item.reason || 'skipped'})`)
              .join('\n'),
            1020
          )
        )
      );
    }
  }

  if (description) overview.setDescription(description);
  overview.setFooter({ text: `Finished ${discordTime(summary.finishedAt || new Date(), 'R')}` });

  const embeds = [overview];
  const claimedFields = buildClaimedFields(summary.claimed);
  const failureFields = buildFailureFields(summary);

  if (claimedFields.length > 0 || failureFields.length > 0) {
    const detail = new EmbedBuilder().setColor(color).setTitle('Details');
    const allFields = [...claimedFields, ...failureFields];

    for (const item of allFields.slice(0, 25)) detail.addFields(item);
    if (allFields.length > 0) embeds.push(detail);

    if (allFields.length > 25) {
      const overflow = new EmbedBuilder().setColor(color).setTitle('Details (continued)');
      for (const item of allFields.slice(25, 50)) overflow.addFields(item);
      embeds.push(overflow);
    }
  }

  if (summary.dryRun && summary.preview?.length) {
    const previewGroups = chunk(summary.preview, 12);
    const previewEmbed = new EmbedBuilder()
      .setColor(COLORS.blue)
      .setTitle('Dry-run preview');

    for (const [index, group] of previewGroups.slice(0, 10).entries()) {
      previewEmbed.addFields(
        field(
          `Eligible (${index + 1}/${previewGroups.length})`,
          truncate(group.map((item) => `• ${item.label}`).join('\n'), 1020)
        )
      );
    }
    embeds.push(previewEmbed);
  }

  if (summary.warnings?.length) {
    overview.addFields(field('Warnings', summary.warnings.join('\n')));
  }

  if (embedTextLength(embeds) > 5800 || embeds.length > 10) {
    const fullText = summaryText(summary);
    const overviewOnly = new EmbedBuilder()
      .setTitle(`🏴‍☠️ ${title}`)
      .setColor(color)
      .setDescription(
        `${description || 'Run complete.'}\n\nThe full item list is attached because Discord's embed limit was reached.`
      )
      .addFields(
        field('Claimed', `${summary.claimed.length}`, true),
        field('Already Owned', `${summary.owned.length + summary.coveredByBundles.length}`, true),
        field('Failed', `${summary.failed.length}`, true),
        field('V-Bucks', vbucksText(summary), true),
        field('Duration', formatDuration(summary.durationMs), true)
      );

    return {
      embeds: [overviewOnly],
      files: [new AttachmentBuilder(Buffer.from(fullText, 'utf8'), { name: 'pirate-claim-summary.txt' })]
    };
  }

  return { embeds, files: [] };
}

function buildOnlineEmbed({
  linkedCount = 0,
  unlockedCount = 0,
  nextClaimAt = null,
  lastClaimAt = null,
  restarts = 0,
  catchUp = false
} = {}) {
  const recovered = Number(restarts) > 0;
  const locked = Math.max(0, linkedCount - unlockedCount);

  const fields = [
    field('Linked accounts', `${linkedCount}`, true),
    field('Unlocked now', `${unlockedCount}/${linkedCount || 0}`, true),
    field('Last claim', lastClaimAt ? discordTime(lastClaimAt, 'R') : 'Never', true),
    field('Next automatic check', nextClaimAt ? discordTime(nextClaimAt, 'R') : 'In ~10 minutes')
  ];

  if (locked > 0) {
    fields.push(
      field(
        'Locked vaults',
        `${locked} linked account(s) need their owner to run \`/unlock\` after this restart.`
      )
    );
  }

  if (recovered) {
    fields.push(
      field('Recovery', `Supervisor restarted the bot after a crash (${restarts} restart(s) this boot).`)
    );
  }

  if (catchUp) {
    fields.push(
      field(
        'Catch-up',
        'The bot was offline recently. It is running a claim cycle now to catch anything that appeared.'
      )
    );
  }

  return new EmbedBuilder()
    .setTitle('🟢 Pirate Shop Bot online')
    .setColor(COLORS.green)
    .setDescription(
      'Automatic checks run every 10 minutes. Only eligible 0 V-Buck offers are claimed.'
    )
    .addFields(fields)
    .setFooter({ text: 'Owner notification — you can mute this DM if you do not want startup pings.' });
}

function buildLoginEmbed({ authUrl, switchUrl, linkedAccount, force = false }) {
  const embed = new EmbedBuilder()
    .setTitle('🔐 Link your Epic Games account')
    .setColor(COLORS.blue)
    .setDescription(
      [
        'This bot never asks for your Epic password. It uses Epic’s device authorization flow.',
        '',
        '**1.** Open this link and sign in with the Epic account that owns the Pirate Shop token:',
        authUrl,
        '',
        '**2.** Return here and click **Submit code**.',
        '',
        '**3.** On the Epic page, copy the `authorizationCode` value from the JSON.',
        '',
        '**4.** Paste the code into the modal. Leave **Recovery key** blank to generate one.',
        '',
        'The bot shows your recovery key **once** and saves an encrypted backup in your DMs. ' +
          'Save the key in a password manager. Nobody else can read the vault without it.',
        '',
        'If Epic is already signed into a different account, use this link first:',
        switchUrl
      ].join('\n')
    )
    .setFooter({
      text:
        linkedAccount && !force
          ? 'An account is already linked. Use /login force:true to replace it.'
          : 'The authorization code is single-use and expires quickly.'
    });

  return embed;
}

function buildHelpEmbed() {
  return new EmbedBuilder()
    .setTitle('🏴‍☠️ Pirate Shop Bot Help')
    .setColor(COLORS.blue)
    .setDescription(
      'A server bot for **your own Epic account**. Any member of this Discord server can link ' +
        'their own account. It checks the Item Shop every 10 minutes, claims eligible unowned ' +
        'cosmetics for 0 V-Bucks while Pirate Shop Access is active, and never activates the token for you.'
    )
    .addFields(
      field(
        'Commands',
        [
          '`/login` — link your Epic account (button + code modal)',
          '`/unlock` — unlock your vault with your recovery key after a restart',
          '`/lock` — remove your key from the bot’s memory',
          '`/accounts` — show your linked account and vault status',
          '`/shopcheck` — Pirate Shop Access and claimable offers',
          '`/claimall` — claim now (`dry_run:true` to preview)',
          '`/logout` — revoke your Epic device login and delete your vault',
          '`/help` — this message'
        ].join('\n')
      ),
      field(
        'First-time login',
        [
          'Anyone in this Discord server can use the bot. No owner approval is needed.',
          '**1.** Run `/login` and open the Epic sign-in link.',
          '**2.** Click **Submit code**, paste the `authorizationCode`, and leave the recovery key blank to generate one.',
          '**3.** The bot shows the recovery key once. Save it immediately.',
          '**4.** The encrypted vault backup is sent to your DMs. Do not delete that message.'
        ].join('\n')
      ),
      field(
        'After a bot restart',
        [
          'Run `/unlock` and paste the recovery key. Automatic claims resume immediately.',
          'The owner vault created from `MASTER_KEY` auto-unlocks and needs no key. If the owner switches to a personal key with `/login force:true`, they must `/unlock` like everyone else, and the GitHub fallback cannot auto-unlock.',
          'The bot DMs you a reminder if your vault is locked. If you lost the key, run `/login force:true` to start over. The old vault cannot be recovered.'
        ].join('\n')
      ),
      field(
        'Automatic claims',
        [
          'Every linked, unlocked account is checked every 10 minutes, and immediately after `/login` or `/unlock`. Bundles first, then singles.',
          'Each purchase uses `expectedTotalPrice: 0`; only `MtxCurrency` offers that are actually free are attempted. The V-Bucks balance is checked before and after.',
          'The token is never activated automatically. Activate it in-game under **Item Shop → Plunder the Item Shop**.'
        ].join('\n')
      ),
      field(
        'Privacy',
        [
          'Your Epic device credentials are encrypted with a 256-bit key that only you hold. The bot stores ciphertext, and your DM backup is also ciphertext.',
          'The bot owner cannot decrypt your vault from the bot’s storage or DMs. Per-user commands are scoped to the caller; summaries are DM’d only to the account owner. Other server members can use the bot for their own accounts, but cannot see or touch yours.',
          'The owner does control the hosting and source code. Absolute protection from a malicious owner requires running your own instance. Never share your recovery key with anyone, including the owner.'
        ].join('\n')
      ),
      field(
        'Safety',
        'The bot does not spend V-Bucks, buy Battle Pass tiers, or activate the Pirate Shop token. Every purchase is guarded by price checks and a balance check.'
      )
    )
    .setFooter({ text: 'All command replies are ephemeral. Never share your recovery key.' });
}

function buildErrorEmbed(title, message) {
  return new EmbedBuilder()
    .setTitle(`❌ ${title}`)
    .setColor(COLORS.red)
    .setDescription(truncate(message || 'Unknown error', 4096))
    .setFooter({ text: 'Fortnite Pirate Shop Bot' });
}

module.exports = {
  buildShopCheckEmbed,
  buildProgressEmbed,
  buildSummaryPayload,
  buildOnlineEmbed,
  buildErrorEmbed,
  buildLoginEmbed,
  buildHelpEmbed,
  statusTitle,
  discordTime
};
