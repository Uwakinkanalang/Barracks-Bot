import { SlashCommandBuilder } from 'discord.js';
import { createBingoLobby } from '../../services/barracksBingoService.js';
export default {
  prefixOnly: true,
  data: new SlashCommandBuilder().setName('bingo').setDescription('Open and play Barracks Bingo'),
  async execute() {},
  async prefixExecute(interaction,guildConfig,client) {
    const action = String(interaction?._prefixArgs?.[0] ?? '').trim().toLowerCase();
    if (!action || action === 'panel' || action === 'open') return createBingoLobby(interaction,client);
    if (action === 'help') {
      await interaction.reply('🎖️ **Barracks Bingo**\n b!bingo — Open a lobby\nJoin, leave, view your card, start, call numbers, and claim using the lobby buttons.');
      return;
    }
    await interaction.reply('Use b!bingo to open a lobby. The lobby buttons control the round.');
  }
};
