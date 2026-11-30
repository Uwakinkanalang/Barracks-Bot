import { successEmbed } from '../../utils/embeds.js';
import { getGuildMusicData } from './playerStore.js';
import { applyPause, applyResume, getPlayer, destroyPlayerSession } from './musicActions.js';

const EMPTY_VOICE_DISCONNECT_MS = 60 * 1000;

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

    // Only process voice-state changes affecting the music player's channel.
    if (oldState.channelId !== player.voiceChannel && newState.channelId !== player.voiceChannel) {
        return;
    }

    const voiceChannel = client.channels.cache.get(player.voiceChannel);
    if (!voiceChannel) {
        return;
    }

    const guildData = getGuildMusicData(guildId);
    const humansInChannel = voiceChannel.members.filter((member) => !member.user.bot);
    const hasUsers = humansInChannel.size > 0;

    if (hasUsers) {
        if (guildData.voiceEmptyTimeout) {
            clearTimeout(guildData.voiceEmptyTimeout);
            guildData.voiceEmptyTimeout = null;
        }

        if (guildData.autoPaused && player.paused) {
            await applyResume(client, guildId);
            guildData.autoPaused = false;
            if (guildData.playerChannelId) {
                const channel = client.channels.cache.get(guildData.playerChannelId);
                if (channel) {
                    channel.send({ embeds: [successEmbed('Resumed', 'Someone joined the voice channel. Playback resumed.')] }).catch(() => null);
                }
            }
        }
        return;
    }

    // 24/7 mode intentionally keeps the player connected while the channel is empty.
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

    if (guildData.voiceEmptyTimeout) {
        return;
    }

    const playerVoiceChannelId = player.voiceChannel;
    guildData.voiceEmptyTimeout = setTimeout(async () => {
        guildData.voiceEmptyTimeout = null;

        const currentPlayer = getPlayer(client, guildId);
        if (!currentPlayer || currentPlayer.voiceChannel !== playerVoiceChannelId) {
            return;
        }

        const currentGuildData = getGuildMusicData(guildId);
        // If 24/7 was enabled during the grace period, preserve the connection.
        if (currentGuildData.twentyFourSeven) {
            return;
        }

        const currentVoiceChannel = client.channels.cache.get(playerVoiceChannelId);
        if (!currentVoiceChannel) {
            return;
        }

        const currentHumans = currentVoiceChannel.members.filter((member) => !member.user.bot);
        if (currentHumans.size > 0) {
            return;
        }

        const textChannelId = currentGuildData.playerChannelId || currentPlayer.textChannel;
        await destroyPlayerSession(client, guildId, currentPlayer, currentGuildData, { forceDisconnect: true });

        if (textChannelId) {
            const channel = client.channels.cache.get(textChannelId);
            if (channel) {
                channel.send({
                    embeds: [successEmbed('Left Voice Channel', 'The voice channel was empty for 1 minute. Barracks-Bot has left the call. Enable /music 247 to stay connected when empty.')],
                }).catch(() => null);
            }
        }
    }, EMPTY_VOICE_DISCONNECT_MS);
}
