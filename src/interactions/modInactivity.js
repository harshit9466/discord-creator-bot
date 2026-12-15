const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits } = require('discord.js');
const config = require('../config');
const guildSettingsRepo = require('../db/guildSettingsRepository');
const inactivity = require('../services/inactivity');

const MODS_ONLY = 'Mods only.';
const MAX_LISTED = 30; // keeps the embed description well under Discord's 4096 characters

// Both buttons live on the pinned mod panel, which anyone who can see that channel
// can click — and these act on every inactive creator at once.
function isMod(interaction) {
  return interaction.member.roles.cache.has(config.modRoleId) || interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild);
}

function describeCreator(creator) {
  const posted = `last post ${inactivity.daysSince(creator.last_post_at)}d ago`;
  if (!creator.inactivity_archive_at) return `• <@${creator.discord_user_id}> — ${posted}`;
  const unix = Math.floor(new Date(creator.inactivity_archive_at).getTime() / 1000);
  return `• <@${creator.discord_user_id}> — ${posted} · warned, auto-archives <t:${unix}:R>`;
}

function listBlock(creators) {
  const lines = creators.slice(0, MAX_LISTED).map(describeCreator);
  if (creators.length > MAX_LISTED) lines.push(`…and ${creators.length - MAX_LISTED} more`);
  return lines.join('\n');
}

function mentions(creators) {
  return creators.map((creator) => `<@${creator.discord_user_id}>`).join(', ');
}

function plural(count, word) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function confirmRow(confirmId, confirmLabel, confirmStyle) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(confirmId).setLabel(confirmLabel).setStyle(confirmStyle),
    new ButtonBuilder().setCustomId('modpanel_inact_cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary),
  );
}

function noInactiveMessage() {
  return `✅ No inactive creators right now (nobody has gone ${config.inactivityFlagDays}+ days without a post).`;
}

// --- Warn ---

async function startWarn(interaction) {
  await interaction.deferReply({ ephemeral: true });
  if (!isMod(interaction)) return interaction.editReply({ content: MODS_ONLY });

  const inactive = await inactivity.listInactiveCreators(interaction.guildId);
  if (inactive.length === 0) return interaction.editReply({ content: noInactiveMessage() });

  const toWarn = inactive.filter((creator) => !creator.inactivity_archive_at);
  if (toWarn.length === 0) {
    return interaction.editReply({ content: `All ${plural(inactive.length, 'inactive creator')} already have a pending warning — nothing new to send.` });
  }

  const settings = await guildSettingsRepo.getSettings(interaction.guildId);
  const alreadyWarned = inactive.length - toWarn.length;
  const embed = new EmbedBuilder()
    .setTitle(`⚠️ Warn ${plural(toWarn.length, 'inactive creator')}`)
    .setDescription(listBlock(toWarn))
    .setFooter({
      text: `Each gets a tagged message in their space plus a DM with a Reply button. No reply in ${settings.inactivity_grace_days} days → auto-archived.`
        + `${alreadyWarned ? ` ${alreadyWarned} already warned, skipped.` : ''}`,
    })
    .setColor(0xF2A93B);
  await interaction.editReply({ embeds: [embed], components: [confirmRow('modpanel_inactwarn_go', `Send ${plural(toWarn.length, 'warning')}`, ButtonStyle.Primary)] });
}

async function confirmWarn(interaction) {
  await interaction.deferUpdate();
  if (!isMod(interaction)) return interaction.editReply({ content: MODS_ONLY, embeds: [], components: [] });

  // Recomputed here rather than carried over from the preview, which may be minutes old.
  const toWarn = (await inactivity.listInactiveCreators(interaction.guildId)).filter((creator) => !creator.inactivity_archive_at);
  if (toWarn.length === 0) {
    return interaction.editReply({ content: 'Nothing to send — no un-warned inactive creators left.', embeds: [], components: [] });
  }

  const settings = await guildSettingsRepo.getSettings(interaction.guildId);
  const result = await inactivity.warnCreators(interaction.guild, toWarn, settings.inactivity_grace_days);

  const lines = [`⚠️ Warned ${plural(result.warned, 'creator')}. They have ${settings.inactivity_grace_days} days to reply before being auto-archived.`];
  if (result.dmFailed.length) lines.push(`DM couldn't be delivered (DMs closed), so they only got the tagged message: ${mentions(result.dmFailed)}`);
  if (result.unreachable.length) lines.push(`🚫 Couldn't reach at all (no thread, DMs closed) — no countdown started: ${mentions(result.unreachable)}`);
  await interaction.editReply({ content: lines.join('\n'), embeds: [], components: [] });
}

// --- Archive ---

async function startArchive(interaction) {
  await interaction.deferReply({ ephemeral: true });
  if (!isMod(interaction)) return interaction.editReply({ content: MODS_ONLY });

  const inactive = await inactivity.listInactiveCreators(interaction.guildId);
  if (inactive.length === 0) return interaction.editReply({ content: noInactiveMessage() });

  const embed = new EmbedBuilder()
    .setTitle(`📦 Archive ${plural(inactive.length, 'inactive creator')}`)
    .setDescription(listBlock(inactive))
    .setFooter({ text: 'They lose the Creator role and their space and directory post are archived. Everything is kept and they can reactivate from My Settings. Each gets a DM.' })
    .setColor(0xE0245E);
  await interaction.editReply({ embeds: [embed], components: [confirmRow('modpanel_inactarchive_go', `Archive ${inactive.length}`, ButtonStyle.Danger)] });
}

async function confirmArchive(interaction) {
  await interaction.deferUpdate();
  if (!isMod(interaction)) return interaction.editReply({ content: MODS_ONLY, embeds: [], components: [] });

  const inactive = await inactivity.listInactiveCreators(interaction.guildId);
  if (inactive.length === 0) return interaction.editReply({ content: noInactiveMessage(), embeds: [], components: [] });

  const result = await inactivity.archiveInactive(interaction.guild, inactive);
  const lines = [`📦 Archived ${plural(result.archived, 'creator')}.`];
  if (result.dmFailed.length) lines.push(`DM couldn't be delivered (DMs closed): ${mentions(result.dmFailed)}`);
  await interaction.editReply({ content: lines.join('\n'), embeds: [], components: [] });
}

async function cancel(interaction) {
  await interaction.update({ content: 'Cancelled — nothing changed.', embeds: [], components: [] });
}

module.exports = { startWarn, confirmWarn, startArchive, confirmArchive, cancel };
