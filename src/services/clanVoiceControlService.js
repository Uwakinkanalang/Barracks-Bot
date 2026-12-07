import {
  ActionRowBuilder, StringSelectMenuBuilder, MentionableSelectMenuBuilder, UserSelectMenuBuilder,
  ModalBuilder, TextInputBuilder, TextInputStyle, ButtonBuilder, ButtonStyle,
  ContainerBuilder, TextDisplayBuilder, SeparatorBuilder, SeparatorSpacingSize,
  MessageFlags
} from 'discord.js';

const P = 'clanvoice';

function panelPayload() {
  const settings = new StringSelectMenuBuilder().setCustomId(`${P}:settings`).setPlaceholder('⚙️ Channel Settings').addOptions(
    { label: 'User Limit', value: 'limit', emoji: '👥' },
    { label: 'Toggle LFM', value: 'lfm', emoji: '🔎' },
    { label: 'Change Bitrate', value: 'bitrate', emoji: '📶' },
    { label: 'Change Region', value: 'region', emoji: '🌐' },
  );
  const permissions = new StringSelectMenuBuilder().setCustomId(`${P}:permissions`).setPlaceholder('🔐 Channel Permissions').addOptions(
    { label: 'Lock Channel', value: 'lock', emoji: '🔒' },
    { label: 'Unlock Channel', value: 'unlock', emoji: '🔓' },
    { label: 'Permit Member / Role', value: 'permit', emoji: '✅' },
    { label: 'Reject Member / Role', value: 'reject', emoji: '⛔' },
    { label: 'Invite Member', value: 'invite', emoji: '✉️' },
    { label: 'Reset Permissions', value: 'reset', emoji: '♻️' },
  );
  const container = new ContainerBuilder().setAccentColor(0x3A7D44)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent('## ⚔️ BARRACKS • CLAN VOICE CONTROL\nManage your clan voice channel.\nOnly the Clan Leader and Vice Clan Leader can use these controls.'))
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Large))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent('### Channel Settings'))
    .addActionRowComponents(new ActionRowBuilder().addComponents(settings))
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Large))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent('### Channel Permissions'))
    .addActionRowComponents(new ActionRowBuilder().addComponents(permissions));
  return { components: [container], flags: MessageFlags.IsComponentsV2 };
}

async function getClan(interaction) {
  const storageKey = `guild:${interaction.guildId}:clans`;
  const storedClans = await interaction.client.db.get(storageKey, []);
  const clans = Array.isArray(storedClans) ? storedClans : [];
  const clan = clans.find(c => c.status === 'approved' &&
    [String(c.leaderId || ''), String(c.viceLeaderId || '')].includes(interaction.user.id));
  if (!clan) return { error: 'Only the Clan Leader and Vice Clan Leader of an approved clan can use this panel.' };

  // Fetch the guild channel cache so existing channels are not missed.
  await interaction.guild.channels.fetch().catch(() => null);
  let channel = clan.voiceChannelId
    ? interaction.guild.channels.cache.get(String(clan.voiceChannelId)) || null
    : null;

  if (!channel?.isVoiceBased()) {
    const categoryId = '1574641736695816334';
    const category = interaction.guild.channels.cache.get(categoryId) ||
      await interaction.guild.channels.fetch(categoryId).catch(() => null);
    if (!category || category.type !== 4) {
      return { error: 'The clan voice category is missing or unavailable. Please ask a server administrator to check category 1574641736695816334.' };
    }

    // Match the already-created channel by clan role overwrite first, then its clan name.
    channel = interaction.guild.channels.cache.find(candidate =>
      candidate.parentId === categoryId &&
      candidate.isVoiceBased() &&
      clan.roleId &&
      candidate.permissionOverwrites?.cache?.has(String(clan.roleId))
    ) || interaction.guild.channels.cache.find(candidate =>
      candidate.parentId === categoryId &&
      candidate.isVoiceBased() &&
      candidate.name === clan.name
    ) || null;

    if (!channel) {
      return { error: 'I could not match your existing clan voice channel to your clan. No new channel was created. Please ask a server administrator to check the channel is inside the clan voice category and that the clan role has access to it.' };
    }

    clan.voiceChannelId = channel.id;
    await interaction.client.db.set(storageKey, clans.map(entry =>
      String(entry.id) === String(clan.id) ? clan : entry
    ));
  }

  if (!channel?.isVoiceBased()) return { error: 'Your clan voice channel could not be found. No channel was created.' };
  return { clan, channel };
}

function modal(action) {
  const specs = {
    limit: ['Change User Limit', 'Enter 0–99 (0 means unlimited)', '0', 2],
    bitrate: ['Change Bitrate', 'Enter bitrate in kbps (8–384)', '64', 3],
    region: ['Change Region', 'Enter auto or a Discord voice region ID', 'auto', 32],
  };
  const [title, label, placeholder, max] = specs[action];
  return new ModalBuilder().setCustomId(`${P}:modal:${action}`).setTitle(title)
    .addComponents(new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId('value').setLabel(label).setPlaceholder(placeholder).setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(max)
    ));
}

async function resetPanelMenus(interaction) {
  // Re-render the public V2 panel after a selection so both menus return to their placeholders.
  if (interaction.message?.editable) {
    await interaction.message.edit(panelPayload()).catch(() => null);
  }
}

async function reply(interaction, content) {
  if (interaction.deferred || interaction.replied) return interaction.followUp({ content, flags: MessageFlags.Ephemeral });
  return interaction.reply({ content, flags: MessageFlags.Ephemeral });
}

export async function postClanVoicePanel(interaction) {
  const channel = interaction.options.getChannel('channel', true);
  if (!channel.isTextBased() || !channel.send) return reply(interaction, 'Choose a server text channel.');
  await channel.send(panelPayload());
  return reply(interaction, `✅ Clan Voice Control Panel posted in <#${channel.id}>.`);
}

export async function handleClanVoiceSelect(interaction) {
  const type = interaction.customId.split(':')[1];
  const selected = interaction.values[0];
  const result = await getClan(interaction);
  if (result.error) return reply(interaction, result.error);
  const { clan, channel } = result;
  await resetPanelMenus(interaction);
  if (type === 'settings') {
    if (['limit', 'bitrate', 'region'].includes(selected)) return interaction.showModal(modal(selected));
    if (selected === 'lfm') {
      const enabled = !clan.lfmEnabled;
      clan.lfmEnabled = enabled;
      const clanList = await interaction.client.db.get(`guild:${interaction.guildId}:clans`, []);
      await interaction.client.db.set(`guild:${interaction.guildId}:clans`, (Array.isArray(clanList) ? clanList : []).map(c => c.id === clan.id ? clan : c));
      await interaction.client.rest.patch(`/channels/${channel.id}/voice-status`, { body: { status: enabled ? '🔎 Looking for Members' : '' } }).catch(() => {});
      return reply(interaction, `🔎 LFM is now **${enabled ? 'ON' : 'OFF'}** for ${clan.name}.`);
    }
  }
  if (type === 'permissions') {
    if (selected === 'lock' || selected === 'unlock') {
      await channel.permissionOverwrites.edit(interaction.guildId, { Connect: selected === 'lock' ? false : null }, { reason: `Clan leadership ${selected}ed clan voice channel` });
      if (clan.roleId) await channel.permissionOverwrites.edit(clan.roleId, { Connect: selected === 'lock' ? false : null });
      for (const leaderId of [clan.leaderId, clan.viceLeaderId].filter(Boolean)) await channel.permissionOverwrites.edit(String(leaderId), { Connect: true });
      return reply(interaction, selected === 'lock' ? '🔒 Clan voice channel locked.' : '🔓 Clan voice channel unlocked.');
    }
    if (selected === 'reset') {
      return interaction.reply({ content: '♻️ **Reset clan voice permissions?**\nThis clears custom member and role overrides and restores the permissions inherited from the clan voice category. Other channel settings will remain unchanged.', components: [
        new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`${P}:reset:confirm`).setLabel('Confirm Reset').setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId(`${P}:reset:cancel`).setLabel('Cancel').setStyle(ButtonStyle.Secondary)
        )
      ], flags: MessageFlags.Ephemeral });
    }
    const selector = selected === 'invite'
      ? new UserSelectMenuBuilder().setCustomId(`${P}:target:${selected}`).setPlaceholder('Choose a member to invite').setMinValues(1).setMaxValues(1)
      : new MentionableSelectMenuBuilder().setCustomId(`${P}:target:${selected}`).setPlaceholder('Choose a member or role').setMinValues(1).setMaxValues(1);
    return interaction.reply({ content: selected === 'invite' ? 'Choose a member to invite to your clan voice channel.' : 'Choose a member or role.', components: [new ActionRowBuilder().addComponents(selector)], flags: MessageFlags.Ephemeral });
  }
}

export async function handleClanVoiceTarget(interaction) {
  const action = interaction.customId.split(':')[2];
  const target = interaction.values[0];
  const result = await getClan(interaction);
  if (result.error) return reply(interaction, result.error);
  const { channel } = result;
  const permissions = action === 'reject' ? { ViewChannel: false, Connect: false } : { ViewChannel: true, Connect: true, Speak: true };
  await channel.permissionOverwrites.edit(target, permissions, { reason: `Clan leadership ${action}ed a channel member or role` });
  return reply(interaction, action === 'reject' ? '⛔ Access denied for the selected member or role.' : action === 'invite' ? '✉️ Member invited to the clan voice channel.' : '✅ Access granted to the selected member or role.');
}

export async function handleClanVoiceModal(interaction) {
  const action = interaction.customId.split(':')[2];
  const raw = interaction.fields.getTextInputValue('value').trim();
  const result = await getClan(interaction);
  if (result.error) return reply(interaction, result.error);
  const { channel } = result;
  if (action === 'limit') {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > 99) return reply(interaction, 'Enter a whole number from 0 to 99.');
    await channel.edit({ userLimit: n });
    return reply(interaction, `👥 User limit set to **${n === 0 ? 'Unlimited' : n}**.`);
  }
  if (action === 'bitrate') {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 8 || n > 384) return reply(interaction, 'Enter a bitrate from 8 to 384 kbps.');
    try { await channel.edit({ bitrate: n * 1000 }); }
    catch { return reply(interaction, 'That bitrate is above the limit allowed by your server boost tier. Choose a lower value.'); }
    return reply(interaction, `📶 Bitrate changed to **${n} kbps**.`);
  }
  if (action === 'region') {
    const region = raw.toLowerCase() === 'auto' ? null : raw;
    await channel.edit({ rtcRegion: region });
    return reply(interaction, `🌐 Voice region set to **${region || 'Automatic'}**.`);
  }
}

export async function handleClanVoiceReset(interaction) {
  const action = interaction.customId.split(':')[2];
  if (action === 'cancel') return interaction.update({ content: 'Reset cancelled. No permissions were changed.', components: [] });
  const result = await getClan(interaction);
  if (result.error) return reply(interaction, result.error);
  await result.channel.permissionOverwrites.set([], 'Clan leadership reset voice channel permissions to the category defaults');
  return interaction.update({ content: '♻️ Clan voice permissions have been reset to the category defaults. All custom member and role overrides were cleared. Other channel settings were not changed.', components: [] });
}
