import pg from 'pg';

const { Pool } = pg;
const LEASE_SECONDS = 30;
const HEARTBEAT_MS = 8_000;

let pool;
let schemaPromise;
const heartbeatTimers = new WeakMap();

export function isMusicPoolEnabled() {
    return Boolean(process.env.MUSIC_POOL_DATABASE_URL?.trim());
}

export async function isMusicPoolSessionOwner({ guildId, voiceChannelId, botId }) {
    if (!isMusicPoolEnabled() || !guildId || !voiceChannelId || !botId) return false;
    const db = getPool();
    await ensureSchema(db);
    const result = await db.query(
        'SELECT 1 FROM barracks_music_pool_sessions WHERE guild_id = $1 AND voice_channel_id = $2 AND owner_bot_id = $3 AND lease_until > NOW() LIMIT 1',
        [String(guildId), String(voiceChannelId), String(botId)],
    );
    return result.rowCount > 0;
}

function getPool() {
    const connectionString = process.env.MUSIC_POOL_DATABASE_URL?.trim();
    if (!connectionString) {
        throw new Error('MUSIC_POOL_DATABASE_URL is not configured');
    }
    if (!pool) {
        pool = new Pool({ connectionString, max: 3, idleTimeoutMillis: 30_000 });
    }
    return pool;
}

async function ensureSchema(db) {
    if (!schemaPromise) {
        schemaPromise = db.query(`
            CREATE TABLE IF NOT EXISTS barracks_music_pool_sessions (
                guild_id TEXT NOT NULL,
                voice_channel_id TEXT NOT NULL,
                owner_bot_id TEXT NOT NULL,
                owner_bot_name TEXT NOT NULL,
                lease_until TIMESTAMPTZ NOT NULL,
                last_request_id TEXT,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                PRIMARY KEY (guild_id, voice_channel_id)
            )
        `).then(async () => {
            // Migrate the existing guild-only primary key to a guild+voice-channel key.
            // Serialize this migration because both bot services share the same database.
            await db.query(`
                DO $$
                DECLARE
                    existing_pk TEXT;
                    existing_def TEXT;
                BEGIN
                    PERFORM pg_advisory_xact_lock(hashtextextended('barracks_music_pool_schema', 0));
                    SELECT conname, pg_get_constraintdef(oid)
                    INTO existing_pk, existing_def
                    FROM pg_constraint
                    WHERE conrelid = 'barracks_music_pool_sessions'::regclass AND contype = 'p';

                    IF existing_pk IS NOT NULL AND existing_def NOT LIKE '%(guild_id, voice_channel_id)%' THEN
                        EXECUTE format('ALTER TABLE barracks_music_pool_sessions DROP CONSTRAINT %I', existing_pk);
                        existing_pk := NULL;
                    END IF;

                    IF existing_pk IS NULL THEN
                        ALTER TABLE barracks_music_pool_sessions
                            ADD CONSTRAINT barracks_music_pool_sessions_pkey PRIMARY KEY (guild_id, voice_channel_id);
                    END IF;
                END $$;
            `);
        }).catch((error) => {
            schemaPromise = null;
            throw error;
        });
    }
    await schemaPromise;
}

export async function claimMusicPoolSession({
    guildId,
    voiceChannelId,
    botId,
    botName = 'Barracks Music',
    requestId = null,
}) {
    const db = getPool();
    await ensureSchema(db);
    const connection = await db.connect();

    try {
        await connection.query('BEGIN');
        // Serialize claims per guild. This makes the select/update sequence atomic
        // even when both Discord bots receive the same message at nearly once.
        await connection.query(
            'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
            [String(guildId)],
        );

        const result = await connection.query(
            'SELECT guild_id, voice_channel_id, owner_bot_id, owner_bot_name, lease_until FROM barracks_music_pool_sessions WHERE guild_id = $1 AND voice_channel_id = $2 FOR UPDATE',
            [String(guildId), String(voiceChannelId)],
        );
        const current = result.rows[0];
        const active = current && new Date(current.lease_until).getTime() > Date.now();

        const otherOwnedSession = await connection.query(
            'SELECT voice_channel_id FROM barracks_music_pool_sessions WHERE guild_id = $1 AND owner_bot_id = $2 AND voice_channel_id <> $3 AND lease_until > NOW() LIMIT 1',
            [String(guildId), String(botId), String(voiceChannelId)],
        );
        if (otherOwnedSession.rows.length > 0) {
            await connection.query('COMMIT');
            return { granted: false, reason: 'bot_busy_elsewhere', ownerBotId: String(botId) };
        }

        if (active && current.owner_bot_id !== String(botId)) {
            await connection.query('COMMIT');
            return {
                granted: false,
                reason: 'owned_by_other',
                ownerBotId: current.owner_bot_id,
                ownerBotName: current.owner_bot_name,
            };
        }


        await connection.query(
            `INSERT INTO barracks_music_pool_sessions
                (guild_id, voice_channel_id, owner_bot_id, owner_bot_name, lease_until, last_request_id, updated_at)
             VALUES ($1, $2, $3, $4, NOW() + ($5 * INTERVAL '1 second'), $6, NOW())
             ON CONFLICT (guild_id, voice_channel_id) DO UPDATE SET
                voice_channel_id = EXCLUDED.voice_channel_id,
                owner_bot_id = EXCLUDED.owner_bot_id,
                owner_bot_name = EXCLUDED.owner_bot_name,
                lease_until = EXCLUDED.lease_until,
                last_request_id = EXCLUDED.last_request_id,
                updated_at = NOW()`,
            [String(guildId), String(voiceChannelId), String(botId), String(botName), LEASE_SECONDS, requestId ? String(requestId) : null],
        );

        await connection.query('COMMIT');
        return { granted: true, ownerBotId: String(botId), ownerBotName: botName };
    } catch (error) {
        await connection.query('ROLLBACK').catch(() => {});
        throw error;
    } finally {
        connection.release();
    }
}

export async function releaseMusicPoolSession({ guildId, botId }) {
    if (!isMusicPoolEnabled() || !guildId || !botId) return false;
    const db = getPool();
    await ensureSchema(db);
    const result = await db.query(
        'DELETE FROM barracks_music_pool_sessions WHERE guild_id = $1 AND owner_bot_id = $2',
        [String(guildId), String(botId)],
    );
    return result.rowCount > 0;
}

async function renewOwnedSessions(client) {
    if (!isMusicPoolEnabled() || !client?.user?.id || !client?.riffy?.players) return;
    const db = getPool();
    await ensureSchema(db);

    for (const [guildId, player] of client.riffy.players.entries()) {
        if (!player?.voiceChannel) continue;
        await db.query(
            `UPDATE barracks_music_pool_sessions
             SET lease_until = NOW() + ($4 * INTERVAL '1 second'), updated_at = NOW()
             WHERE guild_id = $1 AND owner_bot_id = $2 AND voice_channel_id = $3`,
            [String(guildId), String(client.user.id), String(player.voiceChannel), LEASE_SECONDS],
        );
    }
}

export function startMusicPoolHeartbeat(client) {
    if (!isMusicPoolEnabled() || !client || heartbeatTimers.has(client)) return;
    const timer = setInterval(() => {
        renewOwnedSessions(client).catch(() => {
            // If the shared DB is briefly unavailable, the lease will expire safely.
        });
    }, HEARTBEAT_MS);
    timer.unref?.();
    heartbeatTimers.set(client, timer);
    renewOwnedSessions(client).catch(() => {});
}

export async function handleMusicPoolPrefix(
    message,
    client,
    { fallbackDelayMs = 0, fallbackWaitMs = 0, reportDenials = false, reportErrors = false } = {},
) {
    const match = String(message?.content || '').match(/^b!play\s+([\s\S]+)$/i);
    if (!match || !message.guild || message.author?.bot || !isMusicPoolEnabled()) return false;

    const member = message.member || await message.guild.members.fetch(message.author.id).catch(() => null);
    const voiceChannel = member?.voice?.channel;
    if (!voiceChannel) return false;

    startMusicPoolHeartbeat(client);
    if (fallbackDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, fallbackDelayMs));
    }

    const deadline = Date.now() + Math.max(0, fallbackWaitMs);
    try {
        while (true) {
            const claim = await claimMusicPoolSession({
                guildId: message.guild.id,
                voiceChannelId: voiceChannel.id,
                botId: client.user.id,
                botName: client.user.username || 'Barracks Music',
                requestId: message.id,
            });

            if (claim.granted) return false;

            if (claim.reason === 'bot_busy_elsewhere') return true;

            if (claim.reason === 'other_voice_channel') {
                if (reportDenials) {
                    await message.reply('🎵 The Barracks Music Pool already has a session in another voice channel. Use that session or have its bot leave first.').catch(() => {});
                }
                return true;
            }

            if (Date.now() >= deadline) return true;
            await new Promise((resolve) => setTimeout(resolve, Math.min(1500, deadline - Date.now())));
        }
    } catch (error) {
        if (reportErrors) {
            await message.reply('⚠️ Music Pool coordination is temporarily unavailable. Please try again in a moment.').catch(() => {});
        }
        return true;
    }
}
