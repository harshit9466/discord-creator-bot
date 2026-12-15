const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const config = require('../config');
const creatorRepo = require('../db/creatorRepository');
const guildSettingsRepo = require('../db/guildSettingsRepository');
const { archiveCreator, sendDm } = require('./creatorLifecycle');
const logger = require('../utils/logger');

const DAY_MS = 24 * 60 * 60 * 1000;
// Spreads a first run over several hours instead of DMing every inactive creator at
// once, which Discord's anti-spam can flag; the oldest-inactive are warned first.
const AUTO_WARN_BATCH = 10;

function daysSince(date) {
  return Math.floor((Date.now() - new Date(date).getTime()) / DAY_MS);
}

function inactivityCutoff(flagDays) {
  return new Date(Date.now() - flagDays * DAY_MS);
}

// Same definition as the roster's ⚠️ flag: the guild's "inactive after N days" setting.
async function listInactiveCreators(guildId) {
  const settings = await guildSettingsRepo.getSettings(guildId);
  return creatorRepo.listInactive(guildId, inactivityCutoff(settings.inactivity_flag_days));
}

// Same text and Reply button in the creator's thread (with an @mention, so it
// notifies them) and in their DM. The deadline is a Discord timestamp so it shows
// in each reader's own timezone.
function buildWarning({ creator, archiveAt, mention }) {
  const unix = Math.floor(archiveAt.getTime() / 1000);
  const lines = [
    `${mention ? `<@${creator.discord_user_id}> ` : ''}⚠️ **Inactivity notice** — we haven't seen a post from you in ${daysSince(creator.last_post_at)} days, so your creator account is flagged as inactive.`,
    '',
    'Please tap **Reply** below and tell us:',
    '• the reason you have been inactive',
    '• how long you plan to stay inactive',
    '',
    `For that period your creator account and space will be archived. You can reactivate it anytime later from **My Settings** in <#${config.homeChannelId}>.`,
    '',
    `If we don't hear back, your account will be archived automatically on <t:${unix}:D> (<t:${unix}:R>).`,
  ];
  return {
    content: lines.join('\n'),
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`inactreply_${creator.id}`).setLabel('Reply').setEmoji('✍️').setStyle(ButtonStyle.Primary),
    )],
  };
}

async function sendThreadWarning(guild, creator, payload) {
  if (!creator.thread_id) return false;
  const thread = await guild.channels.fetch(creator.thread_id).catch(() => null);
  if (!thread) return false;
  if (thread.archived) await thread.setArchived(false).catch(() => {});
  try {
    await thread.send({ ...payload, allowedMentions: { users: [creator.discord_user_id] } });
    return true;
  } catch (err) {
    logger.warn(`Could not post inactivity warning in thread for creator ${creator.id}: ${err.message}`);
    return false;
  }
}

// The countdown only starts if the creator can actually have seen the warning —
// reached by at least one of the thread or the DM. An unreachable creator still gets
// the attempt recorded (warned_at without a deadline) so the automatic job doesn't
// retry them every hour; a mod can still re-run Warn Inactive for them by hand.
async function warnCreators(guild, creators, graceDays) {
  const result = { warned: 0, dmFailed: [], unreachable: [] };
  for (const creator of creators) {
    const archiveAt = new Date(Date.now() + graceDays * DAY_MS);
    const inThread = await sendThreadWarning(guild, creator, buildWarning({ creator, archiveAt, mention: true }));
    const dmDelivered = await sendDm(guild.client, creator.discord_user_id, buildWarning({ creator, archiveAt, mention: false }));
    if (!inThread && !dmDelivered) {
      await creatorRepo.setInactivityWarning(creator.id, new Date(), null);
      result.unreachable.push(creator);
      continue;
    }
    await creatorRepo.setInactivityWarning(creator.id, new Date(), archiveAt);
    result.warned += 1;
    if (!dmDelivered) result.dmFailed.push(creator);
  }
  return result;
}

function buildArchiveNotice(days, byMod) {
  const why = byMod
    ? `A mod archived your creator profile because you've been inactive${days === null ? '' : ` for ${days} days`}.`
    : `Your creator profile was archived automatically — you've been inactive${days === null ? '' : ` for ${days} days`} and we didn't hear back after our warning.`;
  return `📦 ${why} Everything is kept — you can reactivate anytime from **My Settings** in <#${config.homeChannelId}>.`;
}

async function archiveInactive(guild, creators) {
  const result = { archived: 0, dmFailed: [] };
  for (const creator of creators) {
    const dmDelivered = await archiveCreator(guild, creator, buildArchiveNotice(daysSince(creator.last_post_at), true));
    result.archived += 1;
    if (!dmDelivered) result.dmFailed.push(creator);
  }
  return result;
}

// A creator who posted after being warned is active again: the warning is cancelled
// right away (so a later quiet spell starts a fresh one). Otherwise a warning whose
// deadline has passed without a reply archives them.
async function resolveWarned(client, creator) {
  if (creator.last_post_at && new Date(creator.last_post_at) > new Date(creator.inactivity_warned_at)) {
    await creatorRepo.clearInactivityWarning(creator.id);
    logger.info(`Cancelled inactivity warning for creator ${creator.id}: posted after the warning.`);
    return;
  }
  if (!creator.inactivity_archive_at || new Date(creator.inactivity_archive_at) > new Date()) return;

  const guild = await client.guilds.fetch(creator.guild_id).catch(() => null);
  if (!guild) return;
  await archiveCreator(guild, creator, buildArchiveNotice(creator.last_post_at ? daysSince(creator.last_post_at) : null, false));
  logger.info(`Auto-archived creator ${creator.id} for inactivity (no reply by the deadline).`);
}

async function sweepWarned(client) {
  const warned = await creatorRepo.listWarnedWithLastPost();
  for (const creator of warned) {
    await resolveWarned(client, creator).catch((err) => {
      logger.error(`Inactivity follow-up failed for creator ${creator.id}:`, { error: err.message });
    });
  }
}

// Only guilds whose mods switched automatic warnings on. Creators already warned (or
// already attempted) are skipped, so each quiet spell produces one warning.
async function autoWarn(client) {
  for (const settings of await guildSettingsRepo.listAutoWarnSettings()) {
    const guild = await client.guilds.fetch(settings.guild_id).catch(() => null);
    if (!guild) continue;

    const inactive = await creatorRepo.listInactive(settings.guild_id, inactivityCutoff(settings.inactivity_flag_days));
    const batch = inactive.filter((creator) => !creator.inactivity_warned_at).slice(0, AUTO_WARN_BATCH);
    if (batch.length === 0) continue;

    const result = await warnCreators(guild, batch, settings.inactivity_grace_days);
    logger.info(`Auto-warned ${result.warned} inactive creator(s) in guild ${settings.guild_id} (${result.unreachable.length} unreachable).`);
  }
}

// Runs on the existing hourly tick (events/ready.js) — no timer of its own.
async function runInactivityChecks(client) {
  await sweepWarned(client).catch((err) => logger.error('Inactivity warning sweep failed:', { error: err.message }));
  await autoWarn(client).catch((err) => logger.error('Automatic inactivity warnings failed:', { error: err.message }));
}

module.exports = { daysSince, listInactiveCreators, warnCreators, archiveInactive, runInactivityChecks };
