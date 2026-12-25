import { SlashCommandBuilder, EmbedBuilder } from 'discord.js';
import { recordCommandGame } from '../../services/commandGameHistoryService.js';
import { randomInt } from 'node:crypto';
import { getGuildConfig } from '../../services/config/guildConfig.js';
import { getEconomyData, saveEconomyData } from '../../utils/economy.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { createError, ErrorTypes, withErrorHandling } from '../../utils/errorHandler.js';

const activeSpins = new Set();
const DEFAULT_EMOJIS = ['<:fatjerry:1572110023742459974>', '🍉', '💎', '🍒', '<:SundalongCamonaNangaasar:1572130012713193512>'];
const SPIN_DELAY = 650;
const MAX_BET = 250_000;

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const shuffle = items => {
    const result = [...items];
    for (let i = result.length - 1; i > 0; i--) {
        const j = randomInt(i + 1);
        [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
};

const WIN_SYMBOLS = {
    eggplant: { reels: ['🍆', '🍆', '🍆'], multiplier: 1, chance: 20, image: 'https://static.wikia.nocookie.net/owobot/images/5/56/SlotsEggplant.png/revision/latest?cb=20201231080844', label: 'Eggplant' },
    heart: { reels: ['❤️', '❤️', '❤️'], multiplier: 2, chance: 20, image: 'https://static.wikia.nocookie.net/owobot/images/b/bb/SlotsHeart.png/revision/latest?cb=20201231081114', label: 'Heart' },
    star: { reels: ['⭐', '⭐', '⭐'], multiplier: 5, chance: 2.5, label: 'Star' },
    note: { reels: ['💵', '💵', '💵'], multiplier: 4, chance: 5, image: 'https://static.wikia.nocookie.net/owobot/images/0/06/Cowoncy_Note.png/revision/latest/scale-to-width-down/24?cb=20191203153323', label: 'Barracks Cash' },
    owo: { reels: ['<a:Chibi_Camouflage_HipBounce_trans:1572119864196206612>', '<a:Chibi_Camouflage_HipBounce_trans:1572119864196206612>', '<a:Chibi_Camouflage_HipBounce_trans:1572119864196206612>'], multiplier: 10, chance: 1, label: 'Soldier Jackpot' },
};

function createSpin(emojis) {
    // Overall win rate is fixed at 48.5%, including special losing-symbol triples.
    // Regular wins total 47%; four special triples receive 0.375% each (1.5% total).
    const roll = randomInt(100_000);
    const regularOutcomes = [
        { cutoff: 19_381, key: 'eggplant' },
        { cutoff: 38_762, key: 'heart' },
        { cutoff: 41_185, key: 'star' },
        { cutoff: 46_030, key: 'note' },
        { cutoff: 47_000, key: 'owo' },
    ];
    const regularWinner = regularOutcomes.find(item => roll < item.cutoff);
    if (regularWinner) return { ...WIN_SYMBOLS[regularWinner.key], win: true };

    const specialTriples = [
        { start: 47_000, end: 47_375, emoji: '<:fatjerry:1572110023742459974>', multiplier: 3, label: 'Fat Jerry Triple' },
        { start: 47_375, end: 47_750, emoji: '<:SundalongCamonaNangaasar:1572130012713193512>', multiplier: 3, label: 'Uwak Triple' },
        { start: 47_750, end: 48_125, emoji: '🍒', multiplier: 3, label: 'Cherry Triple' },
        { start: 48_125, end: 48_500, emoji: '💎', multiplier: 4, label: 'Diamond Triple' },
    ];
    const special = specialTriples.find(item => roll >= item.start && roll < item.end);
    if (special) {
        return {
            reels: [special.emoji, special.emoji, special.emoji],
            multiplier: special.multiplier,
            chance: 0.375,
            win: true,
            label: special.label,
        };
    }

    // Generate a losing result, avoiding the four reserved triple-win combinations.
    let reels;
    do {
        reels = Array.from({ length: 3 }, () => emojis[randomInt(emojis.length)]);
    } while (
        reels[0] === reels[1] && reels[1] === reels[2] &&
        specialTriples.some(item => item.emoji === reels[0])
    );

    return {
        reels,
        multiplier: 0,
        win: false,
        label: 'No match',
    };
}

function buildReelEmbeds(spin, stoppedCount) {
    const urls = spin.images || (spin.image ? [spin.image, spin.image, spin.image] : []);
    return urls.slice(0, stoppedCount).map((url, index) =>
        new EmbedBuilder().setColor(0x5865F2).setTitle(`Reel ${index + 1}`).setThumbnail(url)
    );
}

function renderSpin(reels, stoppedCount, bet, status) {
    const visible = reels.map((symbol, index) => index < stoppedCount ? symbol : '🎰');
    return [
        '**🎰 BARRACKS SLOTS**',
        `Bet: **₱${bet.toLocaleString()} bCash**`,
        '',
        '╭───────────────╮',
        `│   ${visible.join('  │  ')}   │`,
        '╰───────────────╯',
        '',
        status,
    ].join('\n');
}

export default {
    prefixOnly: true,
    category: 'Economy',
    data: new SlashCommandBuilder()
        .setName('bslot')
        .setDescription('Spin the Barracks slot machine using bCash')
        .addIntegerOption(option =>
            option.setName('bet')
                .setDescription('Amount of bCash to wager')
                .setMinValue(1)
                .setMaxValue(MAX_BET)
                .setRequired(true)
        ),

    execute: withErrorHandling(async (interaction, config, client) => {
        if (!interaction.inGuild()) {
            throw createError('Slots requires a server', ErrorTypes.VALIDATION, 'Use bslot inside a server.');
        }

        const requestedBet = interaction._isPrefixCommand
            ? interaction.options.get('bet')
            : interaction.options.getInteger('bet', true);
        const lockKey = `${interaction.guildId}:${interaction.user.id}`;
        if (activeSpins.has(lockKey)) {
            throw createError('Spin already running', ErrorTypes.RATE_LIMIT, 'Your slot machine is still spinning. Please wait for it to finish.');
        }

        activeSpins.add(lockKey);
        try {
            const [guildConfig, account] = await Promise.all([
                getGuildConfig(client, interaction.guildId),
                getEconomyData(client, interaction.guildId, interaction.user.id),
            ]);
            const wallet = Math.max(0, Number(account?.wallet) || 0);
            const bet = interaction._isPrefixCommand && String(requestedBet).toLowerCase() === 'all'
                ? Math.min(wallet, MAX_BET)
                : Number(requestedBet);
            if (!Number.isSafeInteger(bet) || bet < 1) {
                throw createError('Invalid bet', ErrorTypes.VALIDATION, 'Enter a valid bet amount, or use **bslot all** to wager your entire wallet.');
            }
            if (bet > MAX_BET) {
                throw createError('Bet exceeds maximum', ErrorTypes.VALIDATION, `The maximum bslot bet is **₱${MAX_BET.toLocaleString()} bCash**.`);
            }
            if (bet > wallet) {
                throw createError('Insufficient bCash', ErrorTypes.VALIDATION, `You only have **₱${wallet.toLocaleString()} bCash** in your wallet.`);
            }

            const uwakEmoji = '<:SundalongCamonaNangaasar:1572130012713193512>';
            const configuredEmojis = Array.isArray(guildConfig.slotsEmojis) ? guildConfig.slotsEmojis : DEFAULT_EMOJIS;
            const emojis = [...new Set([
                ...configuredEmojis
                    .filter(emoji => emoji !== '⭐')
                    .map(emoji => emoji === '🍋' ? '<:fatjerry:1572110023742459974>' : emoji),
                uwakEmoji,
            ])];
            if (emojis.length < 3 || emojis.length > 15) {
                throw createError('Slots are not configured', ErrorTypes.CONFIGURATION, 'An admin must configure between 3 and 15 slot emojis in the config wizard.');
            }
            const resolveDiscordEmoji = value => {
                const mention = value.match(/^<a?:[A-Za-z0-9_]{2,32}:(\d{17,20})>$/);
                if (mention) return value;
                const named = value.match(/^:([A-Za-z0-9_]{2,32}):$/);
                if (named) {
                    const found = interaction.guild.emojis.cache.find(
                        emoji => emoji.name?.toLowerCase() === named[1].toLowerCase()
                    );
                    return found ? found.toString() : value;
                }
                return value;
            };
            const spin = createSpin(emojis);
            spin.reels = spin.reels.map(resolveDiscordEmoji);

            const payout = bet * spin.multiplier;
            if (!Number.isSafeInteger(payout) || !Number.isSafeInteger(wallet - bet + payout)) {
                throw createError('Bet is too large', ErrorTypes.VALIDATION, 'That bet is too large to calculate safely.');
            }

            const deferred = await InteractionHelper.safeDefer(interaction);
            if (!deferred) return;

            await InteractionHelper.safeEditReply(interaction, { content: renderSpin(spin.reels, 0, bet, '⏳ Spinning...'), embeds: [] });
            for (let stopped = 1; stopped <= 3; stopped++) {
                await wait(SPIN_DELAY);
                await InteractionHelper.safeEditReply(interaction, {
                    content: renderSpin(spin.reels, stopped, bet, stopped === 3 ? '🎯 Reels stopped!' : '⏳ Spinning...'),
                    embeds: [],
                });
            }

            const latestAccount = await getEconomyData(client, interaction.guildId, interaction.user.id);
            const latestWallet = Math.max(0, Number(latestAccount?.wallet) || 0);
            if (latestWallet < bet) {
                await InteractionHelper.safeEditReply(interaction, {
                    content: renderSpin(spin.reels, 3, bet, '⚠️ Your wallet changed while the reels were spinning. No bet was charged.'),
                });
                return;
            }

            latestAccount.wallet = latestWallet - bet + payout;
            await saveEconomyData(client, interaction.guildId, interaction.user.id, latestAccount);
            await recordCommandGame(client, interaction, 'bslot', bet, payout, { detail: spin.label, reels: spin.reels, multiplier: spin.multiplier });

            const outcome = spin.win
                ? `🎉 **${spin.label}!** You won **₱${payout.toLocaleString()} bCash** (${spin.multiplier}× your bet${spin.chance ? `, ${spin.chance.toFixed(3)}% chance` : ''}).`
                : `💥 **No match.** You lost **₱${bet.toLocaleString()} bCash**.`;
            await InteractionHelper.safeEditReply(interaction, {
                content: renderSpin(spin.reels, 3, bet, outcome),
                embeds: [],
            });
        } finally {
            activeSpins.delete(lockKey);
        }
    }, { command: 'bslot' }),
};
