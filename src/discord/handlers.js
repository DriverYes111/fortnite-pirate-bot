'use strict';

const { EmbedBuilder, Events, MessageFlags } = require('discord.js');
const { buildAuthorizationUrl, buildSwitchAccountUrl } = require('../epic/auth');
const { queryProfile, collectOwnedTemplateIds } = require('../epic/profiles');
const {
  fetchCatalog,
  buildInventory,
  detectPirateStatus,
  pirateProfileStatus
} = require('../epic/catalog');
const {
  buildShopCheckEmbed,
  buildProgressEmbed,
  buildSummaryPayload,
  buildErrorEmbed,
  buildLoginEmbed,
  statusTitle,
  discordTime
} = require('./embeds');
const { deliverPayload } = require('./notify');
const { recordRun } = require('../claim/state');
const { logger, errorInfo } = require('../logger');
const { maskId, truncate } = require('../util');

async function replyEphemeral(interaction, payload) {
  try {
    if (interaction.deferred || interaction.replied) {
      const { flags, ...rest } = payload;
      void flags;
      await interaction.editReply(rest);
    } else {
      await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
    }
  } catch (err) {
    logger.warn('Could not send interaction reply', errorInfo(err));
  }
}

async function edit(interaction, payload) {
  try {
    await interaction.editReply(payload);
  } catch (err) {
    logger.warn('Could not edit interaction reply', errorInfo(err));
  }
}

async function handleLogin(interaction, deps) {
  const { tokenManager } = deps;

  let existing = null;
  let storageError = null;
  if (tokenManager.isLinked()) {
    try {
      existing = tokenManager.getAccountSummary();
    } catch (err) {
      storageError = err.message;
    }
  }

  const code = interaction.options.getString('code');
  const force = interaction.options.getBoolean('force') ?? false;

  if (!code) {
    const embed = buildLoginEmbed({
      authUrl: buildAuthorizationUrl(),
      switchUrl: buildSwitchAccountUrl(),
      linkedAccount: existing
    });

    if (storageError) {
      embed.setFooter({
        text: truncate(
          `Existing secrets file problem: ${storageError} Get a code, then run /login force:true to replace it.`,
          2040
        )
      });
    }

    await replyEphemeral(interaction, { embeds: [embed] });
    return;
  }

  if (existing && !force) {
    await replyEphemeral(interaction, {
      content:
        `This bot is already linked to **${existing.displayName}**. ` +
        'Run `/logout` first, or use `/login force:true` with the new code.'
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const record = await tokenManager.loginWithCode(code);

    const embed = new EmbedBuilder()
      .setTitle('✅ Epic account linked')
      .setColor(0x2ecc71)
      .setDescription(
        'The device authorization was verified and the credentials were encrypted locally. ' +
          'Run `/shopcheck` to verify Pirate Shop Access.'
      )
      .addFields(
        { name: 'Account', value: record.displayName || 'Unknown', inline: true },
        { name: 'Account ID', value: maskId(record.accountId), inline: true },
        { name: 'Stored', value: '`data/secrets.json`', inline: true }
      );

    await edit(interaction, { embeds: [embed] });
  } catch (err) {
    await edit(interaction, {
      embeds: [buildErrorEmbed('Epic login failed', err.message)]
    });
  }
}

async function handleLogout(interaction, deps) {
  const { tokenManager } = deps;

  if (!tokenManager.isLinked()) {
    await replyEphemeral(interaction, { content: 'No Epic account is linked.' });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const result = await tokenManager.logout();

    const embed = new EmbedBuilder()
      .setTitle('🔐 Epic account unlinked')
      .setColor(0x2ecc71)
      .setDescription(
        result.warnings.length === 0
          ? 'The device authorization was revoked and the local secrets file was deleted.'
          : 'The local secrets file was deleted. Epic did not confirm revocation.'
      );

    if (result.warnings.length > 0) {
      embed.addFields({
        name: 'Warnings',
        value: truncate(result.warnings.join('\n'), 1020)
      });
    }

    await edit(interaction, { embeds: [embed] });
  } catch (err) {
    await edit(interaction, {
      embeds: [buildErrorEmbed('Logout failed', err.message)]
    });
  }
}

async function handleAccounts(interaction, deps) {
  const { tokenManager } = deps;

  if (!tokenManager.isLinked()) {
    await replyEphemeral(interaction, {
      content: 'No Epic account is linked. Run `/login` first.'
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const account = tokenManager.getAccountSummary();
    let session;

    try {
      const token = await tokenManager.getAccessToken();
      session = `✅ Valid until ${discordTime(new Date(token.expiresAt), 'R')}`;
    } catch (err) {
      session = `❌ ${truncate(err.message, 250)}`;
    }

    const embed = new EmbedBuilder()
      .setTitle('Linked Epic Account')
      .setColor(0x3498db)
      .addFields(
        { name: 'Display Name', value: account.displayName, inline: true },
        { name: 'Account ID', value: maskId(account.accountId), inline: true },
        {
          name: 'Linked',
          value: account.linkedAt ? discordTime(account.linkedAt, 'R') : 'Unknown',
          inline: true
        },
        { name: 'Session', value: session },
        { name: 'Client', value: `\`${account.clientId}\`` }
      )
      .setFooter({ text: 'Use /shopcheck for Pirate Shop Access and /logout to unlink.' });

    await edit(interaction, { embeds: [embed] });
  } catch (err) {
    await edit(interaction, {
      embeds: [buildErrorEmbed('Could not read the linked account', err.message)]
    });
  }
}

async function handleShopCheck(interaction, deps) {
  const { tokenManager } = deps;

  if (!tokenManager.isLinked()) {
    await replyEphemeral(interaction, {
      content: 'No Epic account is linked. Run `/login` first.'
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const token = await tokenManager.getAccessToken();

    const [catalog, commonCore, athena] = await Promise.all([
      fetchCatalog(tokenManager),
      queryProfile(tokenManager, 'common_core'),
      queryProfile(tokenManager, 'athena')
    ]);

    const owned = collectOwnedTemplateIds(athena.profile, commonCore.profile);
    const profileStatus = pirateProfileStatus(commonCore.profile);
    const inventory = buildInventory(catalog, owned, {
      tokenActive: profileStatus.active,
      tokenUntil: profileStatus.until
    });
    const pirate = detectPirateStatus(commonCore.profile, inventory);

    const embed = buildShopCheckEmbed({
      account: {
        accountId: token.accountId,
        displayName: token.displayName || 'Unknown'
      },
      pirate,
      inventory,
      catalogExpiration: catalog.expiration,
      checkedAt: new Date()
    });

    await edit(interaction, { embeds: [embed] });
  } catch (err) {
    await edit(interaction, {
      embeds: [buildErrorEmbed('Shop check failed', err.message)]
    });
  }
}

async function handleClaimAll(interaction, deps) {
  const { tokenManager, claimRunner, config, client, state } = deps;

  if (!tokenManager.isLinked()) {
    await replyEphemeral(interaction, {
      content: 'No Epic account is linked. Run `/login` first.'
    });
    return;
  }

  if (claimRunner.isRunning()) {
    await replyEphemeral(interaction, {
      content: 'A claim run is already in progress. Wait for it to finish.'
    });
    return;
  }

  const dryRun = interaction.options.getBoolean('dry_run') ?? config.claim.dryRun;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  let lastEdit = 0;
  const onProgress = async (payload) => {
    const now = Date.now();
    if (payload.phase !== 'loaded' && now - lastEdit < 5000) return;
    lastEdit = now;
    try {
      await interaction.editReply({ embeds: [buildProgressEmbed(payload)] });
    } catch {
      // The 15-minute interaction token may expire on very large shops.
    }
  };

  let result;
  try {
    result = await claimRunner.run({
      source: 'manual',
      dryRun,
      onProgress
    });
  } catch (err) {
    await edit(interaction, {
      embeds: [buildErrorEmbed('Claim run crashed', err.message)]
    });
    return;
  }

  if (!result.started) {
    await edit(interaction, {
      content: 'A claim run is already in progress. Wait for it to finish.'
    });
    return;
  }

  const summary = result.summary;
  recordRun(state, summary);

  const payload = buildSummaryPayload(summary);
  const delivery = await deliverPayload({ client, config, payload });
  const { title, color } = statusTitle(summary.status);

  if (delivery.sent) {
    const short = new EmbedBuilder()
      .setTitle(`🏴‍☠️ ${title}`)
      .setColor(color)
      .setDescription(
        `Full summary sent via ${delivery.via === 'dm' ? 'DM' : 'the summary channel'}.`
      )
      .addFields(
        {
          name: 'Claimed',
          value: summary.dryRun
            ? `${summary.preview?.length || 0} eligible`
            : `${summary.claimed.length}`,
          inline: true
        },
        { name: 'Failed', value: `${summary.failed.length}`, inline: true },
        {
          name: 'V-Bucks',
          value: summary.vbucks.warning
            ? `⚠️ spent ${summary.vbucks.spent}`
            : summary.vbucks.before === null
              ? 'Unknown'
              : 'Unchanged',
          inline: true
        }
      );

    if (summary.error) short.setDescription(truncate(summary.error, 4096));
    await edit(interaction, { embeds: [short] });
  } else {
    await edit(interaction, payload);
  }
}

async function handleInteraction(interaction, deps) {
  if (!interaction.isChatInputCommand()) return;

  if (interaction.user.id !== deps.config.discord.ownerId) {
    await replyEphemeral(interaction, {
      content: 'This bot is private and locked to its owner.'
    });
    return;
  }

  switch (interaction.commandName) {
    case 'login':
      return handleLogin(interaction, deps);
    case 'logout':
      return handleLogout(interaction, deps);
    case 'accounts':
      return handleAccounts(interaction, deps);
    case 'shopcheck':
      return handleShopCheck(interaction, deps);
    case 'claimall':
      return handleClaimAll(interaction, deps);
    default:
      await replyEphemeral(interaction, {
        content: 'Unknown command. Restart the bot to re-register the commands.'
      });
  }
}

function attachHandlers(client, deps) {
  client.on(Events.InteractionCreate, (interaction) => {
    handleInteraction(interaction, deps).catch((err) => {
      logger.error('Interaction handler failed', errorInfo(err));
      replyEphemeral(interaction, {
        embeds: [buildErrorEmbed('Command failed', err.message)]
      }).catch(() => {});
    });
  });
}

module.exports = { attachHandlers };
