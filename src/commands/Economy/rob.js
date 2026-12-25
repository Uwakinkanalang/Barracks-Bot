import { SlashCommandBuilder } from 'discord.js';
import { successEmbed, warningEmbed, buildUserErrorEmbed } from '../../utils/embeds.js';
import { getEconomyData, saveEconomyData } from '../../utils/economy.js';
import { withErrorHandling, createError, ErrorTypes } from '../../utils/errorHandler.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { BotConfig } from '../../config/bot.js';


async function saveRobberyRecord(client, interaction, victimUser, outcome, amountStolen = 0, fineAmount = 0) {
    const pool = client?.db?.db?.pool;
    if (!pool) return false;
    try {
    await pool.query(`CREATE TABLE IF NOT EXISTS bgames_robbery_history (id VARCHAR(64) PRIMARY KEY, guild_id VARCHAR(20) NOT NULL, robber_id VARCHAR(20) NOT NULL, robber_name VARCHAR(80) NOT NULL, victim_id VARCHAR(20) NOT NULL, victim_name VARCHAR(80) NOT NULL, outcome VARCHAR(16) NOT NULL, amount_stolen BIGINT NOT NULL DEFAULT 0, fine_amount BIGINT NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS bgames_notifications (id VARCHAR(96) PRIMARY KEY, user_id VARCHAR(20) NOT NULL, type VARCHAR(32) NOT NULL, title VARCHAR(160) NOT NULL, message TEXT NOT NULL, data JSONB NOT NULL DEFAULT '{}'::jsonb, read_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    const outcomeText = outcome === 'success'
        ? `stole ₱${Number(amountStolen).toLocaleString()} from you.`
        : outcome === 'blocked'
            ? 'tried to rob you, but your Personal Safe blocked the attempt.'
            : 'tried to rob you but was caught. Your wallet was not affected.';
    await pool.query(
        `INSERT INTO bgames_robbery_history (id,guild_id,robber_id,robber_name,victim_id,victim_name,outcome,amount_stolen,fine_amount)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO NOTHING`,
        [String(interaction.id), String(interaction.guildId || ''), String(interaction.user.id), String(interaction.user.username).slice(0,80),
         String(victimUser.id), String(victimUser.username).slice(0,80), outcome, Math.max(0,Math.trunc(amountStolen)), Math.max(0,Math.trunc(fineAmount))]
    );
    await pool.query(
        `INSERT INTO bgames_notifications (id,user_id,type,title,message,data)
         VALUES ($1,$2,'robbery',$3,$4,$5::jsonb) ON CONFLICT (id) DO NOTHING`,
        [`rob:${interaction.id}`, String(victimUser.id), outcome === 'success' ? 'You were robbed!' : 'Robbery attempt detected',
         `${interaction.user.username} ${outcomeText}`,
         JSON.stringify({ robberyId: String(interaction.id), robberId: String(interaction.user.id), robberName: interaction.user.username, outcome, amountStolen: Number(amountStolen) || 0 })]
    );
    return true;
    } catch (error) {
        console.warn('[B-ROB] Could not save robbery record or notification:', error.message);
        return false;
    }
}

const ROB_COOLDOWN = BotConfig.economy?.cooldowns?.rob ?? 4 * 60 * 60 * 1000;
const BASE_ROB_SUCCESS_CHANCE = BotConfig.economy?.robSuccessRate ?? 0.4;
const ROB_PERCENTAGE = 0.15;
const FINE_PERCENTAGE = 0.1;

export default {
    prefixOnly: true,
    data: new SlashCommandBuilder()
        .setName('rob')
        .setDescription('Attempt to rob another user (very risky)')
        .addUserOption(option =>
            option
                .setName('user')
                .setDescription('User to rob')
                .setRequired(true)
        ),

    execute: withErrorHandling(async (interaction, config, client) => {
        const deferred = await InteractionHelper.safeDefer(interaction);
        if (!deferred) return;
            
            const robberId = interaction.user.id;
            const victimUser = interaction.options.getUser("user");
            const guildId = interaction.guildId;
            const now = Date.now();

            if (robberId === victimUser.id) {
                throw createError(
                    "Cannot rob self",
                    ErrorTypes.VALIDATION,
                    "You cannot rob yourself.",
                    { robberId, victimId: victimUser.id }
                );
            }
            
            if (victimUser.bot) {
                throw createError(
                    "Cannot rob bot",
                    ErrorTypes.VALIDATION,
                    "You cannot rob a bot.",
                    { victimId: victimUser.id, isBot: true }
                );
            }

            const robberData = await getEconomyData(client, guildId, robberId);
            const victimData = await getEconomyData(client, guildId, victimUser.id);
            
            if (!robberData || !victimData) {
                throw createError(
                    "Failed to load economy data",
                    ErrorTypes.DATABASE,
                    "Failed to load economy data. Please try again later.",
                    { robberId: !!robberData, victimId: !!victimData, guildId }
                );
            }
            
            const lastRob = robberData.lastRob || 0;

            if (now < lastRob + ROB_COOLDOWN) {
                const remaining = lastRob + ROB_COOLDOWN - now;
                const hours = Math.floor(remaining / (1000 * 60 * 60));
                const minutes = Math.floor((remaining % (1000 * 60 * 60)) / (1000 * 60));

                throw createError(
                    "Robbery cooldown active",
                    ErrorTypes.RATE_LIMIT,
                    `You need to lay low. Wait **${hours}h ${minutes}m** before attempting another robbery.`,
                    { remaining, hours, minutes, cooldownType: 'rob' }
                );
            }

            if (victimData.wallet < 500) {
                throw createError(
                    "Victim too poor",
                    ErrorTypes.VALIDATION,
                    `${victimUser.username} is too poor. They need at least ₱500 cash to be worth robbing.`,
                    { victimWallet: victimData.wallet, required: 500 }
                );
            }

            const hasSafe = victimData.inventory["personal_safe"] || 0;

            if (hasSafe > 0) {
                robberData.lastRob = now;
                await saveEconomyData(client, guildId, robberId, robberData);
                await saveRobberyRecord(client, interaction, victimUser, 'blocked');

                return await InteractionHelper.safeEditReply(interaction, {
                    embeds: [
                        warningEmbed(
                            'Robbery Blocked',
                            `${victimUser.username} was prepared! Your attempt failed because they own a **Personal Safe**. You got away clean but didn't gain anything.`
                        )
                    ],
                });
            }

            const isSuccessful = Math.random() < BASE_ROB_SUCCESS_CHANCE;
            let resultEmbed;
            let amountStolen = 0;
            let fineAmount = 0;

            if (isSuccessful) {
                amountStolen = Math.floor(victimData.wallet * ROB_PERCENTAGE);

                robberData.wallet = (robberData.wallet || 0) + amountStolen;
                victimData.wallet = (victimData.wallet || 0) - amountStolen;

                resultEmbed = successEmbed(
                    'Robbery Successful',
                    `You successfully stole **₱${amountStolen.toLocaleString()}** from ${victimUser.username}!`
                );
            } else {
                fineAmount = Math.floor((robberData.wallet || 0) * FINE_PERCENTAGE);

                if ((robberData.wallet || 0) < fineAmount) {
                    robberData.wallet = 0;
                } else {
                    robberData.wallet = (robberData.wallet || 0) - fineAmount;
                }

                resultEmbed = buildUserErrorEmbed(
                    'unknown',
                    `You failed the robbery and were caught! You were fined **₱${fineAmount.toLocaleString()}** of your own cash.`,
                    { titleOverride: 'Robbery Failed' }
                );
            }

            robberData.lastRob = now;

            // The victim first: the robber may only get what was really taken.
            if (amountStolen > 0) {
                await saveEconomyData(client, guildId, victimUser.id, victimData);
            }
            try {
                await saveEconomyData(client, guildId, robberId, robberData, { takeWhatIsLeft: !isSuccessful });
            } catch (error) {
                if (amountStolen > 0) {
                    victimData.wallet += amountStolen;
                    await saveEconomyData(client, guildId, victimUser.id, victimData);
                }
                throw error;
            }
            const robberyOutcome = isSuccessful ? 'success' : 'failed';
            await saveRobberyRecord(client, interaction, victimUser, robberyOutcome, amountStolen, fineAmount);

            resultEmbed
                .addFields(
                    {
                        name: `Your New Cash (${interaction.user.username})`,
                        value: `₱${robberData.wallet.toLocaleString()}`,
                        inline: true,
                    },
                    {
                        name: `Victim's New Cash (${victimUser.username})`,
                        value: `₱${victimData.wallet.toLocaleString()}`,
                        inline: true,
                    },
                )
                .setFooter({ text: `Next robbery available in ${Math.ceil(ROB_COOLDOWN / (60 * 60 * 1000))} hours.` });

            await InteractionHelper.safeEditReply(interaction, { embeds: [resultEmbed] });
    }, { command: 'rob' })
};