import { SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, PermissionFlagsBits, MessageFlags, ContainerBuilder, TextDisplayBuilder } from 'discord.js';

export default {
  data: new SlashCommandBuilder()
    .setName('clanmember')
    .setDescription('Post the Barracks Clan Member Panel')
    .addSubcommand(subcommand =>
      subcommand
        .setName('panel')
        .setDescription('Post the panel for approved clan members')
        .addChannelOption(option =>
          option
            .setName('channel')
            .setDescription('Channel where the Member Panel will be posted')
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
      return interaction.reply({ content: 'Unknown Clan Member Panel action.', flags: MessageFlags.Ephemeral });
    }

    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      return interaction.reply({ content: 'You need the **Manage Server** permission to post the Clan Member Panel.', flags: MessageFlags.Ephemeral });
    }

    const channel = interaction.options.getChannel('channel', true);
    if (!channel.isTextBased() || !channel.send) {
      return interaction.reply({ content: 'Choose a text channel where the bot can send messages.', flags: MessageFlags.Ephemeral });
    }

    const panel = new ContainerBuilder()
      .setAccentColor(0xD4A017)
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent('# 🛡️ BARRACKS • CLAN MEMBER PANEL'),
        new TextDisplayBuilder().setContent('Your squad information hub. Members of an approved clan can check their clan details, roster, rules, or leave their clan.'),
        new TextDisplayBuilder().setContent('🏰 **Clan Details** — View your clan information.\\n👥 **Clan Members** — See who is in your squad.\\n📜 **Clan Rules** — Review the rules of your squad.')
      )
      .addActionRowComponents(
        new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('clan:member:details').setLabel('Clan Details').setEmoji('🏰').setStyle(ButtonStyle.Primary),
          new ButtonBuilder().setCustomId('clan:member:members').setLabel('Members').setEmoji('👥').setStyle(ButtonStyle.Primary),
          new ButtonBuilder().setCustomId('clan:member:rules').setLabel('Clan Rules').setEmoji('📜').setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId('clan:leave:open').setLabel('Leave Clan').setEmoji('🚪').setStyle(ButtonStyle.Danger)
        )
      );

    await channel.send({ components: [panel], flags: MessageFlags.IsComponentsV2 });
    return interaction.reply({
      content: `✅ Clan Member Panel posted in <#${channel.id}>. Any member of an approved clan can use it.`,
      flags: MessageFlags.Ephemeral
    });
  }
};
