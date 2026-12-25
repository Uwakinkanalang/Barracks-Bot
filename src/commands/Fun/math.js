import { EmbedBuilder, SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { getEconomyData, saveEconomyData } from '../../utils/economy.js';

const EASY_REWARD = 50000;
const HARD_REWARD = 100000;
const TIME_LIMIT = 30_000;
const HARD_TIME_LIMIT = 60_000;
const activeGames = new Set();

const operations = {
    add: { symbol: '+', calculate: (a, b) => a + b },
    subtract: { symbol: '−', calculate: (a, b) => a - b },
    multiply: { symbol: '×', calculate: (a, b) => a * b },
    divide: { symbol: '÷', calculate: (a, b) => a / b },
};

function createHardQuestion() {
    const type = Math.floor(Math.random() * 4);
    let a, b, c, question, answer;
    if (type === 0) {
        a = Math.floor(Math.random() * 41) + 10;
        b = Math.floor(Math.random() * 31) + 10;
        c = Math.floor(Math.random() * 90) + 10;
        question = `${a} × ${b} + ${c}`;
        answer = a * b + c;
    } else if (type === 1) {
        a = Math.floor(Math.random() * 41) + 20;
        b = Math.floor(Math.random() * 31) + 10;
        c = Math.floor(Math.random() * 90) + 10;
        question = `${a} × ${b} − ${c}`;
        answer = a * b - c;
    } else if (type === 2) {
        a = Math.floor(Math.random() * 41) + 10;
        b = Math.floor(Math.random() * 41) + 10;
        c = Math.floor(Math.random() * 15) + 2;
        question = `(${a} + ${b}) × ${c}`;
        answer = (a + b) * c;
    } else {
        c = Math.floor(Math.random() * 15) + 2;
        const quotient = Math.floor(Math.random() * 31) + 10;
        a = c * quotient;
        b = Math.floor(Math.random() * 21) + 5;
        question = `${a} × ${b} ÷ ${c}`;
        answer = (a * b) / c;
    }
    return { question, answer };
}

function createQuestion(operationKey) {
    const keys = Object.keys(operations);
    const selected = operationKey && operationKey !== 'random'
        ? operationKey
        : keys[Math.floor(Math.random() * keys.length)];

    let a;
    let b;
    switch (selected) {
        case 'add':
            a = Math.floor(Math.random() * 50) + 1;
            b = Math.floor(Math.random() * 50) + 1;
            break;
        case 'subtract':
            a = Math.floor(Math.random() * 50) + 1;
            b = Math.floor(Math.random() * (a + 1));
            break;
        case 'multiply':
            a = Math.floor(Math.random() * 11) + 2;
            b = Math.floor(Math.random() * 11) + 2;
            break;
        case 'divide':
            b = Math.floor(Math.random() * 11) + 2;
            const quotient = Math.floor(Math.random() * 11) + 2;
            a = b * quotient;
            break;
        default:
            return createQuestion('random');
    }

    return { question: `${a} ${operations[selected].symbol} ${b}`, answer: operations[selected].calculate(a, b) };
}

export default {
    prefixOnly: true,
    category: 'fun',
    data: new SlashCommandBuilder()
        .setName('math')
        .setDescription('Start a math challenge for the server')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .addStringOption(option =>
            option.setName('operation')
                .setDescription('Choose a math operation or random')
                .setRequired(false)
                .addChoices(
                    { name: 'Random', value: 'random' },
                    { name: 'Addition', value: 'add' },
                    { name: 'Subtraction', value: 'subtract' },
                    { name: 'Multiplication', value: 'multiply' },
                    { name: 'Division', value: 'divide' },
                )
        ),

    async execute(interaction, config, client) {
        if (!interaction.guild || !interaction.channel) {
            const payload = { content: 'This command can only be used in a server.' };
            return interaction._isPrefixCommand ? interaction.reply(payload) : interaction.reply({ ...payload, ephemeral: true });
        }

        if (!client?.db) {
            const payload = { content: 'The economy database is currently unavailable. Please try again later.' };
            return interaction._isPrefixCommand ? interaction.reply(payload) : interaction.reply({ ...payload, ephemeral: true });
        }

        const gameKey = interaction.channel.id;
        if (activeGames.has(gameKey)) {
            const payload = { content: 'A math challenge is already active in this channel. Solve it first!' };
            return interaction._isPrefixCommand ? interaction.reply(payload) : interaction.reply({ ...payload, ephemeral: true });
        }

        const isHard = interaction._isPrefixCommand && interaction._prefixArgs?.[0]?.toLowerCase() === 'hard';
        const operation = interaction.options?.getString('operation') ?? null;
        const { question, answer } = isHard ? createHardQuestion() : createQuestion(operation);
        const timeLimit = isHard ? HARD_TIME_LIMIT : TIME_LIMIT;
        const reward = isHard ? HARD_REWARD : EASY_REWARD;
        activeGames.add(gameKey);

        const embed = new EmbedBuilder()
            .setColor(0xD4AF37)
            .setTitle(isHard ? '🔥 BARRACKS HARD MATH CHALLENGE' : '🧮 BARRACKS MATH CHALLENGE')
            .setThumbnail('https://cdn.discordapp.com/attachments/1572883657440366673/1572883699018633256/Logo_ng_Math_Barracks_na_Militar.png?ex=6afffd98&is=6afeac18&hm=279952d6d94923ab5f4794f7d8be1f7ba5bef98d639c11726a215c6a7eb37e33&')
            .setDescription(`Solve this ${isHard ? '**HARD** ' : ''}question to earn **₱${reward.toLocaleString()} bCash**!\n\n## ${question}\n\nYou have **${isHard ? '60' : '30'} seconds**. The first correct answer wins!`)
            .setFooter({ text: 'Type your answer in this channel.' });


        try {
            if (interaction._isPrefixCommand) {
                await interaction.reply({ embeds: [embed] });
            } else {
                await interaction.reply({ embeds: [embed] });
            }

            const collector = interaction.channel.createMessageCollector({
                filter: message => !message.author.bot && /^-?\d+$/.test(message.content.trim()),
                time: timeLimit,
            });

            collector.on('collect', async message => {
                if (Number(message.content.trim()) !== answer) {
                    await message.react('❌').catch(() => {});
                    return;
                }

                collector.stop('answered');
                try {
                    const userData = await getEconomyData(client, interaction.guildId, message.author.id);
                    if (!userData) throw new Error('Could not load player economy data.');
                    userData.wallet = (Number(userData.wallet) || 0) + reward;
                    await saveEconomyData(client, interaction.guildId, message.author.id, userData);

                    const winEmbed = new EmbedBuilder()
                        .setColor(0x2ECC71)
                        .setTitle('✅ CORRECT ANSWER!')
                        .setDescription(`<@${message.author.id}> solved **${question}** correctly!

The correct answer was **${answer}**.

You earned **₱${reward.toLocaleString()} bCash**!`)
                        .setThumbnail(message.member?.displayAvatarURL({ extension: 'png', size: 256 }) || message.author.displayAvatarURL({ extension: 'png', size: 256 }))
                        .setFooter({ text: `New wallet balance: ₱${Number(userData.wallet).toLocaleString()}` });
                    await message.reply({ embeds: [winEmbed] });
                } catch (error) {
                    await message.reply('Your answer was correct, but I could not update your bCash. Please contact an administrator.').catch(() => {});
                    console.error('[math] Failed to award bCash:', error);
                }
            });

            collector.on('end', async (_collected, reason) => {
                activeGames.delete(gameKey);
                if (reason !== 'answered') {
                    const timeoutEmbed = new EmbedBuilder()
                        .setColor(0xE74C3C)
                        .setTitle('⏰ TIME’S UP!')
                        .setDescription(`No one managed to solve it in time!\n\nThe correct answer was **${answer}**.\n\nBetter luck next round, soldiers! 🫡`);
                    await interaction.channel.send({ embeds: [timeoutEmbed] }).catch(() => {});
                }
            });
        } catch (error) {
            activeGames.delete(gameKey);
            throw error;
        }
    },
};
