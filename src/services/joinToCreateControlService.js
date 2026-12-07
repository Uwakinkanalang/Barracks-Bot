import {
  ActionRowBuilder, EmbedBuilder, StringSelectMenuBuilder, MentionableSelectMenuBuilder, UserSelectMenuBuilder, ModalBuilder,
  TextInputBuilder, TextInputStyle, PermissionFlagsBits, Routes, ChannelType,
  ButtonBuilder, ButtonStyle, ContainerBuilder, TextDisplayBuilder, SeparatorBuilder,
  SeparatorSpacingSize, MessageFlags, SectionBuilder, ThumbnailBuilder
} from 'discord.js';

const PREFIX = 'jtcctl';

const VOICE_STATUS_ALLOWED_ROLE_IDS = new Set([
  '1325060414752428136', // Server Booster
  '1353727024392472240', // VIP
  '1467462740024098983' // 🔫 Major
]);

function canSetVoiceStatus(member) {
  return member?.roles?.cache?.some(role => VOICE_STATUS_ALLOWED_ROLE_IDS.has(role.id)) ?? false;
}

const TEXT_CHANNEL_ALLOWED_ROLE_IDS = new Set([
  '1325060414752428136', // Server Booster
  '1353727024392472240'  // VIP
]);

function canCreateLinkedTextChannel(member) {
  return member?.roles?.cache?.some(role => TEXT_CHANNEL_ALLOWED_ROLE_IDS.has(role.id)) ?? false;
}

function panelPayload(channel, notice = null, shared = false) {
  const controlChannelId = shared ? 'shared' : channel.id;
  const settings = new StringSelectMenuBuilder()
    .setCustomId(`${PREFIX}:select:settings:${controlChannelId}`)
    .setPlaceholder('⚙️ Change channel settings')
    .addOptions(
      { label: 'Change Name', value: 'name', emoji: '✏️' },
      { label: 'Change User Limit', value: 'limit', emoji: '👥' },
      { label: 'Set Channel Status', value: 'status', emoji: '💬' },
      { label: 'Set Game', value: 'game', emoji: '🎮' },
      { label: 'Toggle LFM', value: 'lfm', emoji: '🔎' },
      { label: 'Change Bitrate', value: 'bitrate', emoji: '📶' },
      { label: 'Change Region', value: 'region', emoji: '🌐' },
      { label: 'Create Text Channel', value: 'text', emoji: '💬' },
      { label: 'Toggle NSFW', value: 'nsfw', emoji: '🔞' },
      { label: 'Claim Ownership', value: 'claim', emoji: '🙋' }
    );
  const permissions = new StringSelectMenuBuilder()
    .setCustomId(`${PREFIX}:select:permissions:${controlChannelId}`)
    .setPlaceholder('🔐 Change channel permissions')
    .addOptions(
      { label: 'Lock Channel', value: 'lock', emoji: '🔒' },
      { label: 'Unlock Channel', value: 'unlock', emoji: '🔓' },
      { label: 'Permit Member', value: 'permit', emoji: '✅' },
      { label: 'Reject Member', value: 'reject', emoji: '⛔' },
      { label: 'Invite Member', value: 'invite', emoji: '✉️' },
      { label: 'Ghost Channel', value: 'ghost', emoji: '👻' },
      { label: 'Unghost Channel', value: 'unghost', emoji: '👁️' },
      { label: 'Transfer Ownership', value: 'transfer', emoji: '👑' }
    );

  const container = new ContainerBuilder()
    .setAccentColor(0x3A7D44)
    .addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent('## **Barracks Temporary Channel Controls**\nControl your channel using the menus below\n\n• Use the dropdowns to manage settings and permissions')
        )
        .setThumbnailAccessory(
          new ThumbnailBuilder().setURL('https://cdn.discordapp.com/attachments/1572883657440366673/1579547980296487063/Chibi_BARRACKS_Soldier_Salute_1.png?ex=6b183c31&is=6b16eab1&hm=fe13afb7f6d21455b5942a36a1a4a755e4277fec125f79761bf0f9ad68ecae22')
        )
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Large)
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent('### Channel Settings')
    )
    .addActionRowComponents(new ActionRowBuilder().addComponents(settings))
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Large)
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent('### Channel Permissions')
    )
    .addActionRowComponents(new ActionRowBuilder().addComponents(permissions))
;

  if (notice) {
    container.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small));
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(notice));
  }

  return { components: [container], flags: MessageFlags.IsComponentsV2 };
}

async function returnToControlPanel(interaction, channel, notice, shared = false) {
  if (shared) {
    const content = notice || '✅ Setting updated.';
    if (interaction.isModalSubmit?.()) await interaction.reply({ content, ephemeral: true, allowedMentions: { parse: [] } });
    else { await interaction.deferUpdate(); await interaction.followUp({ content, ephemeral: true, allowedMentions: { parse: [] } }); }
    return;
  }
  // Reset the select menus to their placeholders on the existing panel.
  // Then send the confirmation separately as an ephemeral follow-up.
  const payload = { ...panelPayload(channel), allowedMentions: { parse: [] } };
  if (interaction.isModalSubmit?.()) {
    await interaction.deferUpdate();
    if (interaction.message) {
      await interaction.message.edit(payload);
    }
    await interaction.followUp({
      content: notice || '✅ Setting updated.',
      ephemeral: true,
      allowedMentions: { parse: [] }
    });
    return;
  }
  await interaction.update(payload);
  await interaction.followUp({
    content: notice || '✅ Setting updated.',
    ephemeral: true,
    allowedMentions: { parse: [] }
  });
}

async function getOwnedChannel(interaction, channelId, allowClaim = false) {
  if (!interaction.guild || !channelId) return { error: 'This control can only be used inside a server.' };
  const channel = await interaction.guild.channels.fetch(channelId).catch(() => null);
  if (!channel || !channel.isVoiceBased()) return { error: 'This temporary voice channel no longer exists.' };
  const config = await interaction.client.db.get(`guild:${interaction.guildId}:jointocreate`, {});
  const info = config?.temporaryChannels?.[channelId];
  if (!info) return { error: 'This is not an active Join-to-Create temporary channel.' };
  const isStaff = interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels);
  if (info.ownerId !== interaction.user.id && !isStaff && !allowClaim) return { error: 'Only this voice channel’s owner can use these controls.' };
  return { channel, config, info };
}

async function resolveControlChannel(interaction, encodedChannelId, allowClaim = false, shared = false) {
  const voiceChannelId = interaction.member?.voice?.channelId;
  const channelId = shared ? voiceChannelId : encodedChannelId;
  if (shared && !voiceChannelId) return { error: 'Join your temporary voice channel before using this shared control panel.' };
  if (shared && encodedChannelId !== 'shared' && encodedChannelId !== voiceChannelId) {
    return { error: 'You changed voice channels. Reopen the shared panel while connected to the channel you want to manage.' };
  }
  return getOwnedChannel(interaction, channelId, allowClaim);
}

function targetId(raw) {
  return String(raw || '').trim().match(/^(?:<@!?)?(\d{17,20})>?$/)?.[1] || null;
}

function makeModal(channelId, action, shared = false) {
  const labels = {
    name: ['Change Channel Name', 'Enter the new channel name', 'New name', 100],
    limit: ['Change User Limit', 'Enter a number from 0 to 99 (0 = unlimited)', '0-99', 2],
    status: ['Set Channel Status', 'Enter a short status for this voice channel', 'Status', 500],
    game: ['Set Game', 'Enter game name for channel name', 'Game name', 40],
    bitrate: ['Change Voice Bitrate', 'Enter bitrate in kbps (8-384)', '64', 3],
    region: ['Change Voice Region', 'Enter auto or a Discord voice region ID', 'auto', 32],
    permit: ['Permit Member', 'Enter a member mention or Discord ID', '@member or ID', 30],
    reject: ['Reject Member', 'Enter a member mention or Discord ID', '@member or ID', 30],
    invite: ['Invite Member', 'Enter a member mention or Discord ID', '@member or ID', 30],
    transfer: ['Transfer Ownership', 'Enter the new owner mention or Discord ID', '@member or ID', 30]
  };
  const [title, label, placeholder, maxLength] = labels[action];
  const modal = new ModalBuilder().setCustomId(`${PREFIX}:modal:${action}:${channelId}${shared ? ':shared' : ''}`).setTitle(title);
  const input = new TextInputBuilder().setCustomId('value').setLabel(label).setPlaceholder(placeholder)
    .setStyle(TextInputStyle.Short).setRequired(action !== 'game').setMaxLength(maxLength);
  if (action === 'game') input.setPlaceholder('Enter a game name, or leave blank to remove it');
  modal.addComponents(new ActionRowBuilder().addComponents(input));
  return modal;
}

function makeLfmModal(channelId, shared = false) {
  const modal = new ModalBuilder()
    .setCustomId(`${PREFIX}:modal:lfm:${channelId}${shared ? ':shared' : ''}`)
    .setTitle('Create Looking for Members Post');
  const game = new TextInputBuilder().setCustomId('game').setLabel('Looking For?').setPlaceholder('What are you looking for?')
    .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(50);
  const players = new TextInputBuilder().setCustomId('players').setLabel('Total players (including you)')
    .setPlaceholder('2-10').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(2);
  const duration = new TextInputBuilder().setCustomId('duration').setLabel('Duration in hours (1-4)')
    .setPlaceholder('2').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(1).setValue('2');
  modal.addComponents(
    new ActionRowBuilder().addComponents(game),
    new ActionRowBuilder().addComponents(players),
    new ActionRowBuilder().addComponents(duration)
  );
  return modal;
}

function buildLfmEmbed(record) {
  const spotsLeft = Math.max(0, record.partySize - record.members.length);
  const roster = record.members.map((userId, index) =>
    `${index + 1}. <@${userId}>${userId === record.hostId ? ' 👑' : ''}`
  );
  return new EmbedBuilder()
    .setColor(0x5865F2)
    .setTitle(`🎮 Looking for: ${record.game}`)
    .setDescription(`<@${record.hostId}> is looking for ${record.partySize - 1} player${record.partySize - 1 === 1 ? '' : 's'}!`)
    .addFields({ name: `Party (${record.members.length}/${record.partySize}) — ${spotsLeft} places left`, value: roster.join('\n') })
    .setFooter({ text: spotsLeft === 0 ? 'Party full • Barracks-Bot' : `Expires <t:${Math.floor(record.expiresAt / 1000)}:R> • Join to enter the host's voice channel` })
    .setTimestamp(new Date(record.createdAt));
}

function buildLfmButtons(disabled = false) {
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('lfg:join').setLabel('Join').setEmoji('🎮').setStyle(ButtonStyle.Success).setDisabled(disabled),
    new ButtonBuilder().setCustomId('lfg:leave').setLabel('Leave').setStyle(ButtonStyle.Secondary).setDisabled(disabled)
  )];
}

async function closeLfmPost(client, guildId, info) {
  if (!info.lfmMessageId) return false;
  const key = `guild:${guildId}:lfg:${info.lfmMessageId}`;
  const record = await client.db.get(key, null);
  const target = await client.channels.fetch('1571156879323697204').catch(() => null);
  const post = await target?.messages?.fetch(info.lfmMessageId).catch(() => null);
  if (post) {
    const embed = post.embeds[0]
      ? EmbedBuilder.from(post.embeds[0]).setColor(0x747F8D).setFooter({ text: 'The party host closed this LFG post.' })
      : new EmbedBuilder().setColor(0x747F8D).setTitle('🔕 LFG Closed');
    await post.edit({ embeds: [embed], components: [] }).catch(() => {});
  }
  await client.db.delete?.(key);
  return Boolean(record || post);
}

export async function postTemporaryVoiceControlPanel(client, channel) {
  const payload = panelPayload(channel);
  // Voice-channel text chat messages are sent through the channel messages REST endpoint.
  return client.rest.post(Routes.channelMessages(channel.id), { body: {
    flags: MessageFlags.IsComponentsV2,
    components: payload.components.map(component => component.toJSON()),
    allowed_mentions: { parse: [] }
  }});
}

export async function showMemberControlPanel(interaction) {
  const targetChannel = interaction.options.getChannel('channel');
  if (!targetChannel || ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(targetChannel.type)) {
    await interaction.reply({ content: 'Please select a server text channel for the shared control panel.', ephemeral: true });
    return;
  }

  try {
    await targetChannel.send({
      ...panelPayload(null, null, true),
      allowedMentions: { parse: [] }
    });
    await interaction.reply({
      content: `✅ Join-to-Create shared control panel posted in <#${targetChannel.id}>.`,
      ephemeral: true,
      allowedMentions: { parse: [] }
    });
  } catch (error) {
    await interaction.reply({
      content: `I couldn't post the control panel in <#${targetChannel.id}>. Please check that I have **View Channel** and **Send Messages** permissions there.`,
      ephemeral: true,
      allowedMentions: { parse: [] }
    });
  }
}

export async function handleVoiceControlSelect(interaction) {
  const [, , , encodedChannelId] = interaction.customId.split(':');
  const shared = encodedChannelId === 'shared';
  const action = interaction.values?.[0];
  const result = await resolveControlChannel(interaction, encodedChannelId, action === 'claim', shared);
  const channelId = result.channel?.id || encodedChannelId;
  if (result.error) {
    await interaction.reply({ content: result.error, ephemeral: true });
    return;
  }
  const { channel } = result;
  const reply = async ({ content }) => returnToControlPanel(interaction, channel, content, shared);
  if (action === 'status' && !canSetVoiceStatus(interaction.member)) {
    await reply({ content: '🔒 Set Channel Status is available only to **Server Boosters**, **VIP**, or **🔫 Major**.', ephemeral: true });
    return;
  }
  if (['lock', 'unlock', 'ghost', 'unghost'].includes(action)) {
    const everyone = interaction.guild.id;
    if (action === 'lock') await channel.permissionOverwrites.edit(everyone, { Connect: false }, { reason: 'Temporary channel owner locked channel' });
    if (action === 'unlock') await channel.permissionOverwrites.edit(everyone, { Connect: true }, { reason: 'Temporary channel owner unlocked channel' });
    if (action === 'ghost') {
      await channel.permissionOverwrites.edit(everyone, { ViewChannel: false }, { reason: 'Temporary channel owner hid channel' });
      await channel.permissionOverwrites.edit(result.info.ownerId, { ViewChannel: true, Connect: true, Speak: true }, { reason: 'Keep temporary channel owner access while hidden' });
    }
    if (action === 'unghost') await channel.permissionOverwrites.edit(everyone, { ViewChannel: true }, { reason: 'Temporary channel owner made channel visible' });
    await reply({ content: `✅ ${({ lock: 'Channel locked.', unlock: 'Channel unlocked.', ghost: 'Channel hidden from @everyone.', unghost: 'Channel visible to @everyone.' })[action]}`, ephemeral: true });
    return;
  }
  if (action === 'claim') {
    if (interaction.member?.voice?.channelId !== channel.id) {
      await reply({ content: 'Join this temporary voice channel before claiming it.', ephemeral: true });
      return;
    }
    if (result.info.ownerId === interaction.user.id) {
      await reply({ content: 'You already own this channel.', ephemeral: true });
      return;
    }
    const currentOwner = await interaction.guild.members.fetch(result.info.ownerId).catch(() => null);
    if (currentOwner?.voice?.channelId === channel.id) {
      await reply({ content: 'The current owner is still in this voice channel. You can claim it after they leave.', ephemeral: true });
      return;
    }
    result.info.ownerId = interaction.user.id;
    await interaction.client.db.set(`guild:${interaction.guildId}:jointocreate`, result.config);
    await channel.permissionOverwrites.edit(interaction.user.id, { ViewChannel: true, Connect: true, Speak: true, MoveMembers: true });
    await reply({ content: '🙋 You are now the owner of this temporary voice channel.', ephemeral: true });
    return;
  }
  if (action === 'nsfw') {
    const nextNsfw = !channel.nsfw;
    try {
      await channel.edit({ nsfw: nextNsfw }, 'Temporary channel owner toggled NSFW');
      await saveOwnerPreference(interaction, result.config, { nsfw: nextNsfw });
      await reply({ content: `🔞 NSFW is now **${nextNsfw ? 'ON' : 'OFF'}**.`, ephemeral: true });
    } catch (error) {
      await reply({ content: `I couldn't change the NSFW setting: ${error.message}`, ephemeral: true });
    }
    return;
  }
  if (action === 'text') {
    if (!canCreateLinkedTextChannel(interaction.member)) {
      await reply({ content: '🔒 Creating a linked text channel is available only to **Server Boosters** and **VIP**.', ephemeral: true });
      return;
    }
    const existing = result.info.textChannelId
      ? await interaction.guild.channels.fetch(result.info.textChannelId).catch(() => null)
      : null;
    if (existing) {
      await reply({ content: `This voice channel already has a linked text channel: <#${existing.id}>.`, ephemeral: true });
      return;
    }
    try {
      const overwrites = channel.permissionOverwrites.cache.map(overwrite => {
        const canView = overwrite.allow.has(PermissionFlagsBits.ViewChannel);
        const deniesView = overwrite.deny.has(PermissionFlagsBits.ViewChannel);
        if (!canView && !deniesView) return null;
        return {
          id: overwrite.id,
          allow: canView ? [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.SendMessages] : [],
          deny: deniesView ? [PermissionFlagsBits.ViewChannel] : []
        };
      }).filter(Boolean);
      const textChannel = await interaction.guild.channels.create({
        name: `${channel.name}-chat`.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').slice(0, 100),
        type: ChannelType.GuildText,
        parent: channel.parentId || undefined,
        topic: `Temporary text chat for voice channel ${channel.id}. Deleted automatically when the voice channel closes.`,
        permissionOverwrites: overwrites
      });
      await textChannel.permissionOverwrites.edit(result.info.ownerId, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true });
      result.info.textChannelId = textChannel.id;
      await interaction.client.db.set(`guild:${interaction.guildId}:jointocreate`, result.config);
      await reply({ content: `💬 Linked text channel created: <#${textChannel.id}>. It will be deleted when the voice channel closes.`, ephemeral: true });
    } catch (error) {
      await reply({ content: `I couldn't create the linked text channel: ${error.message}`, ephemeral: true });
    }
    return;
  }
  if (action === 'lfm') {
    // The active LFG record is authoritative; channel names can be edited manually
    // and must not decide whether the LFM toggle is on or off.
    const messageId = result.info.lfmMessageId;
    const activeRecord = messageId
      ? await interaction.client.db.get(`guild:${interaction.guildId}:lfg:${messageId}`, null)
      : null;

    if (!messageId || !activeRecord) {
      // Clear stale state left by a deleted/expired LFG post.
      if (messageId) {
        delete result.info.lfmMessageId;
        await interaction.client.db.set(`guild:${interaction.guildId}:jointocreate`, result.config);
      }
      await interaction.showModal(makeLfmModal(channelId, shared));
      return;
    }

    const cleanName = channel.name.replace(/^\\[LFM\\]\\s*/i, '');
    await channel.setName(cleanName.slice(0, 100), 'Temporary channel LFM setting disabled');
    await closeLfmPost(interaction.client, interaction.guildId, result.info);
    delete result.info.lfmMessageId;
    await interaction.client.db.set(`guild:${interaction.guildId}:jointocreate`, result.config);
    await reply({
      content: '🔕 Looking for Members is now **OFF**. The LFG post has been closed.',
      ephemeral: true,
      allowedMentions: { parse: [] }
    });
    return;
  }
  if (action === 'permit') {
    if (shared) await interaction.deferUpdate(); else await interaction.update(panelPayload(channel));
    const targetSelect = new MentionableSelectMenuBuilder()
      .setCustomId(`${PREFIX}:target:permit:${channelId}${shared ? ':shared' : ''}`)
      .setPlaceholder('Choose a Server Member or Role')
      .setMinValues(1)
      .setMaxValues(1);
    await interaction.followUp({
      content: '✅ **Permit access**\nChoose a server member or role to allow them to view and join this temporary voice channel.',
      components: [new ActionRowBuilder().addComponents(targetSelect)],
      ephemeral: true
    });
    return;
  }
  if (['invite', 'reject'].includes(action)) {
    if (shared) await interaction.deferUpdate(); else await interaction.update(panelPayload(channel));
    const targetSelect = new MentionableSelectMenuBuilder()
      .setCustomId(`${PREFIX}:target:${action}:${channelId}${shared ? ':shared' : ''}`)
      .setPlaceholder('Choose a Server Member or Role')
      .setMinValues(1)
      .setMaxValues(1);
    const labels = {
      invite: 'Choose a server member or role to invite to this temporary voice channel.',
      reject: 'Choose a server member or role to block from joining this temporary voice channel.'
    };
    await interaction.followUp({
      content: labels[action],
      components: [new ActionRowBuilder().addComponents(targetSelect)],
      ephemeral: true
    });
    return;
  }
  if (action === 'transfer') {
    if (shared) await interaction.deferUpdate(); else await interaction.update(panelPayload(channel));
    const memberSelect = new UserSelectMenuBuilder()
      .setCustomId(`${PREFIX}:target:${action}:${channelId}${shared ? ':shared' : ''}`)
      .setPlaceholder('Choose a Server Member')
      .setMinValues(1)
      .setMaxValues(1);
    await interaction.followUp({
      content: 'Choose a Server Member to become the new channel owner.',
      components: [new ActionRowBuilder().addComponents(memberSelect)],
      ephemeral: true
    });
    return;
  }
  if (action === 'game') {
    const gamePrefix = channel.name.match(/^🎮\\s*[^|•]+\\s*[|•]\\s*/u);
    if (gamePrefix) {
      const cleanName = channel.name.slice(gamePrefix[0].length).trim();
      await channel.setName(cleanName || 'Voice Channel', 'Temporary channel game display removed');
      await reply({ content: '🎮 Set Game has been removed from your channel name.', ephemeral: true });
      return;
    }
  }
  if (['name', 'limit', 'status', 'game', 'bitrate', 'region', 'permit', 'reject', 'invite', 'transfer'].includes(action)) {
    await interaction.showModal(makeModal(channelId, action, shared));
    return;
  }
  await reply({ content: 'Unknown voice-channel control.', ephemeral: true });
}

export async function handleVoiceControlTargetSelect(interaction) {
  const [, , action, channelId, mode] = interaction.customId.split(':');
  const shared = mode === 'shared';
  if (!['permit', 'invite', 'reject', 'transfer'].includes(action)) return;
  const result = await resolveControlChannel(interaction, channelId, false, shared);
  if (result.error) {
    await interaction.update({ content: result.error, components: [] });
    return;
  }
  const { channel, config, info } = result;
  const targetId = interaction.values?.[0];
  if (!targetId) {
    await interaction.update({ content: 'No member was selected. Please reopen the channel controls and try again.', components: [] });
    return;
  }

  if (['permit', 'invite', 'reject'].includes(action)) {
    const role = await interaction.guild.roles.fetch(targetId).catch(() => null);
    if (role) {
      if (role.id === interaction.guild.id || role.managed) {
        await interaction.update({ content: 'That role cannot be selected. Choose a regular server role or member.', components: [] });
        return;
      }
      if (action === 'permit' || action === 'invite') {
        await channel.permissionOverwrites.edit(role.id, { ViewChannel: true, Connect: true }, {
          reason: action === 'permit' ? 'Temporary channel owner permitted a role' : 'Temporary channel owner invited a role'
        });
        const message = action === 'permit'
          ? `✅ The **${role.name}** role is now permitted to view and join **${channel.name}**.`
          : `✉️ The **${role.name}** role was given access to view and join **${channel.name}**.`;
        await interaction.update({ content: message, components: [], allowedMentions: { parse: [] } });
        return;
      }
      if (action === 'reject') {
        await channel.permissionOverwrites.edit(role.id, { Connect: false }, { reason: 'Temporary channel owner rejected a role' });
        await interaction.update({ content: `⛔ The **${role.name}** role is blocked from joining **${channel.name}**.`, components: [], allowedMentions: { parse: [] } });
        return;
      }
    }
  }

  const member = await interaction.guild.members.fetch(targetId).catch(() => null);
  if (!member || member.user.bot) {
    await interaction.update({ content: 'I could not find that human server member. Please choose a valid member.', components: [] });
    return;
  }

  if (action === 'permit') {
    await channel.permissionOverwrites.edit(member.id, { ViewChannel: true, Connect: true }, { reason: 'Temporary channel owner permitted a member' });
    await interaction.update({ content: `✅ <@${member.id}> is now permitted to view and join **${channel.name}**.`, components: [], allowedMentions: { parse: [] } });
    return;
  }
  if (action === 'invite') {
    await channel.permissionOverwrites.edit(member.id, { ViewChannel: true, Connect: true }, { reason: 'Temporary channel owner invited a member' });
    const inviteUrl = `https://discord.com/channels/${interaction.guildId}/${channel.id}`;
    const dmSent = await member.send({
      content: `You have been invited to join **${channel.name}** in **${interaction.guild.name}**.\nJoin here: ${inviteUrl}`
    }).then(() => true).catch(() => false);
    await interaction.update({
      content: dmSent
        ? `✉️ <@${member.id}> was given access and sent an invitation.`
        : `✉️ <@${member.id}> was given access, but I couldn't send them a DM.`,
      components: [], allowedMentions: { parse: [] }
    });
    return;
  }
  if (action === 'reject') {
    await channel.permissionOverwrites.edit(member.id, { Connect: false }, { reason: 'Temporary channel owner rejected a member' });
    await interaction.update({ content: `⛔ <@${member.id}> is blocked from joining **${channel.name}**.`, components: [], allowedMentions: { parse: [] } });
    return;
  }
  if (action === 'transfer') {
    if (info.ownerId !== interaction.user.id) {
      await interaction.update({ content: 'Only the current channel owner can transfer ownership.', components: [] });
      return;
    }
    if (member.id === interaction.user.id) {
      await interaction.update({ content: 'You are already the channel owner.', components: [] });
      return;
    }
    config.temporaryChannels[channel.id].ownerId = member.id;
    await interaction.client.db.set(`guild:${interaction.guildId}:jointocreate`, config);
    await channel.permissionOverwrites.edit(interaction.user.id, { Connect: true, Speak: true, MoveMembers: false });
    await channel.permissionOverwrites.edit(member.id, { ViewChannel: true, Connect: true, Speak: true, MoveMembers: true });
    await interaction.update({ content: `👑 Ownership transferred to <@${member.id}>.`, components: [], allowedMentions: { parse: [] } });
  }
}

async function saveOwnerPreference(interaction, config, updates) {
  if (!config.userPreferences) config.userPreferences = {};
  const current = config.userPreferences[interaction.user.id] || {};
  config.userPreferences[interaction.user.id] = { ...current, ...updates, updatedAt: Date.now() };
  await interaction.client.db.set(`guild:${interaction.guildId}:jointocreate`, config);
}

export async function handleVoiceControlModal(interaction) {
  const [, , action, channelId, mode] = interaction.customId.split(':');
  const shared = mode === 'shared';
  const result = await resolveControlChannel(interaction, channelId, false, shared);
  if (result.error) {
    await interaction.reply({ content: result.error, ephemeral: true });
    return;
  }
  const { channel, config, info } = result;
  const reply = async ({ content }) => returnToControlPanel(interaction, channel, content, shared);
  if (action === 'status' && !canSetVoiceStatus(interaction.member)) {
    await reply({ content: '🔒 Set Channel Status is available only to **Server Boosters**, **VIP**, or **🔫 Major**.', ephemeral: true });
    return;
  }
  if (action === 'lfm') {
    const game = interaction.fields.getTextInputValue('game').trim();
    const partySize = Number(interaction.fields.getTextInputValue('players').trim());
    const durationHours = Number(interaction.fields.getTextInputValue('duration').trim());
    if (!game || !Number.isInteger(partySize) || partySize < 2 || partySize > 10 ||
        !Number.isInteger(durationHours) || durationHours < 1 || durationHours > 4) {
      await reply({ content: 'Please enter a game, **2–10** total players, and a duration of **1–4** hours.', ephemeral: true });
      return;
    }
    if (interaction.member?.voice?.channelId !== channel.id) {
      await reply({ content: 'Join your temporary voice channel before creating an LFG post.', ephemeral: true });
      return;
    }
    const announcementChannel = await interaction.guild.channels.fetch('1571156879323697204').catch(() => null);
    if (!announcementChannel?.isTextBased?.() || typeof announcementChannel.send !== 'function') {
      await reply({ content: 'I cannot access the LFG announcement channel <#1571156879323697204>. Check my channel permissions.', ephemeral: true });
      return;
    }
    const createdAt = Date.now();
    const record = {
      guildId: interaction.guildId, channelId: announcementChannel.id, messageId: null,
      hostId: interaction.user.id, voiceChannelId: channel.id, game, partySize,
      members: [interaction.user.id], createdAt,
      expiresAt: createdAt + durationHours * 60 * 60 * 1000
    };
    const baseChannelName = channel.name.replace(/^\\[LFM\\]\\s*/i, '');
    await channel.setName(`[LFM] ${baseChannelName}`.slice(0, 100), 'Temporary channel LFM setting enabled');
    try {
      const post = await announcementChannel.send({
        embeds: [buildLfmEmbed(record)], components: buildLfmButtons(),
        allowedMentions: { users: [interaction.user.id] }
      });
      record.messageId = post.id;
      await interaction.client.db.set(`guild:${interaction.guildId}:lfg:${post.id}`, record);
      info.lfmMessageId = post.id;
      await interaction.client.db.set(`guild:${interaction.guildId}:jointocreate`, config);
      await reply({
        content: `🔎 LFM is now **ON**! Your **${game}** party post is live in <#1571156879323697204>: ${post.url}`,
        ephemeral: true, allowedMentions: { parse: [] }
      });
      const timer = setTimeout(async () => {
        const key = `guild:${interaction.guildId}:lfg:${post.id}`;
        const current = await interaction.client.db.get(key, null);
        if (!current) return;
        const target = await interaction.client.channels.fetch(current.channelId).catch(() => null);
        const expiredPost = await target?.messages?.fetch(current.messageId).catch(() => null);
        if (expiredPost) await expiredPost.edit({
          embeds: [EmbedBuilder.from(expiredPost.embeds[0]).setColor(0x747F8D).setFooter({ text: 'This party has expired.' })],
          components: []
        }).catch(() => {});
        await interaction.client.db.delete?.(key);
        const latest = await interaction.client.db.get(`guild:${interaction.guildId}:jointocreate`, {});
        const latestInfo = latest?.temporaryChannels?.[channel.id];
        if (latestInfo?.lfmMessageId === post.id) {
          delete latestInfo.lfmMessageId;
          await interaction.client.db.set(`guild:${interaction.guildId}:jointocreate`, latest);
          const voice = await interaction.client.channels.fetch(channel.id).catch(() => null);
          if (voice?.name?.startsWith('[LFM]')) await voice.setName(voice.name.replace(/^\\[LFM\\]\\s*/i, '').slice(0, 100), 'LFM post expired').catch(() => {});
        }
      }, durationHours * 60 * 60 * 1000);
      timer.unref?.();
    } catch (error) {
      await channel.setName(channel.name.replace(/^\\[LFM\\]\\s*/i, '').slice(0, 100), 'LFM post creation failed').catch(() => {});
      interaction.client.logger?.warn?.(`Failed to create LFM post: ${error.message}`);
      await reply({ content: 'I could not create the LFG post. Check my Send Messages, Embed Links, and Manage Channels permissions.', ephemeral: true });
    }
    return;
  }
  const value = interaction.fields.getTextInputValue('value').trim();
  if (!value) {
    await reply({ content: 'Please enter a value.', ephemeral: true });
    return;
  }
  if (action === 'name') {
    await channel.setName(value.slice(0, 100), 'Temporary channel owner changed channel name');
    await saveOwnerPreference(interaction, config, { name: channel.name });
    await reply({ content: '✅ Channel name updated.', ephemeral: true });
    return;
  }
  if (action === 'limit') {
    const limit = Number(value);
    if (!Number.isInteger(limit) || limit < 0 || limit > 99) {
      await reply({ content: 'Enter a whole number from **0 to 99**. Use 0 for unlimited.', ephemeral: true });
      return;
    }
    await channel.setUserLimit(limit);
    await saveOwnerPreference(interaction, config, { userLimit: limit });
    await reply({ content: `✅ User limit set to **${limit === 0 ? 'Unlimited' : limit}**.`, ephemeral: true });
    return;
  }
  if (action === 'status') {
    await interaction.client.rest.patch(`${Routes.channel(channel.id)}/voice-status`, {
      body: { status: value.slice(0, 500) }
    });
    await saveOwnerPreference(interaction, config, { voiceStatus: value.slice(0, 500) });
    await reply({ content: '✅ Voice-channel status updated.', ephemeral: true });
    return;
  }
  if (action === 'game') {
    const gamePrefix = channel.name.match(/^🎮\\s*[^|•]+\\s*[|•]\\s*/u);
    if (!value) {
      if (!gamePrefix) {
        await interaction.reply({ content: 'There is no Set Game display to remove.', ephemeral: true });
        return;
      }
      const cleanName = channel.name.slice(gamePrefix[0].length).trim() || 'Voice Channel';
      await channel.setName(cleanName, 'Temporary channel game display removed');
      await saveOwnerPreference(interaction, config, { name: channel.name });
      await interaction.reply({ content: '🎮 Set Game has been removed from your channel name.', ephemeral: true });
      return;
    }
    const clean = gamePrefix ? channel.name.slice(gamePrefix[0].length).trim() : channel.name;
    await channel.setName(`🎮 ${value.slice(0, 35)} • ${clean}`.slice(0, 100), 'Temporary channel game updated');
    await saveOwnerPreference(interaction, config, { name: channel.name });
    await reply({ content: '🎮 Game display updated in the channel name.', ephemeral: true });
    return;
  }
  if (action === 'bitrate') {
    const kbps = Number(value);
    const maxKbps = Math.floor(Math.min(Number(interaction.guild.maximumBitrate) || 384000, 384000) / 1000);
    if (!Number.isInteger(kbps) || kbps < 8 || kbps > maxKbps) {
      await reply({ content: `Enter a whole number from **8 to ${maxKbps} kbps** for this server.`, ephemeral: true });
      return;
    }
    try {
      await channel.setBitrate(kbps * 1000, 'Temporary channel owner changed bitrate');
      await saveOwnerPreference(interaction, config, { bitrate: kbps * 1000 });
      await reply({ content: `📶 Voice bitrate set to **${kbps} kbps**.`, ephemeral: true });
    } catch (error) {
      await reply({ content: `Discord couldn't apply that bitrate: ${error.message}`, ephemeral: true });
    }
    return;
  }
  if (action === 'region') {
    const region = value.toLowerCase();
    try {
      await channel.setRTCRegion(region === 'auto' ? null : region, 'Temporary channel owner changed voice region');
      await saveOwnerPreference(interaction, config, { rtcRegion: region === 'auto' ? null : region });
      await reply({ content: `🌐 Voice region set to **${region === 'auto' ? 'Automatic' : region}**.`, ephemeral: true });
    } catch (error) {
      await reply({ content: 'Discord could not apply that region. Enter **auto** or a supported Discord voice region ID.', ephemeral: true });
    }
    return;
  }
  const id = targetId(value);
  if (!id) {
    await reply({ content: 'Enter a valid member mention or Discord ID.', ephemeral: true });
    return;
  }
  const member = await interaction.guild.members.fetch(id).catch(() => null);
  if (!member || member.user.bot) {
    await reply({ content: 'I could not find that human server member.', ephemeral: true });
    return;
  }
  if (action === 'permit') {
    await channel.permissionOverwrites.edit(id, { ViewChannel: true, Connect: true }, { reason: 'Temporary channel owner permitted a member' });
    await reply({ content: `✅ <@${id}> is now permitted to see and join this channel.`, ephemeral: true, allowedMentions: { users: [] } });
    return;
  }
  if (action === 'invite') {
    await channel.permissionOverwrites.edit(id, { ViewChannel: true, Connect: true }, { reason: 'Temporary channel owner invited a member' });
    const inviteUrl = `https://discord.com/channels/${interaction.guildId}/${channel.id}`;
    const dmSent = await member.send({
      content: `You have been invited to join **${channel.name}** in **${interaction.guild.name}**.\nJoin here: ${inviteUrl}`
    }).then(() => true).catch(() => false);
    await reply({
      content: dmSent
        ? `✉️ <@${id}> was given access and sent an invitation.`
        : `✉️ <@${id}> was given access, but I couldn't send them a DM.`,
      ephemeral: true,
      allowedMentions: { users: [] }
    });
    return;
  }
  if (action === 'reject') {
    await channel.permissionOverwrites.edit(id, { Connect: false }, { reason: 'Temporary channel owner rejected a member' });
    await reply({ content: `⛔ <@${id}> is blocked from joining this channel.`, ephemeral: true, allowedMentions: { users: [] } });
    return;
  }
  if (action === 'transfer') {
    if (info.ownerId !== interaction.user.id) {
      await reply({ content: 'Only the current channel owner can transfer ownership.', ephemeral: true });
      return;
    }
    if (id === interaction.user.id) {
      await reply({ content: 'You are already the channel owner.', ephemeral: true });
      return;
    }
    config.temporaryChannels[channel.id].ownerId = id;
    await interaction.client.db.set(`guild:${interaction.guildId}:jointocreate`, config);
    await channel.permissionOverwrites.edit(interaction.user.id, { Connect: true, Speak: true, MoveMembers: false });
    await channel.permissionOverwrites.edit(id, { ViewChannel: true, Connect: true, Speak: true, MoveMembers: true });
    await reply({ content: `👑 Ownership transferred to <@${id}>.`, ephemeral: true, allowedMentions: { users: [] } });
  }
}
