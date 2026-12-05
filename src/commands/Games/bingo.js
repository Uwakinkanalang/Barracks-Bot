import { SlashCommandBuilder } from 'discord.js';
import { createBingoLobby } from '../../services/barracksBingoService.js';
export default {
  prefixOnly: true,
  data: new SlashCommandBuilder().setName('bingo').setDescription('Open and play Barracks Bingo'),
  async execute() {},
  async prefixExecute(message,guildConfig,client) {
    const action = (message.content.trim().split(/\s+/)[1] || '').toLowerCase();
    if (!action || action === 'panel' || action === 'open') return createBingoLobby(message,client);
    if (action === 'help') {
      await message.reply('🎖️ **Barracks Bingo**\n b!bingo — Open a lobby\nJoin, leave, view your card, start, call numbers, and claim using the lobby buttons.');
      return;
    }
    await message.reply('Use b!bingo to open a lobby. The lobby buttons control the round.');
  }
};
