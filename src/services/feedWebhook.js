const { buildCreatorPostPayload } = require('../utils/postCard');
const logger = require('../utils/logger');

// Feed posts go out through a webhook the bot owns, with the creator's display name
// and avatar set per message, so they read as the creator's own posts instead of
// "CreatorsHub". Discord still tags webhook messages as APP, and the name isn't a link
// to the creator's real profile — a bot can never post from someone's actual account.
const WEBHOOK_NAME = 'Creator Feed';
const UNKNOWN_WEBHOOK = 10015;
const MAX_NAME_LENGTH = 80;
// Discord rejects webhook names containing these, case-insensitively.
const BLOCKED_NAME = /clyde|discord/i;

const webhooks = new Map(); // channelId -> Promise<Webhook>

function webhookUsername(creatorTag) {
  const name = (creatorTag || '').trim().slice(0, MAX_NAME_LENGTH);
  return name && !BLOCKED_NAME.test(name) ? name : null;
}

// Reuses the bot's own webhook in the channel (it survives restarts, and a mod can see
// it under Integrations) and only creates one the first time.
async function loadWebhook(channel) {
  const botId = channel.client.user.id;
  const existing = (await channel.fetchWebhooks()).find((hook) => hook.owner?.id === botId && hook.name === WEBHOOK_NAME && hook.token);
  return existing ?? channel.createWebhook({ name: WEBHOOK_NAME, reason: "Posts creators' Feed entries under their own name and avatar" });
}

// One in-flight lookup per channel — same race as creatorSpace.ensureCreatorThread: two
// posts landing on a cold cache must not each create a webhook.
function getWebhook(channel) {
  if (!webhooks.has(channel.id)) {
    webhooks.set(channel.id, loadWebhook(channel).catch((err) => {
      webhooks.delete(channel.id);
      throw err;
    }));
  }
  return webhooks.get(channel.id);
}

// Returns the sent Message, or null when this post should fall back to the bot's own
// card instead — a name Discord won't accept, or a webhook that can't be used. A
// webhook a mod deleted is recreated once.
async function sendAsCreator(channel, { creatorTag, avatarUrl, post, actionRows }) {
  const username = webhookUsername(creatorTag);
  if (!username) return null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const webhook = await getWebhook(channel);
      const sent = await webhook.send({ ...buildCreatorPostPayload({ post, actionRows }), username, avatarURL: avatarUrl });
      return typeof sent.react === 'function' ? sent : await channel.messages.fetch(sent.id);
    } catch (err) {
      if (err.code === UNKNOWN_WEBHOOK && attempt === 0) {
        webhooks.delete(channel.id);
        continue;
      }
      logger.warn(`Could not post as "${username}" through the Feed webhook: ${err.message}`);
      return null;
    }
  }
  return null;
}

// A webhook can only edit its own messages, so this works for posts it sent and not
// for the bot-authored cards from before — callers route on message.webhookId.
async function editAsCreator(channel, message, { post, actionRows }) {
  const webhook = await getWebhook(channel);
  if (webhook.id !== message.webhookId) {
    throw new Error('this Feed post was sent by a different webhook, so it can no longer be edited');
  }
  await webhook.editMessage(message.id, buildCreatorPostPayload({ post, actionRows }));
}

module.exports = { webhookUsername, sendAsCreator, editAsCreator };
