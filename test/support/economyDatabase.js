// The bot's own database code on a throwaway in-memory Postgres.
import { pgDb } from '../../src/utils/postgresDatabase.js';
import { db as wrapper } from '../../src/utils/database/wrapper.js';

const { PGlite } = await import('@electric-sql/pglite').catch(() => ({}));
export const missing = !PGlite && 'needs @electric-sql/pglite (npm install --no-save @electric-sql/pglite)';

export const GUILD = '900000000000000001';
export const KAI = '100000000000000001';
export const NOVA = '100000000000000002';
export const accountKey = (id) => `global:economy:${id}`;

const sql = PGlite && new PGlite();
/** PGlite is one connection. Transactions take turns, the way the lock on an account's row makes them do in Postgres. */
let turn = Promise.resolve();
const takeTurn = async () => { const before = turn; let done; turn = new Promise((resolve) => (done = resolve)); await before; return done; };
const pool = {
  /** How many of the next queries fail, as they do when the connection to the database drops for a moment. */
  failing: 0,
  check() { if (this.failing > 0) { this.failing--; throw new Error('Connection terminated unexpectedly'); } },
  async query(text, values) { const done = await takeTurn(); try { this.check(); return await sql.query(text, values); } finally { done(); } },
  async connect() { const done = await takeTurn(); return { query: async (text, values) => { pool.check(); return sql.query(text, values); }, release: done }; },
};

export async function freshDatabase(accounts = {}) {
  pool.failing = 0;
  await sql.exec(`
    DROP TABLE IF EXISTS temp_data, cache_data, economy, user_levels, users, guilds;
    CREATE TABLE guilds (id VARCHAR(20) PRIMARY KEY, created_at TIMESTAMP DEFAULT NOW());
    CREATE TABLE users (id VARCHAR(20) PRIMARY KEY, created_at TIMESTAMP DEFAULT NOW());
    CREATE TABLE economy (guild_id VARCHAR(20), user_id VARCHAR(20), balance BIGINT DEFAULT 0, bank BIGINT DEFAULT 0, data JSONB DEFAULT '{}', created_at TIMESTAMP DEFAULT NOW(), updated_at TIMESTAMP DEFAULT NOW(), PRIMARY KEY (guild_id, user_id));
    CREATE TABLE user_levels (guild_id VARCHAR(20), user_id VARCHAR(20), xp BIGINT DEFAULT 0, level INTEGER DEFAULT 0, total_xp BIGINT DEFAULT 0, last_message TIMESTAMP, rank INTEGER DEFAULT 0, PRIMARY KEY (guild_id, user_id));
    CREATE TABLE temp_data (key VARCHAR(255) PRIMARY KEY, value JSONB NOT NULL, expires_at TIMESTAMP, created_at TIMESTAMP DEFAULT NOW());
    CREATE TABLE cache_data (key VARCHAR(255) PRIMARY KEY, value JSONB NOT NULL, expires_at TIMESTAMP, created_at TIMESTAMP DEFAULT NOW());
  `);
  for (const [id, account] of Object.entries(accounts)) await put(accountKey(id), account);
  pgDb.pool = pool; pgDb.isConnected = true; wrapper.db = pgDb; wrapper.initialized = true; wrapper.useFallback = false;
  return { db: wrapper };
}
export const put = (key, value) => sql.query('INSERT INTO temp_data (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2', [key, JSON.stringify(value)]);
export const stored = async (key) => (await sql.query('SELECT value FROM temp_data WHERE key = $1', [key])).rows[0]?.value;
export const account = (id) => stored(accountKey(id));
export const remove = (key) => sql.query('DELETE FROM temp_data WHERE key = $1', [key]);
/** What Grand City, Bistro, B-Home and the marketplace do: change only the wallet, inside a transaction of their own. */
export const elsewhere = (id, delta) => sql.query("UPDATE temp_data SET value = jsonb_set(value, '{wallet}', to_jsonb((value->>'wallet')::bigint + $2::bigint)) WHERE key = $1", [accountKey(id), delta]);
export const dropConnection = (queries = 1) => { pool.failing = queries; };
export const closeDatabase = () => sql?.close();
