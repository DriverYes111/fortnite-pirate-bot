'use strict';

const { Events } = require('discord.js');
const { logger, errorInfo } = require('../logger');
const { buildErrorEmbed } = require('./embeds');
const { errorText } = require('../util');

function waitForReady(client, timeoutMs = 60000) {
  if (client.isReady()) return Promise.resolve(true);

  return new Promise((resolve) => {
    let settled = false;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.off(Events.ClientReady, onReady);
      resolve(value);
    };

    const onReady = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);

    client.once(Events.ClientReady, onReady);
  });
}

function cleanPayload(payload) {
  const cleaned = {};
  if (payload.content) cleaned.content = payload.content;
  if (Array.isArray(payload.embeds) && payload.embeds.length > 0) cleaned.embeds = payload.embeds;
  if (Array.isArray(payload.files) && payload.files.length > 0) cleaned.files = payload.files;
  return cleaned;
}

// DM the account's Discord owner. The shared summary channel is only a
// fallback for the bot owner; another user's Epic details must never be posted
// where the bot owner can read them.
async function deliverPayload({
  client,
  config,
  payload,
  recipientId = config.discord.ownerId,
  allowChannelFallback = recipientId === config.discord.ownerId
}) {
  const ready = await waitForReady(client, 60000);
  if (!ready) {
    return { sent: false, via: null, error: 'Discord client is not ready.' };
  }

  const cleaned = cleanPayload(payload);
  let lastError = null;

  try {
    const user = await client.users.fetch(recipientId);
    await user.send(cleaned);
    return { sent: true, via: 'dm' };
  } catch (err) {
    lastError = err;
    logger.warn('Could not DM the Discord user', errorInfo(err));
  }

  if (allowChannelFallback && config.discord.summaryChannelId) {
    try {
      const channel = await client.channels.fetch(config.discord.summaryChannelId);
      if (!channel || typeof channel.isTextBased !== 'function' || !channel.isTextBased()) {
        throw new Error('SUMMARY_CHANNEL_ID is not a text channel.');
      }
      await channel.send(cleaned);
      return { sent: true, via: 'channel' };
    } catch (err) {
      lastError = err;
      logger.warn('Could not post to the summary channel', errorInfo(err));
    }
  }

  return {
    sent: false,
    via: null,
    error: lastError ? errorText(lastError) : 'No delivery method available.'
  };
}

async function notifyError({
  client,
  config,
  title,
  message,
  recipientId = config.discord.ownerId,
  allowChannelFallback = recipientId === config.discord.ownerId
}) {
  return deliverPayload({
    client,
    config,
    payload: { embeds: [buildErrorEmbed(title, message)] },
    recipientId,
    allowChannelFallback
  });
}

module.exports = { deliverPayload, notifyError, waitForReady };
