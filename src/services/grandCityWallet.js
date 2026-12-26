// Lets the Barracks: Grand City game server read a member's bCash and ask for one change at a time.
// Switched off until GRANDCITY_API_SECRET is set. The limits are checked here as well as in the game, so a
// mistake or a break-in on the game's side still cannot create more bCash than playing is allowed to add.
import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';

/** The most bCash that playing may add for one member. Cash that was only taken out and put back does not count. */
export const LIMIT = { hour: 10000, day: 30000 };

/** What each kind of change does: -1 takes bCash, 1 gives it. */
const REASONS = new Map([['purchase', -1], ['withdrawal', -1], ['transfer_out', -1], ['deposit', 1], ['sale', 1], ['transfer_in', 1]]);
const MOST = 100000000;
const SHORTEST_SECRET = 24;
/** Discord's own answers for "there is no such member" and "there is no such user". */
const NOT_A_MEMBER = new Set([10007, 10013]);

const digest = (text) => createHash('sha256').update(text).digest();
const accountKey = (discordId) => 'global:economy:' + discordId;

/**
 * @param {import('express').Express} app
 * @param {object} bot
 * @param {object} bot.client      The Discord client.
 * @param {object} bot.pool        The bot's PostgreSQL pool.
 * @param {() => string} bot.guildId  The Barracks server, or null while it is not available.
 * @param {(guildId: string, discordId: string) => Promise<object>} bot.account  Loads a member's economy account, creating it if needed.
 * @param {(req: object, res: object) => Promise<void>} [bot.wager]  Settles a bet. Its limits are its own: what the dice give does not count as playing.
 * @param {{ error: Function }} bot.logger
 * @param {() => string} [bot.secret]
 * @returns {Promise<boolean>} Whether the ledger is ready.
 */
export function registerGrandCityRoutes(app, { client, pool, guildId, account, wager, logger, secret = () => process.env.GRANDCITY_API_SECRET || '' }) {
  const ready = !pool ? Promise.resolve(false) : pool.query(`
    CREATE TABLE IF NOT EXISTS grandcity_wallet_transactions (
      request_id VARCHAR(128) PRIMARY KEY,
      guild_id VARCHAR(20) NOT NULL,
      discord_id VARCHAR(20) NOT NULL,
      delta BIGINT NOT NULL CHECK (delta <> 0),
      reason VARCHAR(20) NOT NULL,
      note VARCHAR(60) NOT NULL DEFAULT '',
      wallet_after BIGINT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`)
    .then(() => pool.query('CREATE INDEX IF NOT EXISTS idx_grandcity_wallet_member_date ON grandcity_wallet_transactions (discord_id, created_at DESC)'))
    .then(() => true)
    .catch((error) => { logger.error('[GRANDCITY_WALLET] Could not prepare the ledger:', error.message); return false; });

  const allowed = (req) => {
    const expected = secret(), supplied = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    return expected.length >= SHORTEST_SECRET && timingSafeEqual(digest(expected), digest(supplied));
  };
  /** Throws when Discord does not answer, so that a member is never mistaken for a stranger. */
  const isMember = async (guild, discordId) => {
    try { const member = await client.guilds.cache.get(guild).members.fetch(discordId); return !!member && !member.user.bot; } catch (error) { if (NOT_A_MEMBER.has(Number(error?.code))) return false; throw error; }
  };
  const away = (res, what, error) => { logger.error(`[GRANDCITY_WALLET] ${what} failed:`, error.message); return res.status(503).json({ error: 'bCash is not available right now' }); };

  app.use('/internal/grandcity', (req, res, next) => (allowed(req) ? next() : res.status(401).json({ error: 'Not allowed' })), express.json({ limit: '10kb' }));

  app.get('/internal/grandcity/wallet/:discordId', async (req, res) => {
    const discordId = String(req.params.discordId || ''), guild = guildId();
    if (!/^\d{17,20}$/.test(discordId)) return res.status(400).json({ error: 'Invalid Discord user ID' });
    if (!guild || !await ready) return res.status(503).json({ error: 'bCash is not available right now' });
    try {
      if (!await isMember(guild, discordId)) return res.status(403).json({ error: 'Barracks members only' });
      // Loading an account never fails out loud: without its database it answers with a starting balance. So the
      // stored balance is read here, where a failure is noticed.
      const loaded = await account(guild, discordId), stored = await pool.query("SELECT value->>'wallet' AS wallet FROM temp_data WHERE key = $1", [accountKey(discordId)]);
      const wallet = Number(stored.rows[0]?.wallet ?? loaded?.wallet);
      if (!Number.isSafeInteger(wallet) || wallet < 0) throw new Error('the stored balance is not a whole number');
      return res.json({ discordId, wallet });
    } catch (error) { return away(res, 'Balance lookup', error); }
  });

  app.post('/internal/grandcity/wallet/transaction', async (req, res) => {
    const { delta } = req.body || {}, discordId = String(req.body?.discordId || ''), requestId = String(req.body?.requestId || ''), reason = String(req.body?.reason || ''), note = String(req.body?.note || '').slice(0, 60), guild = guildId();
    if (!/^\d{17,20}$/.test(discordId)) return res.status(400).json({ error: 'Invalid Discord user ID' });
    if (!/^[A-Za-z0-9:_-]{8,128}$/.test(requestId) || (reason === 'transfer_in' ? !requestId.endsWith(':in') : !requestId.startsWith(`gc:${discordId}:`))) return res.status(400).json({ error: 'Invalid transaction ID' });
    if (!Number.isSafeInteger(delta) || Math.abs(delta) > MOST || !REASONS.has(reason) || Math.sign(delta) !== REASONS.get(reason)) return res.status(400).json({ error: 'Invalid transaction' });
    if (!guild || !await ready) return res.status(503).json({ error: 'bCash is not available right now' });

    let db;
    try {
      if (!await isMember(guild, discordId)) return res.status(403).json({ error: 'Barracks members only' });
      const loaded = await account(guild, discordId);
      db = await pool.connect();
      await db.query('BEGIN');
      const refuse = async (body) => { await db.query('ROLLBACK'); return res.status(409).json(body); };

      // Everything about one member waits in line behind this lock, repeated requests included.
      await db.query('INSERT INTO guilds (id, created_at) VALUES ($1, NOW()) ON CONFLICT (id) DO NOTHING', [guild]);
      await db.query('INSERT INTO users (id, created_at) VALUES ($1, NOW()) ON CONFLICT (id) DO NOTHING', [discordId]);
      await db.query('INSERT INTO economy (guild_id, user_id, balance, bank, data, updated_at) VALUES ($1, $2, $3, $4, $5::jsonb, NOW()) ON CONFLICT (guild_id, user_id) DO NOTHING', [guild, discordId, Number(loaded?.wallet) || 0, Number(loaded?.bank) || 0, JSON.stringify(loaded || {})]);
      const economy = await db.query('SELECT data, balance FROM economy WHERE guild_id = $1 AND user_id = $2 FOR UPDATE', [guild, discordId]);

      const key = accountKey(discordId);
      await db.query('INSERT INTO temp_data (key, value, expires_at) VALUES ($1, $2::jsonb, NULL) ON CONFLICT (key) DO NOTHING', [key, JSON.stringify(economy.rows[0].data || {})]);
      const stored = await db.query('SELECT value FROM temp_data WHERE key = $1 FOR UPDATE', [key]);
      const wallet = Number(stored.rows[0].value?.wallet ?? economy.rows[0].balance), next = wallet + delta;
      if (!Number.isSafeInteger(wallet) || wallet < 0 || !Number.isSafeInteger(next)) throw new Error('the stored balance is not a whole number');

      const prior = await db.query('SELECT discord_id, delta, reason FROM grandcity_wallet_transactions WHERE request_id = $1', [requestId]);
      if (prior.rows.length) {
        const [had] = prior.rows;
        if (had.discord_id !== discordId || Number(had.delta) !== delta || had.reason !== reason) return await refuse({ error: 'Transaction ID already used for a different request' });
        await db.query('COMMIT');
        return res.json({ wallet, duplicate: true });
      }
      if (next < 0) return await refuse({ error: 'Insufficient bCash', wallet });

      if (reason === 'deposit') {
        const { rows: [sum] } = await db.query(`
          SELECT COALESCE(SUM(delta) FILTER (WHERE created_at > NOW() - INTERVAL '1 hour'), 0) AS hour, COALESCE(SUM(delta), 0) AS day
          FROM grandcity_wallet_transactions
          WHERE discord_id = $1 AND reason IN ('deposit', 'withdrawal') AND created_at > NOW() - INTERVAL '24 hours'`, [discordId]);
        if (Number(sum.hour) + delta > LIMIT.hour || Number(sum.day) + delta > LIMIT.day) return await refuse({ error: 'Playing cannot add more bCash right now', limit: true, wallet });
      }
      if (reason === 'sale') {
        const { rows: [sum] } = await db.query("SELECT COALESCE(SUM(delta), 0) AS spent FROM grandcity_wallet_transactions WHERE discord_id = $1 AND reason IN ('purchase', 'sale')", [discordId]);
        if (Number(sum.spent) + delta > 0) return await refuse({ error: 'That is more than was ever spent', wallet });
      }
      if (reason === 'transfer_in') {
        const sent = await db.query("SELECT 1 FROM grandcity_wallet_transactions WHERE request_id = $1 AND reason = 'transfer_out' AND delta = $2", [requestId.slice(0, -3), -delta]);
        if (!sent.rows.length) return await refuse({ error: 'Nobody sent that', wallet });
      }

      await db.query("UPDATE economy SET balance = $3, data = jsonb_set(COALESCE(data, '{}'::jsonb), '{wallet}', to_jsonb($3::bigint), true), updated_at = NOW() WHERE guild_id = $1 AND user_id = $2", [guild, discordId, next]);
      await db.query("UPDATE temp_data SET value = jsonb_set(COALESCE(value, '{}'::jsonb), '{wallet}', to_jsonb($2::bigint), true), expires_at = NULL WHERE key = $1", [key, next]);
      await db.query('INSERT INTO grandcity_wallet_transactions (request_id, guild_id, discord_id, delta, reason, note, wallet_after) VALUES ($1, $2, $3, $4, $5, $6, $7)', [requestId, guild, discordId, delta, reason, note, next]);
      await db.query('COMMIT');
      return res.json({ wallet: next, duplicate: false });
    } catch (error) {
      await db?.query('ROLLBACK').catch(() => {});
      return away(res, 'Transaction', error);
    } finally { db?.release(); }
  });
  // The machines in the arcade. The bot rolls, so neither the game nor its server can choose a result.
  if (wager) app.post('/internal/grandcity/wager', (req, res) => {
    const { discordId, requestId, game, action, bet, choice, betType, number, tile, roundId } = req.body || {};
    if (!/^\d{17,20}$/.test(String(discordId || ''))) return res.status(400).json({ error: 'Invalid Discord user ID' });
    if (!String(requestId || '').startsWith(`gc:${discordId}:`)) return res.status(400).json({ error: 'Invalid request ID' });
    req.body = { userId: String(discordId), requestId, game, action, bet, choice, betType, number, tile, roundId };
    return wager(req, res);
  });
  return ready;
}
