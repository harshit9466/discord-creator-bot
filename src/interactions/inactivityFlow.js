const { ActionRowBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, escapeMarkdown } = require('discord.js');
const config = require('../config');
const creatorRepo = require('../db/creatorRepository');
const { archiveCreator } = require('../services/creatorLifecycle');

// The Reply button sits on a message in the creator's own thread (which other
// people can open) and in their DM, so ownership and "is this warning still live"
// are checked on every click and again on submit.
function replyBlocker(interaction, creator) {
  if (!creator) return 'Creator profile not found.';
  if (interaction.user.id !== creator.discord_user_id) return "This notice isn't addressed to you.";
  if (creator.status !== 'ACTIVE' || !creator.inactivity_archive_at) return 'This notice is no longer active — nothing more to do here.';
  return null;
}

// One DB read before showModal, same constraint as postControls.showEditModal:
// showModal has to be the direct acknowledgment within Discord's 3-second window.
async function showReplyModal(interaction) {
  const creator = await creatorRepo.getCreatorById(Number(interaction.customId.split('_')[1])); // inactreply_<creatorId>
  const blocker = replyBlocker(interaction, creator);
  if (blocker) return interaction.reply({ content: blocker, ephemeral: true });

  const modal = new ModalBuilder().setCustomId(`inactmodal_${creator.id}`).setTitle('Inactivity reply');
  modal.addComponents(
    new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId('reason').setLabel('Reason for your inactivity')
        .setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(500),
    ),
    new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId('duration').setLabel('How long will you stay inactive?')
        .setPlaceholder('e.g. 2 weeks, until my exams end')
        .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(100),
    ),
  );
  await interaction.showModal(modal);
}

async function handleReplySubmit(interaction) {
  await interaction.deferUpdate(); // the modal came from a button, so this edits the notice itself
  const creator = await creatorRepo.getCreatorById(Number(interaction.customId.split('_')[1])); // inactmodal_<creatorId>
  const blocker = replyBlocker(interaction, creator);
  if (blocker) return interaction.followUp({ content: blocker, ephemeral: true });

  const reason = interaction.fields.getTextInputValue('reason').trim();
  const duration = interaction.fields.getTextInputValue('duration').trim();
  if (!reason || !duration) return interaction.followUp({ content: 'Both fields are required — tap Reply and try again.', ephemeral: true });

  await creatorRepo.recordInactivityReply(creator.id, reason, duration);

  // The notice may be inside the creator's own thread, and an archived thread can't
  // be edited — so it is rewritten first, archiving comes after.
  await interaction.editReply({
    content: `✅ Thanks — your reply is saved with the mods. Your creator account and space are now archived for: **${escapeMarkdown(duration)}**. `
      + `You can reactivate anytime from **My Settings** in <#${config.homeChannelId}>.`,
    components: [],
    allowedMentions: { parse: [] },
  });

  // In a DM there is no interaction.guild, so it comes from the creator row.
  const guild = interaction.guild || await interaction.client.guilds.fetch(creator.guild_id);
  await archiveCreator(guild, creator);
}

module.exports = { showReplyModal, handleReplySubmit };
