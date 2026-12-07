import { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, PermissionFlagsBits, MessageFlags } from 'discord.js';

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

    const panelEmbed = new EmbedBuilder()
      .setColor(0xD4A017)
      .setTitle('👑 BARRACKS • CLAN LEADER PANEL V2')
      .setDescription('Your command post for managing an approved clan. The Clan Leader and Vice Clan Leader can manage members and requests; only the current Clan Leader can transfer leadership.')
      .addFields(
        { name: '👥 Members', value: 'View your clan roster.', inline: true },
        { name: '📨 Requests', value: 'Review pending applications.', inline: true },
        { name: '⚙️ Clan Details', value: 'View clan information and rules.', inline: true },
        { name: '👑 Leadership', value: 'Transfer leadership to a regular clan member.', inline: true },
        { name: '➖ Member Management', value: 'Remove a regular clan member.', inline: true }
      )
      .setFooter({ text: 'Barracks • Clan Leadership V2' });

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('clan:leader:members').setLabel('Members').setEmoji('👥').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('clan:leader:requests').setLabel('Requests').setEmoji('📨').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('clan:leader:settings').setLabel('Details').setEmoji('⚙️').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('clan:leader:kickmember').setLabel('Remove Member').setEmoji('➖').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId('clan:leader:transfer').setLabel('Transfer Leadership').setEmoji('👑').setStyle(ButtonStyle.Success)
    );

    await channel.send({ embeds: [panelEmbed], components: [row] });
    return interaction.reply({
      content: `✅ Clan Leader Panel V2 posted in <#${channel.id}>. Only the approved clan's Leader and Vice Leader can use it.`,
      flags: MessageFlags.Ephemeral
    });
  }
};
