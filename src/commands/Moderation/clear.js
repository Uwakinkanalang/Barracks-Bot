import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import { logEvent } from '../../utils/moderation.js';
import { logger } from '../../utils/logger.js';

const BULK_DELETE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const PAGE_SIZE = 100;
const MAX_SCAN_PAGES = 100;
const CLEAR_ACCESS_ROLE_IDS = new Set([
  '1557784202844446750', // SysOps
  '1466364437622423694', // Black Knights
]);

function isSupportedChannel(channel) {
  return Boolean(
    channel
    && [ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildAnnouncement].includes(channel.type)
    && channel.messages
    && typeof channel.messages.fetch === 'function'
  );
}

async function deleteMessages(channel, action, amount, memberId) {
  const cutoff = Date.now() - BULK_DELETE_MAX_AGE_MS;
  let deletedCount = 0;

  if (action === 'amount') {
    const fetched = await channel.messages.fetch({ limit: amount });
    const eligible = fetched.filter((message) => message.createdTimestamp >= cutoff);
    if (eligible.size === 1) {
      await eligible.first().delete();
      return 1;
    }
    if (eligible.size > 1) {
      const deleted = await channel.bulkDelete(eligible, true);
      return deleted.size;
    }
    return 0;
  }

  let before;
  for (let page = 0; page < MAX_SCAN_PAGES; page += 1) {
    const batch = await channel.messages.fetch({
      limit: PAGE_SIZE,
      ...(before ? { before } : {}),
    });

    if (!batch.size) break;

    const oldest = batch.last();
    const eligible = batch.filter((message) => (
      message.createdTimestamp >= cutoff
      && (action !== 'user' || message.author.id === memberId)
    ));

    if (eligible.size === 1) {
      await eligible.first().delete();
      deletedCount += 1;
    } else if (eligible.size > 1) {
      const deleted = await channel.bulkDelete(eligible, true);
      deletedCount += deleted.size;
    }

    if (!oldest || oldest.createdTimestamp < cutoff || batch.size < PAGE_SIZE) break;
    before = oldest.id;
  }

  return deletedCount;
}

export default {
  data: new SlashCommandBuilder()
    .setName('clear')
    .setDescription('Clear messages from a selected text or voice-channel chat')
    .addChannelOption((option) => option
      .setName('channel')
      .setDescription('Choose the text channel or voice-channel chat')
      .addChannelTypes(ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildAnnouncement)
      .setRequired(true))
    .addStringOption((option) => option
      .setName('action')
      .setDescription('Choose what to clear')
      .addChoices(
        { name: 'Amount (1–100 messages)', value: 'amount' },
        { name: 'All eligible messages (up to 14 days old)', value: 'all' },
        { name: 'Messages from a member (up to 14 days old)', value: 'user' },
      )
      .setRequired(true))
    .addIntegerOption((option) => option
      .setName('amount')
      .setDescription('Number of recent messages to clear (1–100)')
      .setMinValue(1)
      .setMaxValue(100)
      .setRequired(false))
    .addUserOption((option) => option
      .setName('member')
      .setDescription('Member whose messages should be cleared')
      .setRequired(false))
    .setDefaultMemberPermissions(null),

  category: 'Moderation',
  abuseProtection: { maxAttempts: 3, windowMs: 60_000 },

  async execute(interaction, config, client) {
    const channel = interaction.options.getChannel('channel');
    const action = interaction.options.getString('action');
    const amount = interaction.options.getInteger('amount');
    const member = interaction.options.getUser('member');

    if (!interaction.inGuild()) {
      return interaction.reply({
        content: 'This command can only be used inside a server.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const guildMember = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
    const memberRoles = guildMember?.roles?.cache;
    const hasApprovedRole = memberRoles
      ? [...CLEAR_ACCESS_ROLE_IDS].some((roleId) => memberRoles.has(roleId))
      : false;
    const hasNativePermission = interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)
      || interaction.memberPermissions?.has(PermissionFlagsBits.Administrator);

    if (!hasApprovedRole && !hasNativePermission && interaction.guild.ownerId !== interaction.user.id) {
      return interaction.reply({
        content: 'You need the **SysOps** or **Black Knights** role, or the **Manage Messages** permission, to use this command.',
        flags: MessageFlags.Ephemeral,
      });
    }

    if (!isSupportedChannel(channel)) {
      return interaction.reply({
        content: 'Please select a supported text channel or voice-channel chat.',
        flags: MessageFlags.Ephemeral,
      });
    }

    if (action === 'amount' && !amount) {
      return interaction.reply({
        content: 'Please provide an amount between 1 and 100.',
        flags: MessageFlags.Ephemeral,
      });
    }

    if (action === 'user' && !member) {
      return interaction.reply({
        content: 'Please select a member whose messages should be cleared.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const botMember = interaction.guild.members.me;
    const botPermissions = channel.permissionsFor(botMember);
    if (!botPermissions?.has(PermissionFlagsBits.ViewChannel)
      || !botPermissions.has(PermissionFlagsBits.ReadMessageHistory)
      || !botPermissions.has(PermissionFlagsBits.ManageMessages)) {
      return interaction.reply({
        content: `I need **View Channel**, **Read Message History**, and **Manage Messages** in ${channel}.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    const description = action === 'amount'
      ? `Delete up to **${amount}** recent messages in ${channel}?`
      : action === 'user'
        ? `Delete eligible messages from **${member.tag}** in ${channel}? Messages older than 14 days cannot be bulk-deleted.`
        : `Delete all eligible messages in ${channel}? Messages older than 14 days cannot be bulk-deleted.`;

    const confirmId = `clear:confirm:${channel.id}:${action}:${amount ?? 0}:${member?.id ?? 'none'}:${interaction.user.id}`;
    const cancelId = `clear:cancel:${interaction.user.id}`;
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(confirmId).setLabel('Confirm Clear').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(cancelId).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
    );

    await interaction.reply({
      content: `**BARRACKS CHAT CLEAR**\\n${description}\\n\\nThis action cannot be undone. Please confirm within 30 seconds.`,
      components: [row],
      flags: MessageFlags.Ephemeral,
    });
  },
};


export async function handleClearButton(interaction, client) {
  const parts = interaction.customId.split(':');
  const actionType = parts[1];

  if (actionType === 'cancel') {
    if (interaction.user.id !== parts[2]) {
      await interaction.reply({ content: 'Only the moderator who started this clear action can cancel it.', flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.update({ content: 'Chat clearing cancelled. No messages were deleted.', components: [] });
    return;
  }

  if (actionType !== 'confirm') return;
  const [, , channelId, action, rawAmount, memberId, ownerId] = parts;
  if (interaction.user.id !== ownerId) {
    await interaction.reply({ content: 'Only the moderator who started this clear action can confirm it.', flags: MessageFlags.Ephemeral });
    return;
  }

  // Acknowledge the button immediately; message deletion can take longer than Discord's 3-second window.
  await interaction.deferUpdate();

  try {
    if (!interaction.inGuild()) {
      await interaction.editReply({ content: 'This action can only be used inside a server.', components: [] });
      return;
    }

    const guildMember = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
    const hasApprovedRole = Boolean(guildMember?.roles?.cache
      && [...CLEAR_ACCESS_ROLE_IDS].some((roleId) => guildMember.roles.cache.has(roleId)));
    const hasNativePermission = interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)
      || interaction.memberPermissions?.has(PermissionFlagsBits.Administrator);
    if (!hasApprovedRole && !hasNativePermission && interaction.guild.ownerId !== interaction.user.id) {
      await interaction.editReply({ content: 'Your permission to clear messages could not be verified. No messages were deleted.', components: [] });
      return;
    }

    const channel = await interaction.guild.channels.fetch(channelId).catch(() => null);
    if (!isSupportedChannel(channel)) {
      await interaction.editReply({ content: 'The selected channel is unavailable or is not a supported chat channel.', components: [] });
      return;
    }

    const botPermissions = channel.permissionsFor(interaction.guild.members.me);
    if (!botPermissions?.has(PermissionFlagsBits.ViewChannel)
      || !botPermissions.has(PermissionFlagsBits.ReadMessageHistory)
      || !botPermissions.has(PermissionFlagsBits.ManageMessages)) {
      await interaction.editReply({ content: `I need **View Channel**, **Read Message History**, and **Manage Messages** in ${channel}. No messages were deleted.`, components: [] });
      return;
    }

    await interaction.editReply({ content: `Clearing messages in ${channel}…`, components: [] });
    const amount = Number(rawAmount) || null;
    const targetMemberId = memberId === 'none' ? null : memberId;
    const deletedCount = await deleteMessages(channel, action, amount, targetMemberId);

    await logEvent({
      client,
      guild: interaction.guild,
      event: {
        action: 'Messages Cleared',
        target: `${channel} (${deletedCount} messages)`,
        executor: `${interaction.user.tag} (${interaction.user.id})`,
        reason: `/clear action=${action}; deleted=${deletedCount}`,
        metadata: {
          channelId: channel.id,
          messageCount: deletedCount,
          clearAction: action,
          requestedAmount: amount,
          targetMemberId,
          moderatorId: interaction.user.id,
        },
      },
    });

    await interaction.editReply({
      content: `<:barracks:1573225271983738930> **Chat Cleared**\\nDeleted **${deletedCount}** eligible message(s) in ${channel}.`,
      components: [],
    });
  } catch (error) {
    logger.error('Clear button action failed:', error);
    await interaction.editReply({
      content: 'I could not finish clearing messages. Check the bot permissions and logs, then try again.',
      components: [],
    }).catch(() => {});
  }
}
