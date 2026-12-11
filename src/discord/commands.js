'use strict';

const { SlashCommandBuilder } = require('discord.js');

const commandData = [
  new SlashCommandBuilder()
    .setName('help')
    .setDescription('How this bot works, and how to log in and unlock your Epic account'),

  new SlashCommandBuilder()
    .setName('login')
    .setDescription('Link your own Epic Games account')
    .addStringOption((option) =>
      option
        .setName('code')
        .setDescription('The authorizationCode value from Epic after signing in')
        .setRequired(false)
        .setMaxLength(4096)
    )
    .addStringOption((option) =>
      option
        .setName('recovery_key')
        .setDescription('Optional: reuse your own 256-bit key instead of generating one')
        .setRequired(false)
        .setMaxLength(128)
    )
    .addBooleanOption((option) =>
      option
        .setName('force')
        .setDescription('Replace the Epic account currently linked to you')
        .setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName('unlock')
    .setDescription('Unlock your Epic vault with your recovery key (needed after a restart)')
    .addStringOption((option) =>
      option
        .setName('recovery_key')
        .setDescription('The recovery key shown once by /login')
        .setRequired(false)
        .setMaxLength(128)
    ),

  new SlashCommandBuilder()
    .setName('lock')
    .setDescription('Remove your recovery key from the bot’s memory'),

  new SlashCommandBuilder()
    .setName('accounts')
    .setDescription('Show your linked Epic account and vault status'),

  new SlashCommandBuilder()
    .setName('shopcheck')
    .setDescription('Check Pirate Shop Access and your live 0 V-Buck offers'),

  new SlashCommandBuilder()
    .setName('claimall')
    .setDescription('Claim every eligible 0 V-Buck Item Shop offer on your account now')
    .addBooleanOption((option) =>
      option
        .setName('dry_run')
        .setDescription('Preview eligible offers without purchasing anything')
        .setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName('logout')
    .setDescription('Revoke your Epic device login and delete your encrypted vault')
];

async function registerCommands(client, config) {
  const body = commandData.map((command) => command.toJSON());

  if (config.discord.guildId) {
    const guild = await client.guilds.fetch(config.discord.guildId);
    await guild.commands.set(body);
    return { scope: 'guild', guildId: guild.id, count: body.length };
  }

  await client.application.commands.set(body);
  return { scope: 'global', count: body.length };
}

module.exports = { commandData, registerCommands };
