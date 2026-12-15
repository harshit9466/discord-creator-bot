const config = require('../config');
const creatorRepo = require('../db/creatorRepository');
const forumDirectory = require('./forumDirectory');
const logger = require('../utils/logger');

async function sendDm(client, discordUserId, payload) {
  try {
    const user = await client.users.fetch(discordUserId);
    await user.send(payload);
    return true;
  } catch (err) {
    logger.warn(`Could not DM ${discordUserId}: ${err.message}`);
    return false;
  }
}

// The one definition of what archiving a creator does: status, Creator role, personal
// thread and forum directory post, plus an optional DM. Returns whether that DM
// was delivered. Callers that edit a message inside the creator's thread must do
// it before calling this, since an archived thread can't be edited.
async function archiveCreator(guild, creator, dmMessage = null) {
  await creatorRepo.stepDown(creator.id, 'ARCHIVE');
  const member = await guild.members.fetch(creator.discord_user_id).catch(() => null);
  await member?.roles.remove(config.creatorRoleId).catch((err) => logger.error(`Role removal failed: ${err.message}`));
  if (creator.thread_id) {
    const thread = await guild.channels.fetch(creator.thread_id).catch(() => null);
    await thread?.setArchived(true).catch(() => {});
  }
  await forumDirectory.syncForumPost(guild, creator.id).catch((err) => logger.warn(`Forum sync failed: ${err.message}`));
  return dmMessage ? sendDm(guild.client, creator.discord_user_id, dmMessage) : false;
}

module.exports = { archiveCreator, sendDm };
