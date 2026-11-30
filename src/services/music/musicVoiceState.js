import { successEmbed } from '../../utils/embeds.js';
import { getGuildMusicData } from './playerStore.js';
import { applyPause, applyResume, getPlayer, destroyPlayerSession } from './musicActions.js';

export async function handleMusicVoiceState(client, oldState, newState) {
    if (!client.riffy) {
        return;
    }

    const guildId = newState.guild?.id || oldState.guild?.id;
    if (!guildId) {
        return;
    }

    const player = getPlayer(client, guildId);
    if (!player?.voiceChannel) {
        return;
    }

    const voiceChannel = client.channels.cache.get(player.voiceChannel);
    if (!voiceChannel) {
        return;
    }

    const guildData = getGuildMusicData(guildId);
    const humansInChannel = voiceChannel.members.filter((member) => !member.user.bot);
    const hasUsers = humansInChannel.size > 0;

    if (!hasUsers) {
        if (guildData.twentyFourSeven) {
            if (!player.paused && player.playing) {
                guildData.autoPaused = true;
                await applyPause(client, guildId);
                if (guildData.playerChannelId) {
                    const channel = client.channels.cache.get(guildData.playerChannelId);
                    if (channel) {
                        channel.send({ embeds: [successEmbed('Paused', '24/7 is enabled. Voice channel is empty, so music is paused until someone joins.')] }).catch(() => null);
                    }
                }
            }
            return;
        }

        // Default behavior: disconnect as soon as the last human leaves.
        // Only /music 247 enabled should keep the player connected while empty.
        await destroyPlayerSession(client, guildId, player, guildData, { forceDisconnect: true });
        if (guildData.playerChannelId) {
            const channel = client.channels.cache.get(guildData.playerChannelId);
            if (channel) {
                channel.send({ embeds: [successEmbed('Left Voice Channel', 'Everyone left the voice channel. Use /music 247 enabled to keep me connected when empty.')] }).catch(() => null);
            }
        }
        return;
    }

    if (hasUsers && guildData.autoPaused && player.paused) {
        await applyResume(client, guildId);
        guildData.autoPaused = false;
        if (guildData.playerChannelId) {
            const channel = client.channels.cache.get(guildData.playerChannelId);
            if (channel) {
                channel.send({ embeds: [successEmbed('Resumed', 'Someone joined the voice channel. Playback resumed.')] }).catch(() => null);
            }
        }
    }
}
