const { PermissionFlagsBits } = require('discord.js');
const config = require('../config');

// The mod panel and settings panel are reachable by anyone who can see the channel
// they're posted in, so actions that touch many creators check this on every click.
function isMod(interaction) {
  return interaction.member.roles.cache.has(config.modRoleId) || interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild);
}

module.exports = { isMod };
