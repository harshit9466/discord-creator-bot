// One-time migration: posts published before the gallery card existed are still
// embed messages (stacked images + loose video files). This re-renders every
// multi-media post's Feed message and forum mirror as a gallery card IN PLACE, so
// reactions, the comment thread and the stored message ids all survive.
//
// Read-only unless --apply is passed. Discord can't undo the Components V2 flag on
// a message, so convert ONE post first and look at it before running the rest.
// Messages that are already gallery cards are skipped, so re-running is safe.
//   node src/scripts/convertLegacyPostsToGallery.js                       dry-run, all multi-media posts
//   node src/scripts/convertLegacyPostsToGallery.js --last 8              dry-run, newest 8
//   node src/scripts/convertLegacyPostsToGallery.js --post 231 --apply    convert one post
//   node src/scripts/convertLegacyPostsToGallery.js --last 8 --apply      convert the newest 8
//   node src/scripts/convertLegacyPostsToGallery.js --apply               convert everything
require('dotenv').config();
const { Client, GatewayIntentBits, Partials, MessageFlags, ComponentType, Routes } = require('discord.js');
const { db } = require('../db/connection');
const postRepo = require('../db/postRepository');
const creatorRepo = require('../db/creatorRepository');
const feedCard = require('../interactions/feedCard');
const { buildGalleryConversion, usesGallery } = require('../utils/postCard');
const config = require('../config');
const logger = require('../utils/logger');

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
const numberAfter = (flag) => (argv.includes(flag) ? Number(argv[argv.indexOf(flag) + 1]) : null);
const ONLY_POST = numberAfter('--post');
const LAST_N = numberAfter('--last');

const VERIFY_DELAY_MS = 2500; // Discord resolves gallery media asynchronously after the edit
const EDIT_DELAY_MS = 1200; // stay well under the per-channel edit rate limit
const MAX_CONSECUTIVE_FAILURES = 3; // a systemic problem (not one deleted upload) should stop the run
const MEDIA_LOADED = 2;
const MEDIA_NOT_FOUND = 3;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
  partials: [Partials.GuildMember],
});

function stateOf(message) {
  if (!message) return 'missing';
  return message.flags.has(MessageFlags.IsComponentsV2) ? 'gallery' : 'legacy';
}

async function selectPostIds() {
  if (ONLY_POST) return [ONLY_POST];
  // extra_media_urls is only ever stored when a post has 2+ media items
  const rows = await db('posts').whereNotNull('extra_media_urls').orderBy('posted_at', 'desc').select('id');
  const ids = rows.map((row) => row.id);
  return LAST_N ? ids.slice(0, LAST_N) : ids;
}

async function fetchMessage(container, messageId) {
  if (!container || !messageId) return null;
  return container.messages.fetch(messageId).catch(() => null);
}

// Reads the raw API message (not discord.js' parsed copy, which gave an empty
// gallery on the first live run) and returns each gallery item's loading_state.
async function readGalleryStates(channel, messageId) {
  const raw = await client.rest.get(Routes.channelMessage(channel.id, messageId));
  const gallery = raw.components?.[0]?.components?.find((c) => c.type === ComponentType.MediaGallery);
  return (gallery?.items || []).map((item) => item.media?.loading_state);
}

// Edits the message, then re-reads it to see how Discord actually resolved each
// gallery item — the edit being accepted doesn't prove the media rendered. Zero
// items found counts as a failure, never as "nothing missing".
async function convertMessage(channel, message, payloadArgs) {
  await message.edit(buildGalleryConversion(payloadArgs));
  await sleep(VERIFY_DELAY_MS);
  const states = await readGalleryStates(channel, message.id);
  const loaded = states.filter((s) => s === MEDIA_LOADED).length;
  const notFound = states.filter((s) => s === MEDIA_NOT_FOUND).length;
  return {
    ok: states.length > 0 && notFound === 0,
    summary: `${states.length} items: ${loaded} loaded, ${notFound} not found, ${states.length - loaded - notFound} still pending`,
  };
}

// Same unarchive-edit-rearchive dance forumDirectory.mirrorPost does for sends.
async function convertInThread(thread, message, payloadArgs) {
  const wasArchived = thread.archived;
  if (wasArchived) await thread.setArchived(false).catch(() => {});
  try {
    return await convertMessage(thread, message, payloadArgs);
  } finally {
    if (wasArchived) await thread.setArchived(true).catch(() => {});
  }
}

async function loadTargets(guild, feedChannel, post) {
  const creator = await creatorRepo.getCreatorById(post.creator_id);
  const member = creator ? await guild.members.fetch(creator.discord_user_id).catch(() => null) : null;
  const view = { creatorTag: member?.displayName || `Creator #${post.creator_id}`, avatarUrl: member?.displayAvatarURL(), post };
  const thread = creator?.forum_post_id ? await guild.channels.fetch(creator.forum_post_id).catch(() => null) : null;
  const feedMessage = await fetchMessage(feedChannel, post.feed_message_id);
  const mirrorMessage = await fetchMessage(thread, post.forum_mirror_message_id);

  return [
    { label: 'feed', message: feedMessage, run: () => convertMessage(feedChannel, feedMessage, { ...view, actionRows: feedCard.buildFeedComponents(post) }) },
    { label: 'mirror', message: mirrorMessage, run: () => convertInThread(thread, mirrorMessage, view) },
  ];
}

// Logs each post's Feed/mirror state and, with --apply, converts the legacy ones.
// Everything is tallied into `stats` for the end-of-run summary.
async function processPost(guild, feedChannel, id, stats) {
  const post = await postRepo.getPost(id);
  if (!post || !usesGallery(post)) return;

  const targets = await loadTargets(guild, feedChannel, post);
  const states = targets.map((t) => `${t.label}=${stateOf(t.message)}`).join(' ');
  logger.info(`post ${id} (${post.extraMediaUrls.length + 1} media) ${states}`);

  for (const target of targets) {
    const state = stateOf(target.message);
    stats[state] = (stats[state] || 0) + 1;
    if (!APPLY || state !== 'legacy') continue;

    try {
      const result = await target.run();
      const outcome = result.ok ? 'converted' : 'convertedWithMissingMedia';
      stats[outcome] = (stats[outcome] || 0) + 1;
      stats.consecutiveFailures = result.ok ? 0 : stats.consecutiveFailures + 1;
      logger[result.ok ? 'info' : 'warn'](`  ${target.label}: converted — ${result.summary}`);
    } catch (err) {
      stats.failed = (stats.failed || 0) + 1;
      stats.consecutiveFailures += 1;
      logger.error(`  ${target.label}: edit failed — ${err.message}`);
    }
    await sleep(EDIT_DELAY_MS);
  }
}

client.once('clientReady', async () => {
  const stats = { consecutiveFailures: 0 };
  try {
    const guild = await client.guilds.fetch(config.guildId);
    const feedChannel = await guild.channels.fetch(config.feedChannelId);
    const ids = await selectPostIds();
    logger.info(`${APPLY ? 'APPLY' : 'DRY-RUN'}: ${ids.length} multi-media post(s) selected.`);

    for (const id of ids) {
      if (stats.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        logger.error(`Stopping: ${MAX_CONSECUTIVE_FAILURES} conversions in a row had a problem — likely systemic, not one deleted upload.`);
        break;
      }
      await processPost(guild, feedChannel, id, stats);
    }
    const { consecutiveFailures, ...tally } = stats;
    logger.info(`Done. Message states / results: ${JSON.stringify(tally)}`);
  } catch (err) {
    logger.error('Gallery conversion failed:', { error: err.message });
  } finally {
    client.destroy();
    await db.destroy();
    process.exit(0);
  }
});

client.login(process.env.DISCORD_TOKEN);
