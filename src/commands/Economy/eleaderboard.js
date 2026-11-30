import { SlashCommandBuilder } from 'discord.js';
import { createEmbed } from '../../utils/embeds.js';
import { withErrorHandling, createError, ErrorTypes } from '../../utils/errorHandler.js';
import { logger } from '../../utils/logger.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { getEconomyPrefix } from '../../utils/database.js';

const ECONOMY_LEADERBOARD_CACHE_TTL_MS = 30000;
const economyLeaderboardCache = new Map();

async function getEconomyLeaderboard(client, guildId) {
    const cached = economyLeaderboardCache.get(guildId);
    if (cached && Date.now() - cached.createdAt < ECONOMY_LEADERBOARD_CACHE_TTL_MS) return cached.promise;

    const promise = (async () => {
        const prefix = getEconomyPrefix(guildId);
        const keys = await client.db.list(prefix);
        const userIds = [...new Set((Array.isArray(keys) ? keys : [])
            .map(key => String(key).startsWith(prefix) ? String(key).slice(prefix.length) : '')
            .filter(Boolean))];
        const rows = [];
        const batchSize = 50;
        for (let offset = 0; offset < userIds.length; offset += batchSize) {
            const batch = userIds.slice(offset, offset + batchSize);
            const values = await Promise.all(batch.map(async userId => {
                const data = await client.db.get(prefix + userId);
                if (!data) return null;
                return { userId, net_worth: (Number(data.wallet) || 0) + (Number(data.bank) || 0) };
            }));
            rows.push(...values.filter(Boolean));
        }
        rows.sort((a, b) => b.net_worth - a.net_worth);
        return rows;
    })();
    economyLeaderboardCache.set(guildId, { createdAt: Date.now(), promise });
    try { return await promise; }
    catch (error) {
        if (economyLeaderboardCache.get(guildId)?.promise === promise) economyLeaderboardCache.delete(guildId);
        throw error;
    }
}

export default {
    data: new SlashCommandBuilder()
        .setName("eleaderboard")
        .setDescription("View the server's top 10 richest users.")
        .setDMPermission(false),

    execute: withErrorHandling(async (interaction, config, client) => {
        const deferred = await InteractionHelper.safeDefer(interaction);
        if (!deferred) return;

            const guildId = interaction.guildId;

            logger.debug(`[ECONOMY] Leaderboard requested`, { guildId });

            const allUserData = await getEconomyLeaderboard(client, guildId);
            if (allUserData.length === 0) {
                throw createError("No economy data found", ErrorTypes.VALIDATION, "No economy data found for this server.");
            }
            const topUsers = allUserData.slice(0, 10);
            const userRank = allUserData.findIndex((u) => u.userId === interaction.user.id) + 1;
            const leaderboardEntries = [];

            for (let i = 0; i < topUsers.length; i++) {
                const user = topUsers[i];
                const rank = i + 1;

                leaderboardEntries.push(
                    `**#${rank}** <@${user.userId}> - 🏦 ${user.net_worth.toLocaleString()}`,
                );
            }

            logger.info(`[ECONOMY] Leaderboard generated`, { 
                guildId, 
                userCount: allUserData.length,
                userRank 
            });

            const description = leaderboardEntries.length > 0
                ? leaderboardEntries.join("\n")
                : "No economy data is available for this server yet.";

            const embed = createEmbed({
                title: `Economy Leaderboard`,
                description,
                footer: `Your Rank: ${userRank > 0 ?`#${userRank}`: "No ranking data available"}`,
            });

            await InteractionHelper.safeEditReply(interaction, { embeds: [embed] });
    }, { command: 'eleaderboard' })
};