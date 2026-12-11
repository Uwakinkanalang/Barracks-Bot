import {
import { recordCommandGame } from '../../services/commandGameHistoryService.js';
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ContainerBuilder,
    MessageFlags,
    SlashCommandBuilder,
    TextDisplayBuilder,
} from 'discord.js';
import { getEconomyData, removeMoney, addMoney } from '../../utils/economy.js';
import { withErrorHandling, createError, ErrorTypes } from '../../utils/errorHandler.js';

const BOARD_SIZE = 9;
const COLLECTOR_TIME = 2 * 60 * 1000;
const HOUSE_EDGE = 0.97;
const FIXED_MINE_COUNT = 3;
const MAX_BET = 250000;

function getMultiplier(safePicks, mineCount) {
    if (safePicks <= 0) return 1;
    let survivalChance = 1;
    for (let i = 0; i < safePicks; i++) {
        survivalChance *= (BOARD_SIZE - mineCount - i) / (BOARD_SIZE - i);
    }
    return HOUSE_EDGE / survivalChance;
}

function buildGameContainer(game, status = 'Choose a tile.', extra = '', ended = false, explodedIndex = -1) {
    const safePicks = game.revealed.size;
    const multiplier = getMultiplier(safePicks, game.mineCount);
    const nextMultiplier = safePicks < BOARD_SIZE - game.mineCount
        ? getMultiplier(safePicks + 1, game.mineCount)
        : multiplier;
    const cashoutMultiplier = safePicks > 0 ? multiplier : 0;

    const container = new ContainerBuilder().setAccentColor(0x3498DB);
    container.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
            `**${game.userMention} started a mines game.**\n\n` +
            `**Bet:** \`₱${game.bet.toLocaleString()}\`　 **Mines:** \`${game.mineCount}\`\n` +
            `**Cash Out:** \`₱${game.currentPayout.toLocaleString()}\` (\`${cashoutMultiplier.toFixed(2)}x\`)\n` +
            `**Next:** \`₱${Math.floor(game.bet * nextMultiplier).toLocaleString()}\` (\`${nextMultiplier.toFixed(2)}x\`)\n\n` +
            `**${status}**${extra ? `\n${extra}` : ''}`
        )
    );

    for (let row = 0; row < 3; row++) {
        const buttons = [];
        for (let col = 0; col < 3; col++) {
            const index = row * 3 + col;
            const isMine = game.mines.has(index);
            const isRevealed = game.revealed.has(index);
            let emojiName;
            let label = '?';
            let style = ButtonStyle.Secondary;

            if (ended && isMine) {
                emojiName = index === explodedIndex ? '💥' : '💣';
                style = ButtonStyle.Danger;
            } else if (ended || (isRevealed && !isMine)) {
                emojiName = '💎';
                style = ButtonStyle.Success;
            }

            const tileButton = new ButtonBuilder()
                .setCustomId(`mines:${game.id}:${index}`)
                .setStyle(style)
                .setDisabled(ended || isRevealed);
            if (emojiName) tileButton.setEmoji({ name: emojiName });
            else tileButton.setLabel(label);
            buttons.push(tileButton);
        }
        container.addActionRowComponents(new ActionRowBuilder().addComponents(buttons));
    }

    if (!ended) {
        container.addActionRowComponents(
            new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId(`mines:${game.id}:cashout`)
                    .setLabel('💵 Cash Out')
                    .setStyle(ButtonStyle.Success)
                    .setDisabled(game.revealed.size === 0)
            )
        );
    }

    return container;
}

export default {
    prefixOnly: true,
    data: new SlashCommandBuilder()
        .setName('bmine')
        .setDescription('Play Mines using your Barracks cash wallet')
        .addStringOption(option =>
            option
                .setName('bet')
                .setDescription('How much cash to wager, or "all" to bet your full wallet')
                .setRequired(true)
        )
        ,

    execute: withErrorHandling(async (interaction, config, client) => {
        if (!interaction.inGuild()) {
            throw createError('Mines requires a server', ErrorTypes.VALIDATION, 'Play Mines inside a server.');
        }

        const betInput = interaction.options.getString('bet', true).trim().toLowerCase();
        const mineCount = FIXED_MINE_COUNT;
        const userData = await getEconomyData(client, interaction.guildId, interaction.user.id);
        const availableCash = Math.max(0, Number(userData.wallet) || 0);
        const bet = betInput === 'all' ? Math.min(availableCash, MAX_BET) : Number(betInput);

        if (!Number.isSafeInteger(bet) || bet <= 0) {
            throw createError(
                'Invalid bet',
                ErrorTypes.VALIDATION,
                'Enter a positive whole-number bet, or use **bmine all** to wager your entire cash wallet.'
            );
        }

        if (bet > MAX_BET) {
            throw createError(
                'Bet limit exceeded',
                ErrorTypes.VALIDATION,
                `The maximum Mines bet is **₱${MAX_BET.toLocaleString()}**.`
            );
        }

        if (bet > availableCash) {
            throw createError(
                'Insufficient cash',
                ErrorTypes.VALIDATION,
                `You only have **₱${(userData.wallet || 0).toLocaleString()}** in your cash wallet.`
            );
        }

        await removeMoney(client, interaction.guildId, interaction.user.id, bet, 'wallet');

        const minePositions = new Set();
        while (minePositions.size < mineCount) {
            minePositions.add(Math.floor(Math.random() * BOARD_SIZE));
        }

        const game = {
            id: interaction.id,
            userMention: interaction.user.toString(),
            bet,
            mineCount,
            mines: minePositions,
            revealed: new Set(),
            currentPayout: 0,
            finished: false,
        };

        const message = await interaction.reply({
            flags: MessageFlags.IsComponentsV2,
            components: [buildGameContainer(game)],
            fetchReply: true,
        });

        const collector = message.createMessageComponentCollector({
            time: COLLECTOR_TIME,
            filter: button => button.customId.startsWith(`mines:${game.id}:`),
        });

        collector.on('collect', async button => {
            if (button.user.id !== interaction.user.id) {
                return button.reply({ content: 'This is not your Mines round. Start your own with /mines.', ephemeral: true });
            }

            if (game.finished) {
                return button.reply({ content: 'This round has already ended.', ephemeral: true });
            }

            if (button.customId.endsWith(':cashout')) {
                if (game.revealed.size === 0) {
                    return button.reply({ content: 'Reveal at least one safe tile before cashing out.', ephemeral: true });
                }

                game.finished = true;
                const payout = game.currentPayout;
                await addMoney(client, interaction.guildId, interaction.user.id, payout, 'wallet');
                await recordCommandGame(client, interaction, 'bmine', bet, payout, { detail: `Cashed out · ${game.revealed.size} safe tiles`, safePicks: game.revealed.size });
                collector.stop('cashed_out');

                return button.update({
                    components: [buildGameContainer(game, 'Cashed out!', `You received **₱${payout.toLocaleString()}**. Net: **₱${(payout - bet).toLocaleString()}**.`, true)],
                });
            }

            const index = Number(button.customId.split(':').at(-1));
            if (!Number.isInteger(index) || index < 0 || index >= BOARD_SIZE || game.revealed.has(index)) {
                return button.reply({ content: 'That tile is not available.', ephemeral: true });
            }

            if (game.mines.has(index)) {
                game.finished = true;
                collector.stop('mine_hit');
                await recordCommandGame(client, interaction, 'bmine', bet, 0, { detail: 'Mine hit', status: 'lost' });
                return button.update({
                    components: [buildGameContainer(game, '💥 BOOM! You hit a mine.', `You lost your **₱${bet.toLocaleString()}** bet. Better luck next Soldier.`, true, index)],
                });
            }

            game.revealed.add(index);
            game.currentPayout = Math.floor(bet * getMultiplier(game.revealed.size, mineCount));

            if (game.revealed.size === BOARD_SIZE - mineCount) {
                game.finished = true;
                const payout = game.currentPayout;
                await addMoney(client, interaction.guildId, interaction.user.id, payout, 'wallet');
                await recordCommandGame(client, interaction, 'bmine', bet, payout, { detail: 'Board cleared', safePicks: game.revealed.size });
                collector.stop('board_cleared');
                return button.update({
                    components: [buildGameContainer(game, 'Board cleared!', `All safe tiles found! You received **₱${payout.toLocaleString()}**.`, true)],
                });
            }

            return button.update({
                components: [buildGameContainer(game, 'Safe tile! Keep going or cash out.')],
            });
        });

        collector.on('end', async (_collected, reason) => {
            if (game.finished || reason === 'cashed_out' || reason === 'mine_hit' || reason === 'board_cleared') return;

            game.finished = true;
            try {
                if (game.revealed.size > 0 && game.currentPayout > 0) {
                    await addMoney(client, interaction.guildId, interaction.user.id, game.currentPayout, 'wallet');
                }
                await message.edit({
                    components: [buildGameContainer(game, 'Round expired.', game.revealed.size > 0
                        ? `Your current cash-out of **₱${game.currentPayout.toLocaleString()}** was returned to your wallet.`
                        : 'Your bet was returned because no tile was selected.', true)],
                });
                if (game.revealed.size === 0) {
                    await addMoney(client, interaction.guildId, interaction.user.id, bet, 'wallet');
                }
                const expiredPayout = game.revealed.size > 0 ? game.currentPayout : bet;
                await recordCommandGame(client, interaction, 'bmine', bet, expiredPayout, { detail: game.revealed.size > 0 ? 'Round expired · cash-out returned' : 'Round expired · bet refunded', safePicks: game.revealed.size, refunded: game.revealed.size === 0 });
            } catch (error) {
                console.error('[MINES] Failed to settle expired game:', error);
            }
        });
    }, { command: 'mines' }),
};
