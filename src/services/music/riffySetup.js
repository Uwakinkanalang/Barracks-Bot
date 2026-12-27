import { createRequire } from 'module';
import { GatewayDispatchEvents } from 'discord.js';
import { logger } from '../../utils/logger.js';
import lavalinkConfig from '../../config/music/lavalink.js';
import { setupPlayerHandler } from './playerHandler.js';

const require = createRequire(import.meta.url);
const { Riffy } = require('riffy');

export function initializeMusic(client) {
    if (!lavalinkConfig.nodes?.length) {
        logger.error('No Lavalink nodes configured. Add lavalink/nodes.json, set LAVALINK_NODES, or set LAVALINK_HOST in your environment.');
        return;
    }

    client.riffy = new Riffy(client, lavalinkConfig.nodes, {
        // Route Riffy's voice-state requests through the shard that owns the guild.
        send: (payload) => {
            const guildId = payload.d?.guild_id;
            if (!guildId) return;

            const guild = client.guilds.cache.get(guildId);
            if (guild?.shard) {
                guild.shard.send(payload);
                return;
            }

            const shardCount = client.ws.shards.size || 1;
            const shardId = Number((BigInt(guildId) >> 22n) % BigInt(shardCount));
            const shard = client.ws.shards.get(shardId);
            if (shard) {
                shard.send(payload);
            } else {
                logger.error(`Could not route Discord voice payload for guild ${guildId}; shard ${shardId} was not found.`);
            }
        },
        defaultSearchPlatform: lavalinkConfig.defaultSearchPlatform,
        restVersion: lavalinkConfig.restVersion,
        bypassChecks: { nodeFetchInfo: true },
    });

    setupPlayerHandler(client);

    // discord.js v14 emits raw gateway dispatches on client.ws, not client.on('raw').
    // Riffy expects the complete { t, d } packet.
    for (const eventName of [
        GatewayDispatchEvents.VoiceStateUpdate,
        GatewayDispatchEvents.VoiceServerUpdate,
    ]) {
        client.ws.on(eventName, (data, shardId) => {
            const packet = { t: eventName, d: data };
            const guildId = data?.guild_id;

            if (!guildId) {
                logger.warn(`Received Discord ${eventName} without a guild_id on shard ${shardId}; voice packet was not forwarded.`);
                return;
            }

            logger.info(`Forwarding Discord ${eventName} for guild ${guildId} from shard ${shardId} to Riffy.`);
            Promise.resolve(client.riffy.updateVoiceState(packet)).catch((error) => {
                logger.error(`Failed to forward Discord ${eventName} for guild ${guildId} to Riffy:`, error);
            });
        });
    }

    client.riffy.on('playerError', (player, error) => {
        logger.error(`Music player error in guild ${player.guildId}:`, error);
    });

    logger.info(`Music initialized with ${lavalinkConfig.nodes.length} Lavalink node(s).`);
}

export function initRiffyAfterReady(client) {
    if (client.riffy && client.user?.id) {
        client.riffy.init(client.user.id);
        logger.info('Riffy voice connection manager initialized.');
    }
}
