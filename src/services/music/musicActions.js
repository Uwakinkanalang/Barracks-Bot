import { once } from 'node:events';
import { MessageFlags, PermissionFlagsBits } from 'discord.js';
import { successEmbed } from '../../utils/embeds.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { botHasPermission } from '../../utils/permissionGuard.js';
import { TitanBotError, ErrorTypes } from '../../utils/errorHandler.js';
import { getGuildMusicData, clearUpdateInterval } from './playerStore.js';
import { canControlMusic, requireVoiceChannel, VOICE_CHANNEL_DENIAL } from './permissions.js';
import {
    buildNowPlayingEmbed,
    buildQueueEmbed,
    buildQueuePaginationRow,
    getQueuePageSize,
} from './musicEmbeds.js';
import { refreshPlayerMessage } from './playerHandler.js';
import { releaseMusicPoolSession } from './poolCoordinator.js';
import { fetchPublicSpotifyPlaylist, getSpotifyPlaylistId, fetchPublicSpotifyTrack, getSpotifyTrackId, resolveSpotifyShortLink } from './spotifyPlaylist.js';

const PLAYER_CONNECT_TIMEOUT_MS = 12_000;

function getConnectedLavalinkNodes(client) {
    if (!client.riffy?.nodeMap) {
        return [];
    }

    return [...client.riffy.nodeMap.values()].filter((node) => node.connected);
}

export function assertLavalinkNodeAvailable(client) {
    if (!getConnectedLavalinkNodes(client).length) {
        throw new TitanBotError(
            'Lavalink unavailable',
            ErrorTypes.CONFIGURATION,
            'Music is temporarily unavailable — no Lavalink nodes are connected. Try again shortly or configure your own Lavalink server.',
        );
    }
}

function assertBotVoicePermissions(channel) {
    if (!channel) {
        throw new TitanBotError(
            'Voice channel unavailable',
            ErrorTypes.CONFIGURATION,
            'Could not access that voice channel.',
        );
    }

    if (!botHasPermission(channel, [PermissionFlagsBits.Connect, PermissionFlagsBits.Speak])) {
        throw new TitanBotError(
            'Missing voice permissions',
            ErrorTypes.PERMISSION,
            'I need **Connect** and **Speak** permissions in your voice channel.',
        );
    }
}

async function waitForPlayerConnection(player) {
    if (player.connected) {
        return;
    }

    try {
        await player.connection.resolve();
    } catch {
        // Fall through to event-based wait below.
    }

    if (player.connected) {
        return;
    }

    try {
        await once(player, 'connectionRestored', {
            signal: AbortSignal.timeout(PLAYER_CONNECT_TIMEOUT_MS),
        });
    } catch {
        // Timed out waiting for Lavalink to confirm the voice session.
    }

    if (!player.connected) {
        throw new TitanBotError(
            'Voice connection failed',
            ErrorTypes.CONFIGURATION,
            'Could not connect to the voice channel. Ensure Lavalink is online, the bot has Connect and Speak permissions, then try again.',
        );
    }
}

async function startPlayback(player) {
    await waitForPlayerConnection(player);
    await player.play();
}

export function getPlayer(client, guildId) {
    return client.riffy?.players?.get(guildId) || null;
}

export function assertRiffyAvailable(client) {
    if (!client.riffy) {
        throw new TitanBotError(
            'Lavalink not configured',
            ErrorTypes.CONFIGURATION,
            'Music is unavailable — Lavalink is not configured.',
        );
    }
}

export function assertInVoice(member) {
    if (!requireVoiceChannel(member)) {
        throw new TitanBotError(
            'Not in voice channel',
            ErrorTypes.USER_INPUT,
            'You need to be in a voice channel.',
        );
    }
}

export function assertCanControl(member, player) {
    if (!canControlMusic(member, player)) {
        throw new TitanBotError(
            'Wrong voice channel',
            ErrorTypes.PERMISSION,
            VOICE_CHANNEL_DENIAL,
        );
    }
}

export async function ensurePlayer(client, interaction) {
    assertRiffyAvailable(client);
    assertLavalinkNodeAvailable(client);
    assertInVoice(interaction.member);

    const guildId = interaction.guild.id;
    const guildData = getGuildMusicData(guildId);
    const requestedVoiceChannelId = interaction.member.voice.channel.id;
    let player = getPlayer(client, guildId);

    // Riffy keeps one player per guild per bot. If that player is idle in an
    // old voice channel, safely recreate it in the requester's channel.
    // Never move or destroy a player that is actively playing or queued.
    if (player && player.voiceChannel !== requestedVoiceChannelId) {
        const hasActivePlayback = Boolean(player.playing || player.paused || player.current || player.queue?.length);
        if (hasActivePlayback) {
            assertCanControl(interaction.member, player);
        }
        try {
            player.destroy();
        } catch {
            // Player may already be disconnected.
        }
        player = null;
    }

    if (!player) {
        player = client.riffy.createConnection({
            guildId,
            voiceChannel: requestedVoiceChannelId,
            textChannel: interaction.channel.id,
            deaf: true,
        });
        guildData.playerChannelId = interaction.channel.id;
    }

    player.setVolume(guildData.volume);
    return { player, guildData };
}

function isDuplicateTrack(player, track) {
    const uri = track?.info?.uri;
    if (!uri) {
        return false;
    }
    if (player.current?.info?.uri === uri) {
        return true;
    }
    return player.queue.some((existing) => existing.info?.uri === uri);
}

export async function joinVoiceChannel(client, interaction) {
    assertRiffyAvailable(client);
    assertInVoice(interaction.member);

    const guildId = interaction.guild.id;
    const guildData = getGuildMusicData(guildId);
    const channel = interaction.member.voice.channel;
    assertBotVoicePermissions(channel);
    let player = getPlayer(client, guildId);

    if (player && player.voiceChannel !== channel.id) {
        try {
            player.destroy();
        } catch {
            // player may already be gone
        }
        player = null;
    }

    if (!player) {
        player = client.riffy.createConnection({
            guildId,
            voiceChannel: channel.id,
            textChannel: interaction.channel.id,
            deaf: true,
        });
        guildData.playerChannelId = interaction.channel.id;
    }

    player.setVolume(guildData.volume);

    return successEmbed(
        'Joined Voice Channel',
        `Connected to **${channel.name}**. Use /play to start music, or /music for playback controls.`,
    );
}

export async function playQuery(client, interaction, query) {
    try {
        query = await resolveSpotifyShortLink(query);
    } catch (error) {
        throw new TitanBotError('Spotify link lookup failed', ErrorTypes.USER_INPUT, error.message || 'Could not resolve that Spotify short link.');
    }
    const { player, guildData } = await ensurePlayer(client, interaction);
    // Only members in the bot's current voice channel may add tracks.
    assertCanControl(interaction.member, player);

    const spotifyTrackId = getSpotifyTrackId(query);
    if (spotifyTrackId) {
        let spotifyTrack;
        try {
            spotifyTrack = await fetchPublicSpotifyTrack(query);
        } catch (error) {
            throw new TitanBotError('Spotify track lookup failed', ErrorTypes.USER_INPUT, error.message || 'Could not read that public Spotify track.');
        }
        let result;
        try {
            result = await client.riffy.resolve({
                query: 'ytmsearch:' + spotifyTrack.title + ' ' + spotifyTrack.artist,
                requester: interaction.user,
            });
        } catch {
            throw new TitanBotError('Track unavailable', ErrorTypes.USER_INPUT, 'I found the Spotify track, but could not find a playable YouTube Music match.');
        }
        const track = result?.tracks?.[0];
        if (!track || !['search', 'track', 'SEARCH_RESULT', 'TRACK_LOADED'].includes(result.loadType)) {
            throw new TitanBotError('Track unavailable', ErrorTypes.USER_INPUT, 'I found **' + spotifyTrack.title + '** by **' + spotifyTrack.artist + '** on Spotify, but could not find a playable YouTube Music match.');
        }
        if (isDuplicateTrack(player, track)) {
            throw new TitanBotError('Duplicate track', ErrorTypes.USER_INPUT, '**' + track.info.title + '** is already in the queue or playing.');
        }
        track.info.requester = interaction.user;
        const willPlayNow = !player.playing && !player.paused;
        player.queue.add(track);
        const queuePosition = player.queue.length;
        if (willPlayNow) await startPlayback(player);
        return {
            embed: successEmbed(
                willPlayNow ? 'Now Playing' : 'Spotify Track Added',
                '**' + track.info.title + '**\\n' + track.info.author +
                (willPlayNow ? '' : '\\nPosition: #' + queuePosition + ' in queue'),
            ),
        };
    }

    const spotifyPlaylistId = getSpotifyPlaylistId(query);
    if (spotifyPlaylistId) {
        const playlist = await fetchPublicSpotifyPlaylist(query);
        const resolved = new Array(playlist.tracks.length);
        let nextIndex = 0;
        const workers = Array.from({ length: Math.min(4, playlist.tracks.length) }, async () => {
            while (nextIndex < playlist.tracks.length) {
                const index = nextIndex++;
                const item = playlist.tracks[index];
                try {
                    const result = await client.riffy.resolve({
                        query: 'ytmsearch:' + item.title + ' ' + item.artist,
                        requester: interaction.user,
                    });
                    const track = result?.tracks?.[0];
                    if (track && ['search', 'track', 'SEARCH_RESULT', 'TRACK_LOADED'].includes(result.loadType)) {
                        track.info.requester = interaction.user;
                        resolved[index] = track;
                    }
                } catch {
                    // Continue if an individual YouTube Music match is unavailable.
                }
            }
        });
        await Promise.all(workers);

        let added = 0;
        let skipped = 0;
        for (const track of resolved) {
            if (!track || isDuplicateTrack(player, track)) {
                skipped += 1;
                continue;
            }
            player.queue.add(track);
            added += 1;
        }

        if (!added) {
            throw new TitanBotError(
                'No playable tracks',
                ErrorTypes.USER_INPUT,
                'I could read the Spotify playlist, but could not find playable YouTube Music matches for its tracks.',
            );
        }

        if (!player.playing && !player.paused) {
            await startPlayback(player);
        }

        return {
            embed: successEmbed(
                'Spotify Playlist Added',
                '**' + playlist.name + '**\nAdded **' + added + '** of **' + playlist.tracks.length + '** tracks.' +
                (skipped ? '\nSkipped **' + skipped + '** unavailable or duplicate tracks.' : '') +
                (playlist.truncated ? '\nOnly the first 100 tracks were loaded.' : ''),
            ),
        };
    }

    const result = await client.riffy.resolve({
        query,
        requester: interaction.user,
    });

    const { loadType, tracks, playlistInfo } = result;

    if (loadType === 'playlist' || loadType === 'PLAYLIST_LOADED') {
        let added = 0;
        let skipped = 0;

        for (const track of tracks) {
            track.info.requester = interaction.user;
            if (isDuplicateTrack(player, track)) {
                skipped += 1;
                continue;
            }
            player.queue.add(track);
            added += 1;
        }

        if (!player.playing && !player.paused) {
            await startPlayback(player);
        }

        return {
            embed: successEmbed(
                'Playlist Added',
                '**' + (playlistInfo?.name || 'Playlist') + '**\nAdded ' + added + ' of ' + tracks.length + ' track(s).' +
                (skipped ? ' Skipped ' + skipped + ' duplicate(s).' : ''),
            ),
        };
    }

    if (
        loadType === 'search'
        || loadType === 'track'
        || loadType === 'SEARCH_RESULT'
        || loadType === 'TRACK_LOADED'
    ) {
        const track = tracks?.[0];
        if (!track) {
            throw new TitanBotError('No results', ErrorTypes.USER_INPUT, 'No results found for that query.');
        }

        if (isDuplicateTrack(player, track)) {
            throw new TitanBotError(
                'Duplicate track',
                ErrorTypes.USER_INPUT,
                '**' + track.info.title + '** is already in the queue or playing.',
            );
        }

        track.info.requester = interaction.user;

        const willPlayNow = !player.playing && !player.paused;
        player.queue.add(track);
        const queuePosition = player.queue.length;

        if (willPlayNow) {
            await startPlayback(player);
        }

        return {
            embed: successEmbed(
                willPlayNow ? 'Now Playing' : 'Track Added',
                willPlayNow
                    ? '**' + track.info.title + '**\n' + track.info.author
                    : '**' + track.info.title + '**\n' + track.info.author + '\nPosition: #' + queuePosition + ' in queue',
            ),
        };
    }

    throw new TitanBotError('No results', ErrorTypes.USER_INPUT, 'No results found. (loadType: ' + loadType + ')');
}

export async function playNowQuery(client, interaction, query) {
    const { player } = await ensurePlayer(client, interaction);
    const result = await client.riffy.resolve({ query: String(query || '').trim(), requester: interaction.user });
    const track = result?.tracks?.[0];
    if (!track || !['search', 'track', 'SEARCH_RESULT', 'TRACK_LOADED'].includes(result.loadType)) {
        throw new TitanBotError('No results', ErrorTypes.USER_INPUT, 'No playable track was found for that song.');
    }
    track.info.requester = interaction.user;
    player.queue.clear();
    player.queue.add(track);
    if (player.current || player.playing || player.paused) {
        if (player.loop === 'track') player.setLoop('none');
        player.stop();
    } else {
        await startPlayback(player);
    }
    return {
        embed: successEmbed('Now Playing', '**' + (track.info.title || 'Selected track') + '**\\n' + (track.info.author || '')),
    };
}

export async function skipTrack(client, interaction) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player?.current) {
        throw new TitanBotError('No player', ErrorTypes.USER_INPUT, 'Nothing is playing right now.');
    }
    assertCanControl(interaction.member, player);
    const title = player.current.info?.title || 'Unknown';
    // Under track-loop, stop() would replay the same track. Clear it so the skip
    // advances; trackStart re-applies the stored loop mode to the next track.
    if (player.loop === 'track') {
        player.setLoop('none');
    }
    player.stop();
    return successEmbed('Skipped', `Skipped **${title}**.`);
}

export async function stopPlayback(client, interaction) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player) {
        throw new TitanBotError('No player', ErrorTypes.USER_INPUT, 'No active music player.');
    }
    assertCanControl(interaction.member, player);

    const guildData = getGuildMusicData(interaction.guild.id);
    const queueLength = player.queue?.length || 0;

    if (queueLength >= 5 && guildData.stopConfirmPending !== interaction.user.id) {
        guildData.stopConfirmPending = interaction.user.id;
        setTimeout(() => {
            if (guildData.stopConfirmPending === interaction.user.id) {
                guildData.stopConfirmPending = null;
            }
        }, 15000);
        return successEmbed(
            'Confirm Stop',
            `There are **${queueLength}** tracks in the queue. Run **/music stop** again within 15 seconds to confirm.`,
        );
    }

    guildData.stopConfirmPending = null;
    await destroyPlayerSession(client, interaction.guild.id, player, guildData);
    return successEmbed('Stopped', 'Playback stopped and the queue was cleared.');
}

export async function applyPause(client, guildId) {
    const player = getPlayer(client, guildId);
    if (!player?.current || player.paused) {
        return false;
    }

    player.pause(true);
    await refreshPlayerMessage(client, guildId);
    return true;
}

export async function applyResume(client, guildId) {
    const player = getPlayer(client, guildId);
    if (!player?.current || !player.paused) {
        return false;
    }

    player.pause(false);
    await refreshPlayerMessage(client, guildId);
    return true;
}

export async function pausePlayback(client, interaction) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player?.current) {
        throw new TitanBotError('No player', ErrorTypes.USER_INPUT, 'Nothing is playing right now.');
    }
    assertCanControl(interaction.member, player);

    if (player.paused) {
        throw new TitanBotError('Already paused', ErrorTypes.USER_INPUT, 'Playback is already paused.');
    }

    await applyPause(client, interaction.guild.id);
    return successEmbed('Paused', 'Playback paused.');
}

export async function resumePlayback(client, interaction) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player?.current) {
        throw new TitanBotError('No player', ErrorTypes.USER_INPUT, 'Nothing is playing right now.');
    }
    assertCanControl(interaction.member, player);

    if (!player.paused) {
        throw new TitanBotError('Not paused', ErrorTypes.USER_INPUT, 'Playback is not paused.');
    }

    await applyResume(client, interaction.guild.id);
    return successEmbed('Resumed', 'Playback resumed.');
}

export async function shuffleQueue(client, interaction) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player?.queue?.length) {
        throw new TitanBotError('Empty queue', ErrorTypes.USER_INPUT, 'The queue is empty.');
    }
    assertCanControl(interaction.member, player);
    player.queue.shuffle();
    getGuildMusicData(interaction.guild.id).shuffle = true;
    await refreshPlayerMessage(client, interaction.guild.id);
    return successEmbed('Shuffled', 'The queue has been shuffled.');
}

export async function setLoopMode(client, interaction, mode) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player) {
        throw new TitanBotError('No player', ErrorTypes.USER_INPUT, 'No active music player.');
    }
    assertCanControl(interaction.member, player);

    const guildData = getGuildMusicData(interaction.guild.id);
    guildData.loop = mode;
    player.setLoop(mode);

    const labels = { none: 'Off', track: 'Track', queue: 'Queue' };
    await refreshPlayerMessage(client, interaction.guild.id);
    return successEmbed('Loop Updated', `Loop mode set to **${labels[mode] || mode}**.`);
}

export async function toggleLoop(client, interaction) {
    const guildData = getGuildMusicData(interaction.guild.id);
    const next = guildData.loop === 'none' ? 'track' : guildData.loop === 'track' ? 'queue' : 'none';
    return setLoopMode(client, interaction, next);
}

export async function setVolume(client, interaction, volume) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player) {
        throw new TitanBotError('No player', ErrorTypes.USER_INPUT, 'No active music player.');
    }
    assertCanControl(interaction.member, player);

    const guildData = getGuildMusicData(interaction.guild.id);
    guildData.volume = Math.max(0, Math.min(100, volume));
    player.setVolume(guildData.volume);
    await refreshPlayerMessage(client, interaction.guild.id);
    return successEmbed('Volume Updated', `Volume set to **${guildData.volume}%**.`);
}

export async function adjustVolume(client, interaction, delta) {
    const guildData = getGuildMusicData(interaction.guild.id);
    return setVolume(client, interaction, guildData.volume + delta);
}

export async function seekTrack(client, interaction, seconds) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player?.current) {
        throw new TitanBotError('No player', ErrorTypes.USER_INPUT, 'Nothing is playing right now.');
    }
    assertCanControl(interaction.member, player);

    const info = player.current.info || {};
    if (info.isStream || info.isSeekable === false) {
        throw new TitanBotError(
            'Not seekable',
            ErrorTypes.USER_INPUT,
            'This track cannot be seeked (it may be a live stream).',
        );
    }

    const position = Math.max(0, seconds * 1000);
    if (info.length && position > info.length) {
        throw new TitanBotError(
            'Seek out of range',
            ErrorTypes.USER_INPUT,
            `You can only seek up to ${Math.floor(info.length / 1000)}s for this track.`,
        );
    }

    player.seek(position);
    await refreshPlayerMessage(client, interaction.guild.id);
    return successEmbed('Seeked', `Seeked to **${seconds}s**.`);
}

export async function removeFromQueue(client, interaction, index) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player?.queue?.length) {
        throw new TitanBotError('Empty queue', ErrorTypes.USER_INPUT, 'The queue is empty.');
    }
    assertCanControl(interaction.member, player);

    const queueIndex = index - 1;
    if (queueIndex < 0 || queueIndex >= player.queue.length) {
        throw new TitanBotError('Invalid index', ErrorTypes.USER_INPUT, `Invalid queue position. Queue has ${player.queue.length} track(s).`);
    }

    const removed = player.queue[queueIndex];
    player.queue.remove(queueIndex);
    await refreshPlayerMessage(client, interaction.guild.id);
    return successEmbed('Removed', `Removed **${removed.info?.title || 'track'}** from the queue.`);
}

export async function moveInQueue(client, interaction, from, to) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player?.queue?.length) {
        throw new TitanBotError('Empty queue', ErrorTypes.USER_INPUT, 'The queue is empty.');
    }
    assertCanControl(interaction.member, player);

    const fromIndex = from - 1;
    const toIndex = to - 1;
    if (fromIndex < 0 || fromIndex >= player.queue.length || toIndex < 0 || toIndex >= player.queue.length) {
        throw new TitanBotError('Invalid index', ErrorTypes.USER_INPUT, 'Invalid queue positions.');
    }

    const track = player.queue[fromIndex];
    player.queue.remove(fromIndex);
    player.queue.splice(toIndex, 0, track);
    await refreshPlayerMessage(client, interaction.guild.id);
    return successEmbed('Moved', `Moved **${track.info?.title || 'track'}** to position #${to}.`);
}

export async function clearQueue(client, interaction) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player?.queue?.length) {
        throw new TitanBotError('Empty queue', ErrorTypes.USER_INPUT, 'The queue is already empty.');
    }
    assertCanControl(interaction.member, player);
    player.queue.clear();
    await refreshPlayerMessage(client, interaction.guild.id);
    return successEmbed('Queue Cleared', 'All queued tracks were removed.');
}

export async function setTwentyFourSeven(client, interaction, enabled) {
    const guildId = interaction.guild.id;
    const guildData = getGuildMusicData(guildId);
    guildData.twentyFourSeven = enabled;

    if (enabled && guildData.voiceEmptyTimeout) {
        clearTimeout(guildData.voiceEmptyTimeout);
        guildData.voiceEmptyTimeout = null;
    }

    if (!enabled) {
        if (guildData.idleTimeout) {
            clearTimeout(guildData.idleTimeout);
            guildData.idleTimeout = null;
        }

        const player = getPlayer(client, guildId);
        const voiceChannel = player?.voiceChannel
            ? interaction.guild.channels.cache.get(player.voiceChannel)
            : null;
        const humans = voiceChannel?.members?.filter((member) => !member.user.bot);

        // Turning 24/7 off while already alone must start the empty-channel
        // grace period immediately; no later voice-state event is guaranteed.
        if (player && voiceChannel && !humans?.size && !guildData.voiceEmptyTimeout) {
            const playerVoiceChannelId = player.voiceChannel;
            guildData.voiceEmptyTimeout = setTimeout(async () => {
                guildData.voiceEmptyTimeout = null;

                const currentGuildData = getGuildMusicData(guildId);
                if (currentGuildData.twentyFourSeven) return;

                const currentPlayer = getPlayer(client, guildId);
                if (!currentPlayer || currentPlayer.voiceChannel !== playerVoiceChannelId) return;

                const currentVoiceChannel = client.channels.cache.get(playerVoiceChannelId);
                if (!currentVoiceChannel) return;

                const currentHumans = currentVoiceChannel.members.filter((member) => !member.user.bot);
                if (currentHumans.size > 0) return;

                await destroyPlayerSession(client, guildId, currentPlayer, currentGuildData, { forceDisconnect: true });

                const textChannelId = currentGuildData.playerChannelId || currentPlayer.textChannel;
                if (textChannelId) {
                    const channel = client.channels.cache.get(textChannelId);
                    if (channel) {
                        channel.send({
                            embeds: [successEmbed('Left Voice Channel', '24/7 mode was disabled and the voice channel stayed empty for 1 minute. Barracks-Bot has left the call.')],
                        }).catch(() => null);
                    }
                }
            }, 60_000);
        }
    }

    return successEmbed(
        '24/7 Mode',
        enabled
            ? '24/7 mode enabled. Barracks-Bot will stay connected when the voice channel is empty.'
            : '24/7 mode disabled. If the voice channel is empty, Barracks-Bot will leave after 1 minute.',
    );
}

export function buildNowPlayingReply(client, guildId) {
    const player = getPlayer(client, guildId);
    if (!player?.current) {
        throw new TitanBotError('No player', ErrorTypes.USER_INPUT, 'Nothing is playing right now.');
    }
    const guildData = getGuildMusicData(guildId);
    return {
        embeds: [buildNowPlayingEmbed(player.current, player, guildData)],
    };
}

export function buildQueueReply(client, guildId, page = 0) {
    const player = getPlayer(client, guildId);
    if (!player) {
        throw new TitanBotError('No player', ErrorTypes.USER_INPUT, 'No active music player.');
    }

    const totalPages = Math.max(1, Math.ceil((player.queue?.length || 0) / getQueuePageSize()));
    const safePage = Math.min(Math.max(page, 0), totalPages - 1);

    return {
        embeds: [buildQueueEmbed(player.queue, player.current, safePage)],
        components: totalPages > 1 ? [buildQueuePaginationRow(safePage, totalPages)] : [],
        page: safePage,
        totalPages,
    };
}

export async function destroyPlayerSession(client, guildId, player, guildData, { forceDisconnect = false } = {}) {
    if (guildData.voiceEmptyTimeout) {
        clearTimeout(guildData.voiceEmptyTimeout);
        guildData.voiceEmptyTimeout = null;
    }
    clearUpdateInterval(guildData);
    if (guildData.idleTimeout) {
        clearTimeout(guildData.idleTimeout);
        guildData.idleTimeout = null;
    }

    guildData.previousTracks = [];
    guildData.stopConfirmPending = null;
    guildData.autoPaused = false;
    guildData.queuePages?.clear();

    if (guildData.playerMessageId && guildData.playerChannelId) {
        try {
            const channel = client.channels.cache.get(guildData.playerChannelId);
            if (channel) {
                const msg = await channel.messages.fetch(guildData.playerMessageId);
                await msg.delete();
            }
        } catch {
            // message already deleted
        }
    }

    guildData.playerMessageId = null;
    guildData.playerChannelId = null;

    if (player) {
        player.queue.clear();
        player.stop();
        if (forceDisconnect || !guildData.twentyFourSeven) {
            player.destroy();
            await releaseMusicPoolSession({ guildId, botId: client.user?.id });
        }
    }
}

export async function leaveVoiceChannel(client, interaction) {
    assertRiffyAvailable(client);

    const guildId = interaction.guild.id;
    const player = getPlayer(client, guildId);
    if (!player) {
        throw new TitanBotError('No player', ErrorTypes.USER_INPUT, 'I am not in a voice channel.');
    }
    assertCanControl(interaction.member, player);

    const channel = interaction.guild.channels.cache.get(player.voiceChannel);
    const channelName = channel?.name || 'voice channel';
    const guildData = getGuildMusicData(guildId);

    await destroyPlayerSession(client, guildId, player, guildData, { forceDisconnect: true });

    return successEmbed('Left Voice Channel', `Disconnected from **${channelName}**.`);
}

export async function replyMusicSuccess(interaction, embed) {
    const options = { embeds: [embed] };
    if (!interaction._isPrefixCommand) {
        options.flags = MessageFlags.Ephemeral;
    }
    await InteractionHelper.safeReply(interaction, options);
}
