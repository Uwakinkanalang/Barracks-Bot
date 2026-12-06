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
    const member = interaction.guild.members.cache.get(targetUser.id)
      || await interaction.guild.members.fetch(targetUser.id).catch(() => null);
    const data = await getUserLevelData(client, interaction.guildId, targetUser.id);
    const leaderboard = await getLeaderboard(client, interaction.guildId, 100000);
    const leaderboardRank = leaderboard.findIndex((entry) => entry.userId === targetUser.id) + 1;

    const currentXp = Math.max(0, data.xp || 0);
    const totalXp = Math.max(0, data.totalXp || 0);
    const xpNeeded = getXpForLevel(data.level);
    const remainingXp = Math.max(0, xpNeeded - currentXp);
    const progress = xpNeeded > 0
      ? Math.max(0, Math.min(100, Math.floor((currentXp / xpNeeded) * 100)))
      : 100;

    // Emoji segments render consistently in Discord embeds (no ANSI formatting).
    const progressLength = 10;
    const filledBlocks = Math.min(progressLength, Math.floor((progress / 100) * progressLength));
    const progressBar = '🟩'.repeat(filledBlocks) + '⬛'.repeat(progressLength - filledBlocks);

    const rewards = Object.entries(levelingConfig.roleRewards || {})
      .map(([level, roleId]) => ({ level: Number(level), roleId }))
      .filter((reward) => Number.isInteger(reward.level))
      .sort((a, b) => a.level - b.level);

    const earnedRewards = rewards.filter((reward) => member?.roles.cache.has(reward.roleId));
    const currentRank = earnedRewards[earnedRewards.length - 1];
    const currentRankText = currentRank ? `<@&${currentRank.roleId}>` : 'Unranked';
    const nextReward = rewards.find((reward) => reward.level > data.level);
    // Display the same additive boosts used by the XP award service:
    // Server Tag +50%, Nitro Booster +50%, both together = x2.0.
    const tagRoleConfig = await client.db.get(`guild:${interaction.guildId}:tag-role-config`, { enabled: false, roleId: '' });
    const hasServerTag = Boolean(
      tagRoleConfig?.enabled &&
      tagRoleConfig?.roleId &&
      member?.roles?.cache?.has(String(tagRoleConfig.roleId))
    );
    const hasBoosterBoost = Boolean(member?.premiumSince || member?.roles?.cache?.has('1325060414752428136'));
    const xpMultiplier = 1 + (hasServerTag ? 0.5 : 0) + (hasBoosterBoost ? 0.5 : 0);
    const xpBoostLines = [];
    if (hasServerTag) xpBoostLines.push('🏷️ **Server Tag: x1.5** (+50%)');
    if (hasBoosterBoost) xpBoostLines.push('🚀 **Booster Boost: x1.5** (+50%)');
    if (!hasServerTag && !hasBoosterBoost) xpBoostLines.push('No active boosts • Base XP: **x1.0**');
    if (hasServerTag && hasBoosterBoost) xpBoostLines.push('✨ **Combined Boost: x2.0** (+100%)');
    const displayName = targetUser.globalName || targetUser.username;

    const description = [
      `**LEVEL ${data.level}**  •  ${currentRankText}`,
      '',
      `**XP PROGRESS**  ·  **${progress}%**`,
      `\`${progressBar}\``,
      `**${currentXp.toLocaleString('en-US')} / ${xpNeeded.toLocaleString('en-US')} XP**`,
    ].join('\n');

    const embed = new EmbedBuilder()
      .setColor('#3B82F6')
      .setAuthor({
        name: `${displayName} • Barracks Level Profile`,
        iconURL: targetUser.displayAvatarURL({ size: 128 }),
      })
      .setThumbnail(targetUser.displayAvatarURL({ size: 256 }))
      .setDescription(description)
      .addFields(
        {
          name: 'Total XP',
          value: `**${totalXp.toLocaleString('en-US')}**`,
          inline: true,
        },
        {
          name: 'Leaderboard',
          value: `**${leaderboardRank > 0 ? `#${leaderboardRank}` : 'Unranked'}**`,
          inline: true,
        },
        {
          name: '⚡ XP BOOST',
          value: [
            `**Multiplier: x${xpMultiplier.toFixed(1)}**`,
            ...xpBoostLines.filter((line) => !line.includes('Combined Boost')).map((line) =>
              line.replace('🏷️ **Server Tag: x1.5** (+50%)', '🏷️ Server Tag (+50%)')
                .replace('🚀 **Booster Boost: x1.5** (+50%)', '🚀 Booster (+50%)')
                .replace('No active boosts • Base XP: **x1.0**', 'No active boosts')
            ),
          ].join('\n'),
          inline: false,
        },
        {
          name: '🎁 Next Rank Reward',
          value: nextReward
            ? `<@&${nextReward.roleId}>  ·  **Level ${nextReward.level}**`
            : 'No further rank rewards configured.',
          inline: false,
        },
      )
      .setFooter({ text: 'BARRACKS • Keep chatting and joining voice to earn XP' })
      .setTimestamp();

    return InteractionHelper.safeEditReply(interaction, {
      embeds: [embed],
    });
  },
};
