'use strict';

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  Events,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle
} = require('discord.js');
const { buildAuthorizationUrl, buildSwitchAccountUrl, NotLinkedError } = require('../epic/auth');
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
  buildHelpEmbed,
  statusTitle,
  discordTime
} = require('./embeds');
const { deliverPayload } = require('./notify');
const { recordRun } = require('../claim/state');
const { VaultLockedError } = require('../accounts');
const { logger, errorInfo } = require('../logger');
const { maskId, truncate } = require('../util');

const CUSTOM_ID = {
  login: 'pirate:login',
  loginForce: 'pirate:login:force',
  loginModal: 'pirate:login:modal',
  loginModalForce: 'pirate:login:modal:force',
  unlock: 'pirate:unlock',
  unlockModal: 'pirate:unlock:modal',
  logout: 'pirate:logout',
  logoutConfirm: 'pirate:logout:confirm',
  cancel: 'pirate:cancel'
};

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

// Check the account almost immediately after linking/unlocking instead of
// waiting for the next 10-minute tick. The runner tolerates being called while
// the scheduled cycle is active.
function scheduleAccountCheck(accounts, discordId, source) {
  const timer = setTimeout(() => {
    accounts.runAccountCheck(discordId, { source }).catch((err) => {
      logger.warn('Post-vault account check failed', errorInfo(err));
    });
  }, 2000);
  if (typeof timer.unref === 'function') timer.unref();
}

async function requireAuthorized(interaction, accounts) {
  if (await accounts.canUse(interaction.user.id)) return true;
  await replyEphemeral(interaction, {
    content:
      'Only members of the bot’s Discord server can use it. Join the server, then run the command again.'
  });
  return false;
}

function errorMessage(err) {
  if (err instanceof VaultLockedError || err instanceof NotLinkedError) return err.message;
  return err?.message || String(err);
}

function loginSuccessPayload(result, { isOwner = false } = {}) {
  const fields = [
    { name: 'Account', value: result.record.displayName || 'Unknown', inline: true },
    { name: 'Account ID', value: maskId(result.record.accountId), inline: true },
    { name: 'Vault', value: 'Encrypted locally and backed up to your DMs', inline: false }
  ];

  if (result.recoveryKey) {
    fields.push({
      name: 'Recovery key — shown once',
      value:
        `\`${result.recoveryKey}\`\n` +
        'Save this in a password manager now. It is not stored anywhere and cannot be shown again. ' +
        'You need it to `/unlock` after every bot restart.'
    });
  }

  const embed = new EmbedBuilder()
    .setTitle('✅ Epic account linked')
    .setColor(0x2ecc71)
    .setDescription(
      'The device authorization was verified. Your credentials are encrypted with a key only you hold. ' +
        'Run `/shopcheck` to verify Pirate Shop Access.'
    )
    .addFields(fields)
    .setFooter({
      text: result.generated
        ? 'Save the recovery key. The bot cannot recover it for you.'
        : 'Your supplied recovery key encrypted this vault.'
    });

  if (result.warnings?.length) {
    embed.addFields({
      name: 'Warnings',
      value: truncate(result.warnings.join('\n'), 1020)
    });
  }

  if (isOwner) {
    embed.addFields({
      name: 'Owner note',
      value:
        'This vault uses a personal recovery key. After a Render outage, the GitHub fallback cannot ' +
        'auto-unlock it. Run `/unlock` in the live bot first if you rely on that fallback.'
    });
  }

  return { embeds: [embed] };
}

function loginComponents(force) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(force ? CUSTOM_ID.loginForce : CUSTOM_ID.login)
      .setLabel('Submit code')
      .setStyle(ButtonStyle.Primary)
  );
}

function unlockComponents() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(CUSTOM_ID.unlock)
      .setLabel('Enter recovery key')
      .setStyle(ButtonStyle.Primary)
  );
}

function loginModal(force) {
  const modal = new ModalBuilder()
    .setCustomId(force ? CUSTOM_ID.loginModalForce : CUSTOM_ID.loginModal)
    .setTitle(force ? 'Replace your Epic account' : 'Link your Epic account');

  const code = new TextInputBuilder()
    .setCustomId('code')
    .setLabel('Epic authorization code')
    .setStyle(TextInputStyle.Paragraph)
    .setPlaceholder('Paste the authorizationCode value from the Epic page')
    .setRequired(true)
    .setMaxLength(4096);

  const key = new TextInputBuilder()
    .setCustomId('recovery_key')
    .setLabel('Recovery key (leave blank to generate)')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('Optional — fpsb_… or 64 hex characters')
    .setRequired(false)
    .setMaxLength(128);

  modal.addComponents(
    new ActionRowBuilder().addComponents(code),
    new ActionRowBuilder().addComponents(key)
  );
  return modal;
}

function unlockModal() {
  const modal = new ModalBuilder()
    .setCustomId(CUSTOM_ID.unlockModal)
    .setTitle('Unlock your Epic vault');

  const key = new TextInputBuilder()
    .setCustomId('recovery_key')
    .setLabel('Recovery key')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('fpsb_… or 64 hex characters')
    .setRequired(true)
    .setMaxLength(128);

  modal.addComponents(new ActionRowBuilder().addComponents(key));
  return modal;
}

async function handleHelp(interaction) {
  await replyEphemeral(interaction, { embeds: [buildHelpEmbed()] });
}

async function handleLogin(interaction, deps) {
  const { accounts, config } = deps;
  const discordId = interaction.user.id;
  const code = interaction.options.getString('code');
  const recoveryKey = interaction.options.getString('recovery_key');
  const force = interaction.options.getBoolean('force') ?? false;

  if (!code) {
    const existing = accounts.getAccountSummary(discordId);
    const embed = buildLoginEmbed({
      authUrl: buildAuthorizationUrl(),
      switchUrl: buildSwitchAccountUrl(),
      linkedAccount: Boolean(existing?.linked),
      force
    });

    if (existing?.linked && !force) {
      embed.setDescription(
        `${embed.data.description}\n\n` +
          'An Epic account is already linked to you. Run `/unlock` if your vault is locked, ' +
          'or `/login force:true` if you want to replace the linked account.'
      );
    }

    const components = existing?.linked && !force ? [] : [loginComponents(force)];
    await replyEphemeral(interaction, { embeds: [embed], components });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const result = await accounts.login(discordId, {
      code,
      keyText: recoveryKey || null,
      force
    });
    scheduleAccountCheck(accounts, discordId, 'link');
    await edit(
      interaction,
      loginSuccessPayload(result, { isOwner: discordId === config.discord.ownerId })
    );
  } catch (err) {
    logger.warn('Epic login failed', errorInfo(err));
    await edit(interaction, {
      embeds: [buildErrorEmbed('Epic login failed', errorMessage(err))]
    });
  }
}

async function handleUnlock(interaction, deps) {
  const { accounts } = deps;
  const discordId = interaction.user.id;

  if (!accounts.isLinked(discordId)) {
    await replyEphemeral(interaction, { content: 'No Epic account is linked. Run `/login` first.' });
    return;
  }

  if (accounts.isUnlocked(discordId)) {
    const summary = accounts.getAccountSummary(discordId);
    await replyEphemeral(interaction, {
      content: `Your vault is already unlocked${summary?.displayName ? ` for **${summary.displayName}**` : ''}. Automatic claims are active.`
    });
    return;
  }

  const key = interaction.options.getString('recovery_key');
  if (!key) {
    const embed = new EmbedBuilder()
      .setTitle('🔒 Unlock your Epic vault')
      .setColor(0x3498db)
      .setDescription(
        'The bot restarted, so your recovery key is no longer in memory. ' +
          'Automatic claims for your account are paused until you unlock it.\n\n' +
          'Click the button and paste the recovery key you saved when you linked the account. ' +
          'The bot never stores the key and cannot recover it for you.'
      )
      .setFooter({ text: 'If you lost the key, run /login force:true to link the account again.' });

    await replyEphemeral(interaction, { embeds: [embed], components: [unlockComponents()] });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const result = await accounts.unlock(discordId, key);
    scheduleAccountCheck(accounts, discordId, 'unlock');
    await edit(interaction, {
      embeds: [
        new EmbedBuilder()
          .setTitle('🔓 Vault unlocked')
          .setColor(0x2ecc71)
          .setDescription(
            `Automatic claims are active for **${result.summary.displayName || 'your account'}**. ` +
              'Your key stays in the bot’s memory only until the next restart.'
          )
      ]
    });
  } catch (err) {
    logger.warn('Vault unlock failed', errorInfo(err));
    await edit(interaction, {
      embeds: [buildErrorEmbed('Could not unlock the vault', errorMessage(err))]
    });
  }
}

async function handleLock(interaction, deps) {
  const { accounts } = deps;
  const discordId = interaction.user.id;

  if (!accounts.isLinked(discordId)) {
    await replyEphemeral(interaction, { content: 'No Epic account is linked.' });
    return;
  }

  if (!accounts.isUnlocked(discordId)) {
    await replyEphemeral(interaction, { content: 'Your vault is already locked.' });
    return;
  }

  if (accounts.usesMasterKey(discordId)) {
    await replyEphemeral(interaction, {
      content:
        'The owner vault is unlocked from `MASTER_KEY` and auto-unlocks on every restart, so locking it would ' +
        'pause claims until the next restart and there is no separate recovery key to unlock it now. ' +
        'Use `/login force:true` if you want to switch to a personal recovery key.'
    });
    return;
  }

  accounts.lock(discordId);
  await replyEphemeral(interaction, {
    content:
      '🔒 Vault locked. Your key was removed from memory and automatic claims are paused. ' +
      'Run `/unlock` with your recovery key to resume.'
  });
}

async function handleLogoutPrompt(interaction, deps) {
  const { accounts } = deps;
  const discordId = interaction.user.id;

  if (!accounts.isLinked(discordId)) {
    await replyEphemeral(interaction, { content: 'No Epic account is linked.' });
    return;
  }

  const unlocked = accounts.isUnlocked(discordId);
  const summary = unlocked ? accounts.getAccountSummary(discordId) : null;

  const embed = new EmbedBuilder()
    .setTitle('⚠️ Unlink your Epic account?')
    .setColor(0xe67e22)
    .setDescription(
      [
        unlocked
          ? `This revokes the bot’s Epic device login for **${summary.displayName}** and deletes your encrypted vault.`
          : 'Your vault is locked. The bot cannot revoke the Epic device login, but it can delete the encrypted vault.',
        '',
        'Automatic claims stop immediately. You can link the account again later with `/login`.',
        unlocked ? '' : '\nYou can also revoke the device login at https://www.epicgames.com/account/apps.'
      ].join('\n')
    )
    .setFooter({ text: 'This cannot be undone from the bot.' });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(CUSTOM_ID.logoutConfirm)
      .setLabel('Unlink and delete vault')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(CUSTOM_ID.cancel).setLabel('Cancel').setStyle(ButtonStyle.Secondary)
  );

  await replyEphemeral(interaction, { embeds: [embed], components: [row] });
}

async function handleLogoutConfirm(interaction, deps) {
  const { accounts } = deps;
  const discordId = interaction.user.id;

  try {
    await interaction.deferUpdate();
  } catch {
    // The interaction may have expired.
  }

  try {
    let warnings = [];
    if (accounts.isUnlocked(discordId)) {
      const result = await accounts.logout(discordId);
      warnings = result.warnings || [];
    } else {
      const result = await accounts.deleteLocked(discordId);
      warnings = result.warnings || [];
    }

    const embed = new EmbedBuilder()
      .setTitle('🔐 Epic account unlinked')
      .setColor(0x2ecc71)
      .setDescription(
        warnings.length === 0
          ? 'The Epic device authorization was revoked and your encrypted vault was deleted.'
          : 'Your encrypted vault was deleted. Epic did not confirm revocation.'
      );

    if (warnings.length > 0) {
      embed.addFields({ name: 'Warnings', value: truncate(warnings.join('\n'), 1020) });
    }

    await edit(interaction, { embeds: [embed], components: [] });
  } catch (err) {
    await edit(interaction, {
      embeds: [buildErrorEmbed('Unlink failed', errorMessage(err))],
      components: []
    });
  }
}

async function handleAccounts(interaction, deps) {
  const { accounts } = deps;
  const discordId = interaction.user.id;

  if (!accounts.isLinked(discordId)) {
    await replyEphemeral(interaction, {
      content: 'No Epic account is linked to you. Run `/login` first.'
    });
    return;
  }

  if (!accounts.isUnlocked(discordId)) {
    await replyEphemeral(interaction, {
      embeds: [
        new EmbedBuilder()
          .setTitle('Your Epic account')
          .setColor(0xe67e22)
          .setDescription(
            'An encrypted vault is linked to you, but it is **locked** after a bot restart. ' +
              'Run `/unlock` with your recovery key to see the account and resume automatic claims.'
          )
      ]
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const tokenManager = accounts.getTokenManager(discordId);
    const account = tokenManager.getAccountSummary();
    let session;

    try {
      const token = await tokenManager.getAccessToken();
      session = `✅ Valid until ${discordTime(new Date(token.expiresAt), 'R')}`;
    } catch (err) {
      session = `❌ ${truncate(err.message, 250)}`;
    }

    const embed = new EmbedBuilder()
      .setTitle('Your Linked Epic Account')
      .setColor(0x3498db)
      .addFields(
        { name: 'Display Name', value: account.displayName, inline: true },
        { name: 'Account ID', value: maskId(account.accountId), inline: true },
        { name: 'Vault', value: '🔓 Unlocked in memory', inline: true },
        {
          name: 'Linked',
          value: account.linkedAt ? discordTime(account.linkedAt, 'R') : 'Unknown',
          inline: true
        },
        { name: 'Session', value: session },
        { name: 'Client', value: `\`${account.clientId}\`` }
      )
      .setFooter({
        text: 'Private to you. Use /shopcheck for Pirate Shop Access or /lock to lock the vault.'
      });

    await edit(interaction, { embeds: [embed] });
  } catch (err) {
    await edit(interaction, {
      embeds: [buildErrorEmbed('Could not read your linked account', errorMessage(err))]
    });
  }
}

async function handleShopCheck(interaction, deps) {
  const { accounts } = deps;
  const discordId = interaction.user.id;

  if (!accounts.isLinked(discordId)) {
    await replyEphemeral(interaction, {
      content: 'No Epic account is linked to you. Run `/login` first.'
    });
    return;
  }

  if (!accounts.isUnlocked(discordId)) {
    await replyEphemeral(interaction, {
      content: '🔒 Your vault is locked. Run `/unlock` with your recovery key first.'
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const tokenManager = accounts.getTokenManager(discordId);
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
      embeds: [buildErrorEmbed('Shop check failed', errorMessage(err))]
    });
  }
}

async function handleClaimAll(interaction, deps) {
  const { accounts, config, client, state } = deps;
  const discordId = interaction.user.id;

  if (!accounts.isLinked(discordId)) {
    await replyEphemeral(interaction, {
      content: 'No Epic account is linked to you. Run `/login` first.'
    });
    return;
  }

  if (!accounts.isUnlocked(discordId)) {
    await replyEphemeral(interaction, {
      content: '🔒 Your vault is locked. Run `/unlock` with your recovery key first.'
    });
    return;
  }

  const claimRunner = accounts.getClaimRunner(discordId);
  if (claimRunner.isRunning()) {
    await replyEphemeral(interaction, {
      content: 'A claim run is already in progress for your account. Wait for it to finish.'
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
      embeds: [buildErrorEmbed('Claim run crashed', errorMessage(err))]
    });
    return;
  }

  if (!result.started) {
    await edit(interaction, {
      content: 'A claim run is already in progress for your account. Wait for it to finish.'
    });
    return;
  }

  const summary = result.summary;
  recordRun(state, summary, discordId);

  const payload = buildSummaryPayload(summary);
  const delivery = await deliverPayload({
    client,
    config,
    payload,
    recipientId: discordId,
    allowChannelFallback: false
  });
  const { title, color } = statusTitle(summary.status);

  if (delivery.sent) {
    const short = new EmbedBuilder()
      .setTitle(`🏴‍☠️ ${title}`)
      .setColor(color)
      .setDescription('The full summary was sent to your DMs (private to you).')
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

async function handleComponent(interaction, deps) {
  const customId = interaction.customId;

  if (customId === CUSTOM_ID.login || customId === CUSTOM_ID.loginForce) {
    await interaction.showModal(loginModal(customId === CUSTOM_ID.loginForce));
    return;
  }

  if (customId === CUSTOM_ID.unlock) {
    await interaction.showModal(unlockModal());
    return;
  }

  if (customId === CUSTOM_ID.logout) {
    await handleLogoutPrompt(interaction, deps);
    return;
  }

  if (customId === CUSTOM_ID.logoutConfirm) {
    await handleLogoutConfirm(interaction, deps);
    return;
  }

  if (customId === CUSTOM_ID.cancel) {
    await interaction.update({ content: 'Cancelled.', embeds: [], components: [] });
    return;
  }

  logger.debug(`Unhandled component interaction: ${customId}`);
  await replyEphemeral(interaction, {
    content: 'This control is no longer available. Run the command again.'
  });
}

async function handleModal(interaction, deps) {
  const { accounts, config } = deps;
  const discordId = interaction.user.id;
  const customId = interaction.customId;

  if (customId === CUSTOM_ID.loginModal || customId === CUSTOM_ID.loginModalForce) {
    const code = interaction.fields.getTextInputValue('code');
    const recoveryKey = interaction.fields.getTextInputValue('recovery_key');
    const force = customId === CUSTOM_ID.loginModalForce;

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const result = await accounts.login(discordId, {
        code,
        keyText: recoveryKey.trim() || null,
        force
      });
      scheduleAccountCheck(accounts, discordId, 'link');
      await edit(
        interaction,
        loginSuccessPayload(result, { isOwner: discordId === config.discord.ownerId })
      );
    } catch (err) {
      logger.warn('Epic login via modal failed', errorInfo(err));
      await edit(interaction, {
        embeds: [buildErrorEmbed('Epic login failed', errorMessage(err))]
      });
    }
    return;
  }

  if (customId === CUSTOM_ID.unlockModal) {
    const key = interaction.fields.getTextInputValue('recovery_key');
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const result = await accounts.unlock(discordId, key);
      scheduleAccountCheck(accounts, discordId, 'unlock');
      await edit(interaction, {
        embeds: [
          new EmbedBuilder()
            .setTitle('🔓 Vault unlocked')
            .setColor(0x2ecc71)
            .setDescription(
              `Automatic claims are active for **${result.summary.displayName || 'your account'}**. ` +
                'Your key stays in memory only until the next restart.'
            )
        ]
      });
    } catch (err) {
      logger.warn('Vault unlock via modal failed', errorInfo(err));
      await edit(interaction, {
        embeds: [buildErrorEmbed('Could not unlock the vault', errorMessage(err))]
      });
    }
    return;
  }

  await replyEphemeral(interaction, {
    content: 'This form is no longer available. Run the command again.'
  });
}

async function handleInteraction(interaction, deps) {
  const isCommand = interaction.isChatInputCommand();
  const isComponent = interaction.isButton();
  const isModal = interaction.isModalSubmit();
  if (!isCommand && !isComponent && !isModal) return;

  if (!(await requireAuthorized(interaction, deps.accounts))) return;

  try {
    if (isComponent) {
      await handleComponent(interaction, deps);
      return;
    }

    if (isModal) {
      await handleModal(interaction, deps);
      return;
    }

    switch (interaction.commandName) {
      case 'help':
        return handleHelp(interaction);
      case 'login':
        return handleLogin(interaction, deps);
      case 'unlock':
        return handleUnlock(interaction, deps);
      case 'lock':
        return handleLock(interaction, deps);
      case 'logout':
        return handleLogoutPrompt(interaction, deps);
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
  } catch (err) {
    logger.error('Interaction handler failed', errorInfo(err));
    await replyEphemeral(interaction, {
      embeds: [buildErrorEmbed('Command failed', errorMessage(err))]
    });
  }
}

function attachHandlers(client, deps) {
  client.on(Events.InteractionCreate, (interaction) => {
    handleInteraction(interaction, deps).catch((err) => {
      logger.error('Interaction handler failed', errorInfo(err));
      replyEphemeral(interaction, {
        embeds: [buildErrorEmbed('Command failed', errorMessage(err))]
      }).catch(() => {});
    });
  });
}

module.exports = { attachHandlers };
