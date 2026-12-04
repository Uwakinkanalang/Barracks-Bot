import { SlashCommandBuilder } from 'discord.js';
import { createEmbed } from '../../utils/embeds.js';
import { getEconomyData, getMaxBankCapacity } from '../../utils/economy.js';
import { withErrorHandling, createError, ErrorTypes } from '../../utils/errorHandler.js';
import { logger } from '../../utils/logger.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';

// Dedicated Barracks public balance command.
// This intentionally reads/writes no new storage keys and reuses the existing
// economy data records so every member keeps their current bCash balance.
export default {
    prefixOnly: true,
    data: new SlashCommandBuilder()
        .setName('bcash')
        .setDescription('Check your or another member\'s bCash balance')
        .addUserOption(option =>
            option
                .setName('user')
                .setDescription('Member whose balance you want to view')
                .setRequired(false)
        ),

    execute: withErrorHandling(async (interaction, config, client) => {
        const deferred = await InteractionHelper.safeDefer(interaction);
        if (!deferred) return;

        const targetUser = interaction.options.getUser('user') || interaction.user;
        const guildId = interaction.guildId;

        if (!guildId) {
            throw createError(
                'bCash command used outside a server',
                ErrorTypes.VALIDATION,
                'The bCash command can only be used inside a server.'
            );
        }

        if (targetUser.bot) {
            throw createError(
                'Bot user queried for bCash balance',
                ErrorTypes.VALIDATION,
                'Bots do not have a bCash balance.'
            );
        }

        const userData = await getEconomyData(client, guildId, targetUser.id);
        if (!userData) {
            throw createError(
                'Failed to load existing bCash data',
                ErrorTypes.DATABASE,
                'I could not load your existing bCash data. Please try again later.',
                { userId: targetUser.id, guildId }
            );
        }

        let displayName = targetUser.globalName || targetUser.username;
        try {
            const member = interaction.guild?.members?.cache?.get(targetUser.id)
                || await interaction.guild?.members?.fetch(targetUser.id);
            if (member?.displayName) displayName = member.displayName;
        } catch {
            // Keep the Discord username if the member lookup is unavailable.
        }

        const wallet = Number.isFinite(Number(userData.wallet)) ? Number(userData.wallet) : 0;
        const bank = Number.isFinite(Number(userData.bank)) ? Number(userData.bank) : 0;
        const bankLimit = getMaxBankCapacity(userData);

        const embed = createEmbed({
            title: `${displayName}'s bCash Balance`,
            description: 'Here is the current bCash status for this soldier.',
        })
            .setThumbnail(targetUser.displayAvatarURL({ size: 256 }))
            .addFields(
                { name: '💵 Wallet', value: `₱${wallet.toLocaleString()}`, inline: true },
                { name: '🏦 Bank', value: `₱${bank.toLocaleString()} / ₱${Number(bankLimit).toLocaleString()}`, inline: true },
                { name: '💰 Total', value: `₱${(wallet + bank).toLocaleString()}`, inline: true }
            )
            .setFooter({
                text: `Requested by ${interaction.user.tag || interaction.user.username}`,
                iconURL: interaction.user.displayAvatarURL(),
            });

        logger.info('[ECONOMY] Dedicated bCash balance command completed', {
            guildId,
            requesterId: interaction.user.id,
            targetUserId: targetUser.id,
        });

        await InteractionHelper.safeEditReply(interaction, { embeds: [embed] });
    }, { command: 'bcash' }),
};
