import { SlashCommandBuilder, ChannelType, PermissionFlagsBits, MessageFlags } from 'discord.js';
import { postClanVoicePanel } from '../../services/clanVoiceControlService.js';

export default {
  data: new SlashCommandBuilder()
    .setName('clanvoice')
    .setDescription('Configure the Barracks clan voice channel control panel')
    .addSubcommand(subcommand => subcommand
      .setName('config')
      .setDescription('Post the Clan Voice Control Panel')
      .addChannelOption(option => option
        .setName('channel')
        .setDescription('Text channel where the public panel will be posted')
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(true)
      )
    ),
  category: 'Community',
  async execute(interaction) {
    if (!interaction.inGuild()) {
      return interaction.reply({ content: 'This command can only be used in a server.', ephemeral: true });
    }
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      return interaction.reply({ content: 'You need **Manage Server** permission to post the public Clan Voice Control Panel.', flags: MessageFlags.Ephemeral });
    }
    return postClanVoicePanel(interaction);
  }
};
