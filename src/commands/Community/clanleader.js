import { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, PermissionFlagsBits, MessageFlags, ContainerBuilder, TextDisplayBuilder } from 'discord.js';

export default {
  data: new SlashCommandBuilder()
    .setName('clanleader')
    .setDescription('Post and manage the Barracks Clan Leader Panel')
    .addSubcommand(subcommand =>
      subcommand
        .setName('panel')
        .setDescription('Post the Clan Leader and Vice Leader management panel')
        .addChannelOption(option =>
          option
            .setName('channel')
            .setDescription('Channel where the Leader Panel will be posted')
            .addChannelTypes(ChannelType.GuildText)
            .setRequired(true)
        )
    ),

  category: 'Community',

  async execute(interaction) {
    if (!interaction.inGuild()) {
      return interaction.reply({ content: 'This command can only be used in a server.', flags: MessageFlags.Ephemeral });
    }

    if (interaction.options.getSubcommand() !== 'panel') {
      return interaction.reply({ content: 'Unknown Clan Leader Panel action.', flags: MessageFlags.Ephemeral });
    }

    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      return interaction.reply({ content: 'You need the **Manage Server** permission to post the Clan Leader Panel.', flags: MessageFlags.Ephemeral });
    }

    const channel = interaction.options.getChannel('channel', true);
    if (!channel.isTextBased() || !channel.send) {
      return interaction.reply({ content: 'Choose a text channel where the bot can send messages.', flags: MessageFlags.Ephemeral });
    }

    const panelContent = [
      new TextDisplayBuilder().setContent('# CLAN LEADER PANEL'),
      new TextDisplayBuilder().setContent('Your command post for managing an approved clan.\nThe Clan Leader and Vice Clan Leader can manage members and requests.\nOnly the current Clan Leader can transfer leadership.')
    ];
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('clan:leader:members').setLabel('Members').setEmoji('👥').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('clan:leader:requests').setLabel('Requests').setEmoji('📨').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('clan:leader:settings').setLabel('Details').setEmoji('⚙️').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('clan:leader:kickmember').setLabel('Remove Member').setEmoji('➖').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId('clan:leader:transfer').setLabel('Transfer Leadership').setEmoji('👑').setStyle(ButtonStyle.Success)
    );
    const panel = new ContainerBuilder().setAccentColor(0xD4A017).addTextDisplayComponents(...panelContent).addActionRowComponents(row);

    await channel.send({ components: [panel], flags: MessageFlags.IsComponentsV2 });
    return interaction.reply({
      content: `✅ Clan Leader Panel posted in <#${channel.id}>. Only the approved clan's Leader and Vice Leader can use it.`,
      flags: MessageFlags.Ephemeral
    });
  }
};
