import { SlashCommandBuilder } from 'discord.js';
import { createEmbed } from '../../utils/embeds.js';
import { getVoicePatrolStatus } from '../../services/voicePatrolService.js';

function formatDuration(ms) {
  const totalMinutes = Math.floor(Math.max(0, ms) / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

export default {
  prefixOnly: true,
  data: new SlashCommandBuilder()
    .setName('voicepatrol')
    .setDescription('Check your Daily Voice Patrol progress'),

  async execute(interaction, config, client) {
    const guild = interaction.guild;
    if (!guild) {
      await interaction.reply({ content: '❌ Voice Patrol can only be checked inside the Barracks server.' });
      return;
    }

    const status = await getVoicePatrolStatus(client, guild.id, interaction.user.id);
    const progress = Math.min(status.progressMs, status.requiredVoiceMs);
    const percent = Math.min(100, Math.floor((progress / status.requiredVoiceMs) * 100));
    const filled = Math.round(percent / 10);
    const progressBar = `${'▰'.repeat(filled)}${'▱'.repeat(10 - filled)}`;
    const remaining = status.remainingMs === 0 ? 'Reward ready!' : formatDuration(status.remainingMs);
    const member = guild.members.cache.get(interaction.user.id);
    const inVoice = Boolean(member?.voice?.channelId && member.voice.channelId !== guild.afkChannelId);

    const embed = createEmbed({
      title: '🎖️ VOICE PATROL — DAILY QUEST',
      description:
        `Stay active in a voice channel and earn **₱30,000 bCash** for every **4 hours** of eligible voice time.\n\n` +
        `**Your Progress**\n${progressBar} **${percent}%**\n` +
        `⏱️ **${formatDuration(progress)} / 4h 00m**`,
      color: 'success',
    })
      .setThumbnail(interaction.user.displayAvatarURL({ size: 256 }))
      .addFields(
        { name: '⏳ Time Until Next Reward', value: `**${remaining}**`, inline: true },
        { name: '🪙 Earned Today', value: `**${status.rewardsToday}** reward(s)\n₱${(status.rewardsToday * 30_000).toLocaleString('en-US')} bCash`, inline: true },
        { name: '📡 Patrol Status', value: inVoice ? '🟢 In an eligible voice channel' : '⚪ Not currently in an eligible voice channel', inline: false },
        { name: '📋 Mission Rules', value: '• Every 4 hours earns ₱30,000\n• Progress resets at **12:00 AM Philippine Time**', inline: false },
      )
      .setFooter({ text: 'BARRACKS • DAILY QUEST' });

    await interaction.reply({ embeds: [embed] });
  },
};
