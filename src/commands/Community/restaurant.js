import { SlashCommandBuilder, EmbedBuilder, MessageFlags } from 'discord.js';

const GAME_URL = process.env.GAME_API_URL || 'https://restaurant-city-classic-production.up.railway.app';

async function gameApi(path) {
  const secret = process.env.GAME_API_SECRET;
  if (!secret) throw new Error('Restaurant City integration is not configured on Barracks-Bot yet.');
  const response = await fetch(new URL(path, GAME_URL), {
    headers: { 'x-game-bot-secret': secret },
    signal: AbortSignal.timeout(8000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Restaurant City is temporarily unavailable.');
  return data;
}

export default {
  data: new SlashCommandBuilder()
    .setName('restaurant')
    .setDescription('Connect with Restaurant City Classic')
    .addSubcommand(sub => sub.setName('profile').setDescription('View your linked restaurant profile')
      .addUserOption(option => option.setName('member').setDescription('View another linked member').setRequired(false)))
    .addSubcommand(sub => sub.setName('leaderboard').setDescription('View the top Restaurant City players'))
    .addSubcommand(sub => sub.setName('invite').setDescription('Get the Restaurant City game link')),

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    if (sub === 'invite') {
      return interaction.reply({ content: '🍽️ **Restaurant City Classic**\nBuild your restaurant, grow your business, and visit friends:\n' + GAME_URL, flags: MessageFlags.Ephemeral });
    }
    try {
      if (sub === 'profile') {
        const member = interaction.options.getUser('member') || interaction.user;
        const data = await gameApi('/api/bot/profile?discordId=' + encodeURIComponent(member.id));
        const player = data.player;
        const embed = new EmbedBuilder()
          .setColor(0xB77B52)
          .setTitle('🍽️ ' + (player.restaurant_name || 'Restaurant Profile'))
          .setDescription('Owner: **' + (player.discord_username || player.username) + '**')
          .addFields(
            { name: 'Level', value: String(player.level || 1), inline: true },
            { name: 'Reputation', value: Number(player.reputation || 0).toLocaleString(), inline: true },
            { name: 'Coins', value: '¢' + Number(player.coins || 0).toLocaleString(), inline: true },
          )
          .setURL(GAME_URL);
        return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
      }
      const data = await gameApi('/api/bot/leaderboard');
      const rows = data.players.map((player, index) => {
        const name = player.discord_username || player.username;
        return '**' + (index + 1) + '. ' + name + '** — Lv. ' + Number(player.level || 1) + ' · ' + Number(player.reputation || 0).toLocaleString() + ' rep';
      });
      const embed = new EmbedBuilder().setColor(0xB77B52).setTitle('🏆 Restaurant City Leaderboard')
        .setDescription(rows.join('\n') || 'No restaurants ranked yet.')
        .setFooter({ text: 'Restaurant City Classic' }).setURL(GAME_URL);
      return interaction.reply({ embeds: [embed] });
    } catch (error) {
      return interaction.reply({ content: '⚠️ ' + error.message, flags: MessageFlags.Ephemeral });
    }
  },
};
