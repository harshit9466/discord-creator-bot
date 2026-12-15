const {
  EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const guildSettingsRepo = require('../db/guildSettingsRepository');
const inactivity = require('../services/inactivity');
const { isMod } = require('../utils/permissions');

const MODS_ONLY = 'Mods only.';

function buildPanel(settings) {
  const trackedMentions = guildSettingsRepo.trackedChannelIds(settings).map((id) => `<#${id}>`).join(', ') || '_none set_';
  const policyPreview = settings.creator_policy
    ? `${settings.creator_policy.slice(0, 200)}${settings.creator_policy.length > 200 ? '…' : ''}`
    : '_Not set_';

  const embed = new EmbedBuilder()
    .setTitle('⚙️ Creator Program Settings')
    .addFields(
      { name: 'Min tracked posts', value: `${settings.eligibility_min_posts}`, inline: true },
      { name: 'Min tenure', value: `${settings.eligibility_min_tenure_days} days`, inline: true },
      { name: 'Tracked channels', value: trackedMentions },
      { name: 'Inactive after', value: `${settings.inactivity_flag_days} days without a post`, inline: true },
      { name: 'Archive after warning', value: `${settings.inactivity_grace_days} days`, inline: true },
      { name: 'Auto-warn', value: settings.inactivity_auto_warn ? '🔔 On' : '🔕 Off', inline: true },
      { name: 'Policy (preview)', value: policyPreview },
    )
    .setColor(0xE91E8C);

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('modsettings_edit_eligibility').setLabel('Edit Eligibility').setEmoji('✏️').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('modsettings_edit_policy').setLabel('Edit Policy').setEmoji('📄').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('modsettings_view_policy').setLabel('View Full Policy').setEmoji('👁️').setStyle(ButtonStyle.Secondary),
  );
  const inactivityRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('modsettings_edit_flagdays').setLabel('Inactive After').setEmoji('⏱️').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('modsettings_edit_grace').setLabel('Archive After Warn').setEmoji('📦').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('modsettings_toggle_autowarn')
      .setLabel(`Auto-Warn: ${settings.inactivity_auto_warn ? 'ON' : 'OFF'}`)
      .setEmoji(settings.inactivity_auto_warn ? '🔔' : '🔕')
      .setStyle(settings.inactivity_auto_warn ? ButtonStyle.Success : ButtonStyle.Secondary),
  );

  return { embeds: [embed], components: [row, inactivityRow] };
}

async function postPanel(interaction) {
  await interaction.deferReply({ ephemeral: true });
  const settings = await guildSettingsRepo.getSettings(interaction.guildId);
  await interaction.editReply(buildPanel(settings));
}

async function viewFullPolicy(interaction) {
  const settings = await guildSettingsRepo.getSettings(interaction.guildId);
  const embed = new EmbedBuilder()
    .setTitle('📄 Creator Policy (full text)')
    .setDescription(settings.creator_policy || '_Not set_')
    .setColor(0xE91E8C);
  await interaction.reply({ embeds: [embed], ephemeral: true });
}

async function showEligibilityModal(interaction) {
  const settings = await guildSettingsRepo.getSettings(interaction.guildId);
  const modal = new ModalBuilder().setCustomId('modsettings_eligibility_modal').setTitle('Edit Eligibility Rules');
  modal.addComponents(
    new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId('min_posts').setLabel('Minimum tracked posts')
        .setStyle(TextInputStyle.Short).setValue(`${settings.eligibility_min_posts}`).setRequired(true),
    ),
    new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId('min_tenure').setLabel('Minimum tenure (days)')
        .setStyle(TextInputStyle.Short).setValue(`${settings.eligibility_min_tenure_days}`).setRequired(true),
    ),
    new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId('channel_ids').setLabel('Tracked channel IDs (comma-separated)')
        .setStyle(TextInputStyle.Paragraph)
        .setValue(guildSettingsRepo.trackedChannelIds(settings).join(','))
        .setRequired(false),
    ),
  );
  await interaction.showModal(modal);
}

async function handleEligibilitySubmit(interaction) {
  await interaction.deferReply({ ephemeral: true });

  const minPostsRaw = interaction.fields.getTextInputValue('min_posts').trim();
  const minTenureRaw = interaction.fields.getTextInputValue('min_tenure').trim();
  const channelIdsRaw = interaction.fields.getTextInputValue('channel_ids').trim();

  const minPosts = Number(minPostsRaw);
  const minTenureDays = Number(minTenureRaw);
  if (!Number.isInteger(minPosts) || minPosts < 0 || !Number.isInteger(minTenureDays) || minTenureDays < 0) {
    return interaction.editReply({ content: `Both values need to be whole numbers ≥ 0 — got "${minPostsRaw}" and "${minTenureRaw}".` });
  }

  const trackedChannelIds = channelIdsRaw.split(',').map((s) => s.trim()).filter(Boolean);
  const badIds = trackedChannelIds.filter((id) => !/^\d{17,20}$/.test(id));
  if (badIds.length) {
    return interaction.editReply({ content: `These don't look like valid channel IDs: ${badIds.join(', ')}` });
  }

  const settings = await guildSettingsRepo.updateEligibility(
    interaction.guildId,
    { minPosts, minTenureDays, trackedChannelIds },
    interaction.user.id,
  );
  await interaction.editReply(buildPanel(settings));
}

async function showPolicyModal(interaction) {
  const settings = await guildSettingsRepo.getSettings(interaction.guildId);
  const modal = new ModalBuilder().setCustomId('modsettings_policy_modal').setTitle('Edit Creator Policy');
  const input = new TextInputBuilder()
    .setCustomId('policy')
    .setLabel('Policy text — shown to every applicant')
    .setStyle(TextInputStyle.Paragraph)
    .setMaxLength(4000)
    .setRequired(true)
    .setValue(settings.creator_policy || '');
  modal.addComponents(new ActionRowBuilder().addComponents(input));
  await interaction.showModal(modal);
}

async function handlePolicySubmit(interaction) {
  await interaction.deferReply({ ephemeral: true });
  const policy = interaction.fields.getTextInputValue('policy');
  const settings = await guildSettingsRepo.updatePolicy(interaction.guildId, policy, interaction.user.id);
  await interaction.editReply(buildPanel(settings));
}

// The two inactivity day-counts share one modal and one validator. Neither rewrites
// anything already sent: a warning stores its own deadline, and "inactive after" only
// decides who is flagged from now on.
async function showDaysModal(interaction, { customId, title, label, current }) {
  if (!isMod(interaction)) return interaction.reply({ content: MODS_ONLY, ephemeral: true });
  const modal = new ModalBuilder().setCustomId(customId).setTitle(title);
  modal.addComponents(new ActionRowBuilder().addComponents(
    new TextInputBuilder().setCustomId('days').setLabel(label)
      .setStyle(TextInputStyle.Short).setValue(`${current}`).setRequired(true),
  ));
  await interaction.showModal(modal);
}

async function submitDays(interaction, { name, max, save }) {
  await interaction.deferReply({ ephemeral: true });
  if (!isMod(interaction)) return interaction.editReply({ content: MODS_ONLY });
  const raw = interaction.fields.getTextInputValue('days').trim();
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > max) {
    return interaction.editReply({ content: `${name} needs to be a whole number of days from 1 to ${max} — got "${raw}".` });
  }
  await interaction.editReply(buildPanel(await save(days)));
}

async function showFlagDaysModal(interaction) {
  const settings = await guildSettingsRepo.getSettings(interaction.guildId);
  return showDaysModal(interaction, {
    customId: 'modsettings_flagdays_modal',
    title: 'Mark Creators Inactive',
    label: 'Days without a post before inactive',
    current: settings.inactivity_flag_days,
  });
}

async function handleFlagDaysSubmit(interaction) {
  return submitDays(interaction, {
    name: 'The inactive-after period',
    max: 365,
    save: (days) => guildSettingsRepo.updateInactivityFlagDays(interaction.guildId, days, interaction.user.id),
  });
}

async function showGraceModal(interaction) {
  const settings = await guildSettingsRepo.getSettings(interaction.guildId);
  return showDaysModal(interaction, {
    customId: 'modsettings_grace_modal',
    title: 'Archive After Warning',
    label: 'Days after the warning before archive',
    current: settings.inactivity_grace_days,
  });
}

async function handleGraceSubmit(interaction) {
  return submitDays(interaction, {
    name: 'The archive-after-warning period',
    max: 90,
    save: (days) => guildSettingsRepo.updateInactivityGraceDays(interaction.guildId, days, interaction.user.id),
  });
}

// Switching ON warns everyone who is already inactive (at most 10 an hour), so the
// reply says how many that is before the first hourly run picks them up.
async function toggleAutoWarn(interaction) {
  await interaction.deferUpdate();
  if (!isMod(interaction)) return interaction.followUp({ content: MODS_ONLY, ephemeral: true });

  const current = await guildSettingsRepo.getSettings(interaction.guildId);
  const settings = await guildSettingsRepo.setInactivityAutoWarn(interaction.guildId, !current.inactivity_auto_warn, interaction.user.id);
  const payload = buildPanel(settings);

  if (!settings.inactivity_auto_warn) {
    payload.content = '🔕 Auto-warn is OFF. Nobody is warned automatically; the Warn Inactive button on the Mod Panel still works.';
  } else {
    const waiting = (await inactivity.listInactiveCreators(interaction.guildId)).filter((creator) => !creator.inactivity_warned_at).length;
    payload.content = waiting
      ? `🔔 Auto-warn is ON. ${waiting} creator${waiting === 1 ? ' is' : 's are'} inactive right now and will be warned over the next few hours (10 per hour, oldest first).`
      : '🔔 Auto-warn is ON. Nobody is inactive right now — creators are warned as they cross the limit.';
  }
  await interaction.editReply(payload);
}

module.exports = {
  postPanel, viewFullPolicy, showEligibilityModal, handleEligibilitySubmit, showPolicyModal, handlePolicySubmit,
  showFlagDaysModal, handleFlagDaysSubmit, showGraceModal, handleGraceSubmit, toggleAutoWarn,
};
