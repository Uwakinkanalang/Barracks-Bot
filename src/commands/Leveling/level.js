import { SlashCommandBuilder, EmbedBuilder, MessageFlags } from 'discord.js';
import { getLevelingConfig, getUserLevelData, getXpForLevel, getLeaderboard } from '../../services/leveling/leveling.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';

export default {
  data: new SlashCommandBuilder()
    .setName('level')
    .setDescription('Check your level and XP (or another member\'s)')
    .setDMPermission(false)
    .addUserOption((option) =>
      option
        .setName('user')
        .setDescription('Member whose level you want to check')
        .setRequired(false)
    ),

  category: 'Leveling',

  async execute(interaction, config, client) {
    await InteractionHelper.safeDefer(interaction);

    const levelingConfig = await getLevelingConfig(client, interaction.guildId);
    if (!levelingConfig?.enabled) {
      return InteractionHelper.safeEditReply(interaction, {
        content: 'The leveling system is currently disabled on this server.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const targetUser = interaction.options.getUser('user') || interaction.user;
    const member = interaction.guild.members.cache.get(targetUser.id) || await interaction.guild.members.fetch(targetUser.id).catch(() => null);
    const data = await getUserLevelData(client, interaction.guildId, targetUser.id);
    const leaderboard = await getLeaderboard(client, interaction.guildId, 100000);
    const leaderboardRank = leaderboard.findIndex((entry) => entry.userId === targetUser.id) + 1;
    const xpNeeded = getXpForLevel(data.level);
    const currentXp = Math.max(0, data.xp || 0);
    const totalXp = Math.max(0, data.totalXp || 0);
    const remainingXp = Math.max(0, xpNeeded - currentXp);
    const progress = xpNeeded > 0 ? Math.min(100, Math.floor((currentXp / xpNeeded) * 100)) : 100;
    const progressLength = 18;
    const filledBlocks = Math.round((progress / 100) * progressLength);
    const progressBar = '▰'.repeat(filledBlocks) + '▱'.repeat(progressLength - filledBlocks);

    const rewards = Object.entries(levelingConfig.roleRewards || {})
      .map(([level, roleId]) => ({ level: Number(level), roleId }))
      .filter((reward) => Number.isInteger(reward.level))
      .sort((a, b) => a.level - b.level);
    const earnedRewards = rewards
      .filter((reward) => member?.roles.cache.has(reward.roleId))
      .sort((a, b) => a.level - b.level);
    const currentRank = earnedRewards[earnedRewards.length - 1];
    const currentRankText = currentRank
      ? `<@&${currentRank.roleId}>`
      : 'Unranked';
    const nextReward = rewards.find((reward) => reward.level > data.level);
    const xpMultiplier = Number(levelingConfig.xpMultiplier) || 1;
    const displayName = targetUser.globalName || targetUser.username;

    const embed = new EmbedBuilder()
      .setColor('#2ecc71')
      .setAuthor({
        name: `${displayName}'s Level`,
        iconURL: targetUser.displayAvatarURL({ size: 128 }),
      })
      .setThumbnail(targetUser.displayAvatarURL({ size: 256 }))
      .setDescription([
        `**Level ${data.level}**`,
        `**Rank:** ${currentRankText}`,
        `**Leaderboard Rank:** ${leaderboardRank > 0 ? `#${leaderboardRank}` : 'Unranked'}`,
        '',
        `${progressBar} **${progress}%**`,
        `${currentXp.toLocaleString('en-US')} / ${xpNeeded.toLocaleString('en-US')} XP to Level ${data.level + 1}`,
        '',
        `**Total XP:** ${totalXp.toLocaleString('en-US')}`,
        `⚡ **XP Boost:** x${xpMultiplier.toLocaleString('en-US')}`,
        nextReward
          ? `🎁 **Next reward:** <@&${nextReward.roleId}> at Level ${nextReward.level} (${nextReward.level - data.level} levels to go)`
          : '🎁 **Next reward:** No further rank rewards configured',
      ].join('\\n'))
      .setFooter({ text: `Keep chatting to earn more XP • ${remainingXp.toLocaleString('en-US')} XP to go` })
      .setTimestamp();

    return InteractionHelper.safeEditReply(interaction, {
      embeds: [embed],
    });
  },
};
