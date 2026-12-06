'use strict';

const { SlashCommandBuilder } = require('discord.js');

const commandData = [
  new SlashCommandBuilder()
    .setName('login')
    .setDescription('Link your own Epic Games account (owner only)')
    .addStringOption((option) =>
      option
        .setName('code')
        .setDescription('The authorizationCode value from Epic after signing in')
        .setRequired(false)
        .setMaxLength(4096)
    )
    .addBooleanOption((option) =>
      option
        .setName('force')
        .setDescription('Replace the currently linked account')
        .setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName('logout')
    .setDescription('Delete the locally stored Epic credentials'),

  new SlashCommandBuilder()
    .setName('accounts')
    .setDescription('Show the linked Epic account and session status'),

  new SlashCommandBuilder()
    .setName('shopcheck')
    .setDescription('Check Pirate Shop Access, owned items, and live 0 V-Buck offers'),

  new SlashCommandBuilder()
    .setName('claimall')
    .setDescription('Claim every eligible 0 V-Buck Item Shop offer now')
    .addBooleanOption((option) =>
      option
        .setName('dry_run')
        .setDescription('Preview eligible offers without purchasing anything')
        .setRequired(false)
    )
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
