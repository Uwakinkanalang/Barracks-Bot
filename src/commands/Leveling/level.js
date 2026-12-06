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
    const xpMultiplier = Number(levelingConfig.xpMultiplier) || 1;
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
          name: '⚡ XP BOOSTS',
          value: [
            `⚡ **XP Boost: x${xpMultiplier.toLocaleString('en-US')}** (Server Tag +50%)`,
            'You can earn more XP by boosting the server (+50%).',
            '🚀 **Booster Boost: x2.0**',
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
