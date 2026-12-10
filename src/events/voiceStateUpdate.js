import { ChannelType, PermissionFlagsBits } from 'discord.js';
import {
    getJoinToCreateConfig, 
    registerTemporaryChannel, 
    unregisterTemporaryChannel,
    getTemporaryChannelInfo,
    formatChannelName
} from '../utils/database.js';
import { sanitizeInput } from '../utils/validation.js';
import { logger } from '../utils/logger.js';
import { handleMusicVoiceState } from '../services/music/musicVoiceState.js';
import { addXp } from '../services/leveling/xpSystem.js';
import { getLevelingConfig } from '../services/leveling/leveling.js';
import { getAFKKey } from '../utils/database.js';
import { handleVoicePatrolState } from '../services/voicePatrolService.js';
import { postTemporaryVoiceControlPanel } from '../services/joinToCreateControlService.js';

function getManilaDayInfo(timestamp = Date.now()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date(timestamp));
    const value = type => parts.find(part => part.type === type)?.value;
    const key = `${value('year')}-${value('month')}-${value('day')}`;
    const dayStart = Date.UTC(Number(value('year')), Number(value('month')) - 1, Number(value('day'))) - 8 * 60 * 60 * 1000;
    return { key, dayStart };
}

const friendsMarketVoiceThrottle = new Map();
async function notifyFriendsMarketVoiceActivity(discordId) {
    const now = Date.now();
    if (now - (friendsMarketVoiceThrottle.get(String(discordId)) || 0) < 5 * 60 * 1000) return;
    friendsMarketVoiceThrottle.set(String(discordId), now);
    const secret = process.env.MARKETPLACE_API_SECRET || '';
    if (!secret) return;
    const base = (process.env.MARKETPLACE_API_URL || 'https://barracks-friends.up.railway.app').replace(/\/+$/, '');
    try {
        await fetch(base + '/internal/marketplace/activity', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
            body: JSON.stringify({ discordId: String(discordId), activityType: 'voice' }),
            signal: AbortSignal.timeout(5000),
        });
    } catch (error) {
        logger.warn('[FRIENDS_MARKET] Could not sync voice activity:', error.message);
    }
}

async function trackProfileVoiceTime(oldState, newState, client) {
    if (oldState.channelId === newState.channelId) return;
    const guildId = newState.guild.id;
    const userId = newState.id;
    const sessionKey = `guild:${guildId}:profileVoiceSession:${userId}`;
    const now = Date.now();

    if (oldState.channelId) {
        const session = await client.db.get(sessionKey, null);
        const startedAt = Number(session?.startedAt);
        if (Number.isFinite(startedAt) && startedAt > 0 && startedAt < now) {
            // Split a long voice session at Manila midnight so time is credited
            // to the correct calendar day even if the member stays overnight.
            let cursor = startedAt;
            while (cursor < now) {
                const { key: day, dayStart } = getManilaDayInfo(cursor);
                const nextDayStart = dayStart + 24 * 60 * 60 * 1000;
                const segmentEnd = Math.min(now, nextDayStart);
                const elapsed = Math.max(0, segmentEnd - cursor);
                if (elapsed > 0) {
                    const activityKey = `guild:${guildId}:profileActivity:${day}:${userId}`;
                    const activity = await client.db.get(activityKey, {});
                    await client.db.set(activityKey, {
                        ...activity,
                        voiceMs: Math.max(0, Number(activity?.voiceMs) || 0) + elapsed,
                    });
                }
                cursor = segmentEnd;
            }
        }
        await client.db.delete(sessionKey).catch(() => {});
    }

    if (newState.channelId) {
        await client.db.set(sessionKey, { startedAt: now, channelId: newState.channelId });
    }
}

const channelCreationCooldown = new Map();
const VOICE_CREATE_COOLDOWN_MS = 2000;
const DEFAULT_VOICE_BITRATE = 64000;
const MAX_VOICE_BITRATE = 384000;
const MIN_VOICE_BITRATE = 8000;
const MAX_CHANNEL_NAME_LENGTH = 100;
const FALLBACK_CHANNEL_NAME = 'Voice Room';
const MAX_TRACKED_COOLDOWNS = 10000;
const VOICE_XP_PER_MINUTE = 5;
const VOICE_XP_INTERVAL_MS = 60_000;
const voiceXpClients = new Set();

async function refreshAutoNickOnVoiceJoin(member) {
    if (!member?.guild || member.user.bot) return;

    const guildId = member.guild.id;
    const configsRaw = await member.client.db.get(`guild:${guildId}:autonick_roles`, []);
    const configs = (Array.isArray(configsRaw) ? configsRaw : [])
        .filter(entry => entry && typeof entry.roleId === 'string')
        .map(entry => ({ ...entry, priority: Number(entry.priority) || 0 }))
        .sort((a, b) => b.priority - a.priority);

    if (configs.length === 0) return;

    const activeConfig = configs.find(entry => member.roles.cache.has(entry.roleId));
    if (!activeConfig) return;

    const stateKey = `guild:${guildId}:autonick_member:${member.id}`;
    const state = await member.client.db.get(stateKey, null);
    let baseName = typeof state?.originalNickname === 'string'
        ? state.originalNickname
        : (member.nickname ?? member.user.globalName ?? member.user.username);

    // If the live nickname no longer matches the saved AutoNick output, treat
    // it as a manual nickname change and make it the new original name.
    if (state && typeof state.originalNickname === 'string' && member.nickname) {
        const savedTemplate = typeof activeConfig.format === 'string' && activeConfig.format.includes('{username}')
            ? activeConfig.format
            : `${String(activeConfig.prefix || '').trim()} {username}`;
        const savedTaggedTemplate = activeConfig.tag && !/\\bTAG\\b/i.test(savedTemplate)
            ? `TAG ${savedTemplate}`
            : savedTemplate;
        const expectedSavedNickname = savedTaggedTemplate
            .replace(/\\bTAG\\b/gi, String(activeConfig.tag || ''))
            .replace(/\\{username\\}/gi, state.originalNickname)
            .replace(/\\s+/g, ' ')
            .trim()
            .slice(0, 32);
        const liveWithoutAfk = String(member.nickname).replace(/^\\[AFK\\]\\s*/u, '');
        if (liveWithoutAfk !== expectedSavedNickname) {
            baseName = liveWithoutAfk;
        }
    }

    baseName = String(baseName).replace(/^\\[AFK\\]\\s*/u, '').trimStart();

    // Remove legacy/current AutoNick tags and prefixes before formatting the winner.
    const markers = [...new Set(configs.flatMap(entry =>
        [entry.tag, entry.prefix].map(value => String(value || '').trim()).filter(Boolean)
    ))].sort((a, b) => b.length - a.length);
    let matched;
    do {
        matched = markers.find(marker => baseName.toLowerCase().startsWith(marker.toLowerCase()));
        if (matched) baseName = baseName.slice(matched.length).replace(/^[-_|:：\s]+/u, '');
    } while (matched);

    if (!baseName.trim()) baseName = member.user.globalName || member.user.username;

    const template = typeof activeConfig.format === 'string' && activeConfig.format.includes('{username}')
        ? activeConfig.format
        : `${String(activeConfig.prefix || '').trim()} {username}`;
    const taggedTemplate = activeConfig.tag && !/\bTAG\b/i.test(template)
        ? `TAG ${template}`
        : template;
    const desiredNickname = taggedTemplate
        .replace(/\bTAG\b/gi, String(activeConfig.tag || ''))
        .replace(/\{username\}/gi, baseName)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 32);

    await member.client.db.set(stateKey, {
        originalNickname: baseName,
        hadNickname: state?.hadNickname ?? member.nickname != null,
        savedAt: state?.savedAt || Date.now(),
    });

    const afkKey = getAFKKey(guildId, member.id);
    const afkStatus = await member.client.db.get(afkKey, null);
    let finalNickname = desiredNickname || null;
    if (afkStatus) {
        afkStatus.originalNickname = desiredNickname;
        afkStatus.afkNickname = `[AFK] ${desiredNickname}`.slice(0, 32);
        await member.client.db.set(afkKey, afkStatus);
        finalNickname = afkStatus.afkNickname;
    }

    if (member.nickname !== finalNickname) {
        await member.setNickname(finalNickname, `Reapply highest-priority AutoNick role (${activeConfig.roleId}) on voice join`);
        logger.info(`[AUTO_NICKNAME] Refreshed ${member.user.tag} on voice join: ${finalNickname}`);
    }
}

const voiceXpTimer = setInterval(() => {
    for (const client of voiceXpClients) {
        awardVoiceXp(client).catch(error => {
            logger.error('Voice XP award cycle failed:', error);
        });
    }
}, VOICE_XP_INTERVAL_MS);
voiceXpTimer.unref?.();

const MUSIC_EMPTY_CHANNEL_WATCHDOG_MS = 10_000;

// Voice-state events can be missed during reconnects or cache transitions.
// Periodically recheck active music players so the empty-channel timer always starts.
const musicEmptyChannelWatchdog = setInterval(() => {
    for (const client of voiceXpClients) {
        if (!client.riffy) continue;

        for (const guild of client.guilds.cache.values()) {
            const player = client.riffy.players?.get(guild.id);
            if (!player?.voiceChannel) continue;

            const syntheticVoiceState = {
                guild,
                channelId: player.voiceChannel,
            };

            handleMusicVoiceState(client, syntheticVoiceState, syntheticVoiceState).catch(error => {
                logger.error(`Music empty-channel watchdog failed for guild ${guild.id}:`, error);
            });
        }
    }
}, MUSIC_EMPTY_CHANNEL_WATCHDOG_MS);
musicEmptyChannelWatchdog.unref?.();

async function awardVoiceXp(client) {
    for (const guild of client.guilds.cache.values()) {
        const levelingConfig = await getLevelingConfig(client, guild.id);
        if (!levelingConfig.enabled || levelingConfig.voiceXpEnabled === false) continue;
        const voiceXpPerMinute = Math.max(1, Math.min(100, Number(levelingConfig.voiceXpPerMinute) || VOICE_XP_PER_MINUTE));
        for (const channel of guild.channels.cache.values()) {
            if (!channel.isVoiceBased?.()) continue;

            for (const member of channel.members.values()) {
                if (member.user.bot) continue;

                const voice = member.voice;
                if (!voice?.channelId || voice.channelId !== channel.id) continue;
                if (voice.selfMute || voice.serverMute || voice.selfDeaf || voice.serverDeaf) continue;

                try {
                    await addXp(client, guild, member, voiceXpPerMinute, { source: 'voice' });
                } catch (error) {
                    logger.error(`Failed to award voice XP to ${member.user.tag} in guild ${guild.id}:`, error);
                }
            }
        }
    }
}

export default {
    name: 'voiceStateUpdate',
    async execute(oldState, newState, client) {
        voiceXpClients.add(client);
        if (newState.member.user.bot) return;
        if (oldState.channelId !== newState.channelId && newState.channelId) {
            void notifyFriendsMarketVoiceActivity(newState.id);
        }

        const guildId = newState.guild.id;
        const userId = newState.member.id;
        try {
            await handleVoicePatrolState(oldState, newState, client);
        } catch (error) {
            logger.error(`[VOICE_PATROL] Could not process voice state for ${userId}:`, error);
        }
        try {
            await trackProfileVoiceTime(oldState, newState, client);
        } catch (error) {
            logger.warn(`Could not record daily profile voice time for ${userId}:`, error);
        }
        const cooldownKey = `${guildId}-${userId}`;
        cleanupCooldownEntries();

        // Music voice-state management must run independently of Join-to-Create.

        // Re-evaluate the highest-priority configured AutoNick role whenever a member
        // reconnects to voice. This is independent of Join-to-Create configuration.
        if (!oldState.channelId && newState.channelId) {
            try {
                await refreshAutoNickOnVoiceJoin(newState.member);
            } catch (error) {
                logger.warn(`[AUTO_NICKNAME] Voice-join refresh failed for ${newState.member.user.tag}: ${error.message}`);
            }
        }

        try {
            const config = await getJoinToCreateConfig(client, guildId);

            if (!config.enabled || config.triggerChannels.length === 0) {
                return;
            }

            if (!oldState.channel && newState.channel) {
                await handleVoiceJoin(client, newState, config);
            }

            if (oldState.channel && !newState.channel) {
                await handleVoiceLeave(client, oldState, config);
            }

            if (oldState.channel && newState.channel && oldState.channel.id !== newState.channel.id) {
                await handleVoiceMove(client, oldState, newState, config);
            }

        } catch (error) {
            logger.error(`Error in voiceStateUpdate for guild ${guildId}:`, error);
        }

        async function handleVoiceJoin(client, state, config) {
            const { channel, member } = state;

            if (!config.triggerChannels.includes(channel.id)) {
                return;
            }

            const now = Date.now();
            if (channelCreationCooldown.has(cooldownKey)) {
                const lastCreation = channelCreationCooldown.get(cooldownKey);
if (now - lastCreation < VOICE_CREATE_COOLDOWN_MS) {
                    logger.warn(`User ${member.id} is on cooldown for channel creation`);
                    return;
                }
            }

            const existingTempChannel = Object.keys(config.temporaryChannels || {}).find(
                tempChannelId => {
                    const tempInfo = config.temporaryChannels[tempChannelId];
                    return tempInfo && tempInfo.ownerId === member.id;
                }
            );

            if (existingTempChannel) {
                const tempChannel = state.guild.channels.cache.get(existingTempChannel);
                if (tempChannel) {
                    try {
                        await member.voice.setChannel(tempChannel);
                        return;
                    } catch (error) {
                        logger.warn(`Failed to move user ${member.id} to existing channel ${existingTempChannel}:`, error);
                    }
                }
            }

            if (member.voice.channel?.id !== channel.id) {
                return;
            }

            channelCreationCooldown.set(cooldownKey, now);
            trimCooldownMapIfNeeded();

            await createTemporaryChannel(client, state, config);
        }

        async function handleVoiceLeave(client, state, config) {
            const { channel, member } = state;

            const tempChannelInfo = await getTemporaryChannelInfo(client, state.guild.id, channel.id);
            
            if (!tempChannelInfo) {
                return;
            }

            if (channel.members.size === 0) {
                await deleteTemporaryChannel(client, channel, state.guild.id);
            } else if (tempChannelInfo.ownerId === member.id) {
                const nextMember = channel.members.first();
                if (nextMember) {
                    await transferChannelOwnership(client, channel, state.guild.id, nextMember.id);
                }
            }
        }

        async function handleVoiceMove(client, oldState, newState, config) {
            if (oldState.channel) {
                const tempChannelInfo = await getTemporaryChannelInfo(client, oldState.guild.id, oldState.channel.id);
                
                if (tempChannelInfo) {
                    if (oldState.channel.members.size === 0) {
                        await deleteTemporaryChannel(client, oldState.channel, oldState.guild.id);
                    } else if (tempChannelInfo.ownerId === oldState.member.id) {
                        const nextMember = oldState.channel.members.first();
                        if (nextMember) {
                            await transferChannelOwnership(client, oldState.channel, oldState.guild.id, nextMember.id);
                        }
                    }
                }
            }

            if (config.triggerChannels.includes(newState.channel.id) && 
                !config.triggerChannels.includes(oldState.channel?.id)) {
                await handleVoiceJoin(client, newState, config);
            }
        }

        async function createTemporaryChannel(client, state, config) {
            const { channel: triggerChannel, member, guild } = state;

            try {
                const me = guild.members.me;
                if (!me) {
                    logger.warn(`Bot member cache unavailable while creating temporary channel in guild ${guild.id}`);
                    channelCreationCooldown.delete(cooldownKey);
                    return;
                }

                const triggerPermissions = triggerChannel.permissionsFor(me);
                if (!triggerPermissions?.has([PermissionFlagsBits.ManageChannels, PermissionFlagsBits.MoveMembers, PermissionFlagsBits.Connect])) {
                    logger.warn(`Missing required permissions for temporary channel creation in guild ${guild.id} (trigger channel ${triggerChannel.id})`);
                    channelCreationCooldown.delete(cooldownKey);
                    return;
                }

                const channelOptions = config.channelOptions?.[triggerChannel.id] || {};
                const userPreferences = config.userPreferences?.[member.id] || {};
                const nameTemplate = channelOptions.nameTemplate || config.channelNameTemplate || "{username}'s Room";

                let userLimit = userPreferences.userLimit ?? channelOptions.userLimit ?? config.userLimit ?? 0;
                const bitrate = clampVoiceBitrate(userPreferences.bitrate ?? channelOptions.bitrate ?? config.bitrate ?? DEFAULT_VOICE_BITRATE);
                userLimit = Math.max(0, Math.min(99, userLimit || 0));

                logger.info(`Creating temporary channel for user ${member.id} with saved user limit: ${userLimit}`);

                const existingChannels = guild.channels.cache.filter(c =>
                    c.parentId === triggerChannel.parentId &&
                    c.name.startsWith(triggerChannel.name)
                ).size;

                let finalName;
                if (userPreferences.name) {
                    finalName = userPreferences.name;
                } else if (nameTemplate.includes('{username}') || nameTemplate.includes('{displayName}')) {
                    finalName = formatChannelName(nameTemplate, {
                        username: member.user.username,
                        userTag: member.user.tag,
                        displayName: member.displayName,
                        guildName: guild.name,
                        channelName: triggerChannel.name
                    });
                } else {
                    finalName = `${triggerChannel.name} ${existingChannels + 1}`;
                }

                const channelName = sanitizeVoiceChannelName(finalName);

                if (!member.voice?.channel || member.voice.channel.id !== triggerChannel.id) {
                    logger.debug(`Member ${member.id} no longer in trigger channel ${triggerChannel.id}, aborting temporary channel creation`);
                    channelCreationCooldown.delete(cooldownKey);
                    return;
                }

                const tempChannel = await guild.channels.create({
                    name: channelName,
                    type: ChannelType.GuildVoice,
                    parent: triggerChannel.parentId,
                    userLimit: userLimit === 0 ? undefined : userLimit,
                    bitrate,
                    nsfw: userPreferences.nsfw ?? false,
                    rtcRegion: Object.prototype.hasOwnProperty.call(userPreferences, 'rtcRegion') ? userPreferences.rtcRegion : null,
                    permissionOverwrites: [
                        {
                            id: member.id,
                            allow: ['Connect', 'Speak', 'PrioritySpeaker', 'MoveMembers']
                        },
                        {
                            id: guild.id,
                            allow: ['Connect', 'Speak', 'ViewChannel', 'ReadMessageHistory']
                        },
                        {
                            id: client.user.id,
                            allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'Connect']
                        }
                    ]
                });

                if (userPreferences.voiceStatus) {
                    await client.rest.patch(`/channels/${tempChannel.id}/voice-status`, {
                        body: { status: userPreferences.voiceStatus }
                    }).catch(error => logger.warn(`Could not restore saved voice status for ${member.id}: ${error.message}`));
                }

                await registerTemporaryChannel(client, guild.id, tempChannel.id, member.id, triggerChannel.id);
                await postTemporaryVoiceControlPanel(client, tempChannel).catch(error => {
                    logger.warn(`Could not post Join-to-Create control panel in ${tempChannel.id}: ${error.message}`);
                });

                if (member.voice?.channel?.id === triggerChannel.id) {
                    await member.voice.setChannel(tempChannel);
                } else {
                    logger.debug(`Skipped moving ${member.id} to temporary channel ${tempChannel.id} because voice state changed`);
                }

                logger.info(`Created temporary voice channel ${tempChannel.name} (${tempChannel.id}) for user ${member.user.tag} in guild ${guild.name} with user limit ${userLimit}`);

            } catch (error) {
                logger.error(`Failed to create temporary channel for user ${member.user.tag} in guild ${guild.name}:`, error);
                
                channelCreationCooldown.delete(cooldownKey);
                
                try {
                    await member.send({
                        content: `❌ Failed to create your temporary voice channel. Please contact a server administrator.`
                    });
                } catch (dmError) {
                    logger.debug(`Unable to send temporary channel failure DM to user ${member.id}:`, dmError);
                }
            }
        }

        async function deleteTemporaryChannel(client, channel, guildId) {
            try {
                const config = await getJoinToCreateConfig(client, guildId);
                const linkedTextChannelId = config.temporaryChannels?.[channel.id]?.textChannelId;
                if (linkedTextChannelId) {
                    const linkedTextChannel = await channel.guild.channels.fetch(linkedTextChannelId).catch(() => null);
                    if (linkedTextChannel) await linkedTextChannel.delete('Linked temporary text channel closed with voice channel');
                }
                await unregisterTemporaryChannel(client, guildId, channel.id);

                await channel.delete('Temporary voice channel - empty');

                logger.info(`Deleted temporary voice channel ${channel.name} (${channel.id}) in guild ${channel.guild.name}`);

            } catch (error) {
                logger.error(`Failed to delete temporary channel ${channel.id}:`, error);
            }
        }

        async function transferChannelOwnership(client, channel, guildId, newOwnerId) {
            try {
                const config = await getJoinToCreateConfig(client, guildId);
                const tempChannelInfo = config.temporaryChannels[channel.id];
                
                if (!tempChannelInfo) return;

                config.temporaryChannels[channel.id].ownerId = newOwnerId;
                await client.db.set(`guild:${guildId}:jointocreate`, config);

                const newOwner = await channel.guild.members.fetch(newOwnerId);
                if (newOwner) {
                    const channelOptions = config.channelOptions?.[tempChannelInfo.triggerChannelId] || {};
                    const nameTemplate = channelOptions.nameTemplate || config.channelNameTemplate;
                    
                    const newChannelName = sanitizeVoiceChannelName(formatChannelName(nameTemplate, {
                        username: newOwner.user.username,
                        userTag: newOwner.user.tag,
                        displayName: newOwner.displayName,
                        guildName: channel.guild.name,
                        channelName: channel.guild.channels.cache.get(tempChannelInfo.triggerChannelId)?.name || 'Voice Channel'
                    }));

                    await channel.setName(newChannelName);
                }

                logger.info(`Transferred ownership of temporary channel ${channel.id} to user ${newOwnerId}`);

            } catch (error) {
                logger.error(`Failed to transfer ownership of channel ${channel.id}:`, error);
            }
        }

        if (client.config?.features?.music) {
            handleMusicVoiceState(client, oldState, newState).catch((error) => {
                logger.error('Music voice state handler error:', error);
            });
        }
    }
};

function sanitizeVoiceChannelName(inputName) {
    const safeName = sanitizeInput(String(inputName || ''), MAX_CHANNEL_NAME_LENGTH)
        .replace(/[\r\n\t]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    return safeName || FALLBACK_CHANNEL_NAME;
}

function clampVoiceBitrate(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
        return DEFAULT_VOICE_BITRATE;
    }

    return Math.max(MIN_VOICE_BITRATE, Math.min(MAX_VOICE_BITRATE, Math.floor(parsed)));
}

function cleanupCooldownEntries() {
    const now = Date.now();
    for (const [key, timestamp] of channelCreationCooldown.entries()) {
        if (now - timestamp >= VOICE_CREATE_COOLDOWN_MS) {
            channelCreationCooldown.delete(key);
        }
    }
}

function trimCooldownMapIfNeeded() {
    if (channelCreationCooldown.size <= MAX_TRACKED_COOLDOWNS) {
        return;
    }

    const entries = [...channelCreationCooldown.entries()].sort((a, b) => a[1] - b[1]);
    const removeCount = channelCreationCooldown.size - MAX_TRACKED_COOLDOWNS;
    for (let index = 0; index < removeCount; index += 1) {
        channelCreationCooldown.delete(entries[index][0]);
    }
}