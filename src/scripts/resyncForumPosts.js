// One-time repair: forum directory posts of archived/suspended creators that still show
// the old status card and tag, or aren't locked. syncForumPost used to fail silently on a
// forum post Discord had already auto-archived (an archived thread rejects edits), which is
// the normal state of an idle creator's post, so archiving a batch of inactive creators left
// their directory entries saying "Active". syncForumPost now reopens the post first; this
// re-runs it for the ones that were missed.
//
// Read-only unless --apply is passed, and --apply only touches ARCHIVED/SUSPENDED creators.
// Posts of ACTIVE/ON_BREAK creators are only reported, never changed. Safe to re-run.
//   node src/scripts/resyncForumPosts.js            audit only
//   node src/scripts/resyncForumPosts.js --apply    repair the archived/suspended ones
require('dotenv').config();
const { Client, GatewayIntentBits, Partials } = require('discord.js');
const { db } = require('../db/connection');
const forumDirectory = require('../services/forumDirectory');
const config = require('../config');
const logger = require('../utils/logger');

const APPLY = process.argv.includes('--apply');
const SYNC_DELAY_MS = 1000;
const CLOSED = new Set(['STEPPED_DOWN', 'SUSPENDED']);

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
  partials: [Partials.GuildMember],
});

// Compares what the forum post shows with what the creator's row says it should.
// Returns null if the forum post no longer exists, otherwise a list of problems.
async function findProblems(guild, tagNames, creator) {
  const post = await guild.channels.fetch(creator.forum_post_id).catch(() => null);
  if (!post) return null;

  const problems = [];
  const wantTags = forumDirectory.computeTagNames(creator).sort().join('+');
  const haveTags = post.appliedTags.map((id) => tagNames.get(id)).sort().join('+');
  if (haveTags !== wantTags) problems.push(`tags ${haveTags || 'none'} (want ${wantTags})`);

  // force: this script has no message intents, so discord.js never hears about the edit
  // and would keep handing back the cached, pre-repair card.
  const starter = await post.fetchStarterMessage({ force: true }).catch(() => null);
  const card = starter?.embeds[0]?.fields.find((field) => field.name === 'Status')?.value;
  const wantCard = forumDirectory.STATUS_LABELS[creator.status] || creator.status;
  if (card !== wantCard) problems.push(`card says "${card ?? 'nothing'}" (want "${wantCard}")`);

  if (CLOSED.has(creator.status) && !(post.archived && post.locked)) {
    problems.push(`not closed (archived=${post.archived}, locked=${post.locked})`);
  }
  return problems;
}

async function repair(guild, tagNames, creator) {
  await forumDirectory.syncForumPost(guild, creator.id);
  await sleep(SYNC_DELAY_MS);
  return findProblems(guild, tagNames, creator);
}

client.once('clientReady', async () => {
  const tally = { checked: 0, ok: 0, missingPost: 0, closedBad: 0, openBad: 0, fixed: 0, stillWrong: 0 };
  try {
    if (!config.creatorForumChannelId) throw new Error('CREATOR_FORUM_CHANNEL_ID is not set — no forum directory to check');
    const guild = await client.guilds.fetch(config.guildId);
    const forum = await guild.channels.fetch(config.creatorForumChannelId);
    const tagNames = new Map(forum.availableTags.map((tag) => [tag.id, tag.name]));
    const creators = await db('creators').where({ guild_id: config.guildId }).whereNotNull('forum_post_id').orderBy('id');
    logger.info(`${APPLY ? 'APPLY' : 'AUDIT'}: checking ${creators.length} forum directory posts.`);

    for (const creator of creators) {
      tally.checked += 1;
      const problems = await findProblems(guild, tagNames, creator);
      if (problems === null) { tally.missingPost += 1; continue; }
      if (problems.length === 0) { tally.ok += 1; continue; }

      const closed = CLOSED.has(creator.status);
      tally[closed ? 'closedBad' : 'openBad'] += 1;
      logger.info(`creator ${creator.id} (${creator.status}): ${problems.join('; ')}${closed ? '' : ' — left alone'}`);
      if (!APPLY || !closed) continue;

      const after = await repair(guild, tagNames, creator);
      tally[after && after.length === 0 ? 'fixed' : 'stillWrong'] += 1;
      logger.info(`  ${after && after.length === 0 ? 'fixed' : `still wrong: ${after ? after.join('; ') : 'post missing'}`}`);
    }
    logger.info(`Done: ${JSON.stringify(tally)}`);
  } catch (err) {
    logger.error('Forum resync failed:', { error: err.message });
  } finally {
    client.destroy();
    await db.destroy();
    process.exit(0);
  }
});

client.login(process.env.DISCORD_TOKEN);
