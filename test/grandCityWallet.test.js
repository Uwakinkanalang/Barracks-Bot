// Runs the real SQL in a throwaway in-memory Postgres. To run it:
//   npm install --no-save @electric-sql/pglite
//   node --test test/grandCityWallet.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { LIMIT, registerGrandCityRoutes } from '../src/services/grandCityWallet.js';

const { PGlite } = await import('@electric-sql/pglite').catch(() => ({}));
const GUILD = '900000000000000001', KAI = '100000000000000001', NOVA = '100000000000000002', STRANGER = '100000000000000003', ROBOT = '100000000000000004';
const SECRET = 'a-long-test-secret-that-is-not-used-anywhere';

const db = PGlite && new PGlite();
test.after(() => db?.close());

/** A bot with two members, its real tables, and only this service switched on. */
async function bot(options = {}) {
  await db.exec(`
    DROP TABLE IF EXISTS grandcity_wallet_transactions, economy, temp_data, users, guilds;
    CREATE TABLE guilds (id VARCHAR(20) PRIMARY KEY, created_at TIMESTAMP DEFAULT NOW());
    CREATE TABLE users (id VARCHAR(20) PRIMARY KEY, created_at TIMESTAMP DEFAULT NOW());
    CREATE TABLE economy (guild_id VARCHAR(20) REFERENCES guilds(id), user_id VARCHAR(20) REFERENCES users(id), balance BIGINT DEFAULT 0, bank BIGINT DEFAULT 0, data JSONB DEFAULT '{}', updated_at TIMESTAMP DEFAULT NOW(), PRIMARY KEY (guild_id, user_id));
    CREATE TABLE temp_data (key VARCHAR(255) PRIMARY KEY, value JSONB NOT NULL, expires_at TIMESTAMP);
    INSERT INTO temp_data (key, value) VALUES ('global:economy:${KAI}', '{"wallet": 50000, "bank": 700, "level": 4, "inventory": {"rod": 1}}'), ('global:economy:${NOVA}', '{"wallet": 100}');
  `);
  // PGlite is one connection, so transactions take turns the way row locks make them do in Postgres.
  let turn = Promise.resolve();
  const pool = {
    broken: false,
    query(text, values) { if (this.broken) return Promise.reject(new Error('database is away')); return db.query(text, values); },
    async connect() { if (this.broken) throw new Error('database is away'); const before = turn; let done; turn = new Promise((r) => (done = r)); await before; return { query: (text, values) => db.query(text, values), release: done }; },
  };
  const discord = { away: false, nick: '🐈‍⬛ BRK Kai' };
  const members = { fetch: async (id) => { if (discord.away) throw Object.assign(new Error('Discord is away'), { code: 500 }); if (id === STRANGER) throw Object.assign(new Error('Unknown Member'), { code: 10007 }); return { displayName: discord.nick, user: { id, bot: id === ROBOT } }; } };
  const app = express();
  const ready = registerGrandCityRoutes(app, {
    client: { guilds: { cache: new Map([[GUILD, { members }]]) } }, pool, secret: () => options.secret ?? SECRET, guildId: () => GUILD, logger: { error() {} },
    // What the bot does today: it answers with a starting balance when its database is away.
    account: async (_guild, id) => (await pool.query('SELECT value FROM temp_data WHERE key=$1', ['global:economy:' + id]).catch(() => null))?.rows[0]?.value || { wallet: 0, bank: 0 },
    capacity: (loaded) => 10000 + (loaded.level || 0) * 1000,
  });
  await ready;
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/internal/grandcity/wallet/`;
  const call = async (path, body, secret = SECRET) => { const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }); return { status: r.status, ...(await r.json().catch(() => ({}))) }; };
  let count = 0;
  const move = (discordId, delta, reason, requestId = `gc:${discordId}:o${++count}00000000`) => call('transaction', { discordId, requestId, delta, reason, note: 'Test' });
  return { db, pool, discord, base, call, move, balance: async (id) => (await call(id)).wallet, stop: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}
const check = (name, run, options) => test(name, { skip: !PGlite && 'needs @electric-sql/pglite' }, async () => { const b = await bot(options); try { await run(b); } finally { await b.stop(); } });

check('tells the game what a member has', async (b) => {
  const r = await b.call(KAI); assert.equal(r.status, 200); assert.equal(r.wallet, 50000);
});
check('tells the game the name a member has in the server, clan tag included', async (b) => {
  assert.equal((await b.call(KAI)).name, '🐈‍⬛ BRK Kai'); b.discord.nick = 'NEW Kai'; assert.equal((await b.call(KAI)).name, 'NEW Kai');
});
check('only answers with the right secret', async (b) => {
  assert.equal((await b.call(KAI, null, 'wrong')).status, 401);
  assert.equal((await b.call('transaction', { discordId: KAI, requestId: 'gc:x:12345678', delta: 5, reason: 'deposit' }, '')).status, 401);
  assert.equal(await b.balance(KAI), 50000);
});
check('answers a stranger before reading what they sent', async (b) => {
  const r = await fetch(b.base + 'transaction', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{ not json' }); assert.equal(r.status, 401);
});
check('stays switched off until a secret is set', async (b) => { assert.equal((await b.call(KAI, null, '')).status, 401); assert.equal((await b.call(KAI)).status, 401); }, { secret: '' });
check('does not accept a short secret', async (b) => { assert.equal((await b.call(KAI, null, 'short')).status, 401); }, { secret: 'short' });
check('knows strangers and bots are not members', async (b) => {
  assert.equal((await b.call(STRANGER)).status, 403); assert.equal((await b.call(ROBOT)).status, 403); assert.equal((await b.move(STRANGER, 10, 'deposit')).status, 403);
});
check('says "try again" instead of "not a member" when Discord is away', async (b) => {
  b.discord.away = true; assert.equal((await b.call(KAI)).status, 503); assert.equal((await b.move(KAI, -10, 'purchase')).status, 503);
});
check('says "try again" instead of 0 when the database is away', async (b) => { b.pool.broken = true; assert.equal((await b.call(KAI)).status, 503); assert.equal((await b.move(KAI, -10, 'purchase')).status, 503); });

check('takes and gives Bcash, and touches nothing else in the account', async (b) => {
  assert.equal((await b.move(KAI, -1050, 'purchase')).wallet, 48950); assert.equal((await b.move(KAI, 200, 'deposit')).wallet, 49150);
  const saved = (await b.db.query('SELECT value FROM temp_data WHERE key=$1', ['global:economy:' + KAI])).rows[0].value;
  assert.deepEqual(saved, { wallet: 49150, bank: 700, level: 4, inventory: { rod: 1 } });
  assert.equal(Number((await b.db.query('SELECT balance FROM economy WHERE user_id=$1', [KAI])).rows[0].balance), 49150);
});
check('makes a change once, however often it is asked', async (b) => {
  const id = `gc:${KAI}:o1234567890`; const all = await Promise.all([1, 2, 3, 4].map(() => b.move(KAI, -500, 'purchase', id)));
  assert.deepEqual(all.map((r) => r.wallet), [49500, 49500, 49500, 49500]); assert.equal(all.filter((r) => !r.duplicate).length, 1); assert.equal(await b.balance(KAI), 49500);
  await b.move(KAI, -300, 'purchase'); assert.equal((await b.move(KAI, -500, 'purchase', id)).wallet, 49200);
  const other = await b.move(KAI, -900, 'purchase', id); assert.equal(other.status, 409); assert.equal(await b.balance(KAI), 49200);
});
check('never goes below zero, and says what is left', async (b) => {
  const r = await b.move(NOVA, -101, 'purchase'); assert.equal(r.status, 409); assert.equal(r.wallet, 100); assert.ok(!r.limit); assert.equal(await b.balance(NOVA), 100);
});
check('turns down anything it does not know', async (b) => {
  for (const [delta, reason] of [[5, 'purchase'], [-5, 'deposit'], [5, 'gift'], [0, 'deposit'], [1.5, 'deposit'], ['5', 'deposit'], [1e12, 'deposit'], [5, 'constructor']]) assert.equal((await b.move(KAI, delta, reason)).status, 400, `${delta} ${reason}`);
  assert.equal((await b.move(KAI, 5, 'deposit', 'short')).status, 400); assert.equal((await b.move(KAI, 5, 'deposit', `gc:${NOVA}:o1234567890`)).status, 400); assert.equal((await b.call('123')).status, 400); assert.equal(await b.balance(KAI), 50000);
});

check('lets playing add only so much an hour', async (b) => {
  assert.equal((await b.move(KAI, LIMIT.hour, 'deposit')).status, 200); const r = await b.move(KAI, 1, 'deposit');
  assert.equal(r.status, 409); assert.equal(r.limit, true); assert.equal(r.wallet, 60000); assert.equal((await b.move(NOVA, 100, 'deposit')).status, 200);
});
check('lets playing add only so much a day', async (b) => {
  for (let i = 0; i < 3; i++) { assert.equal((await b.move(KAI, LIMIT.hour, 'deposit')).status, 200); await b.db.exec("UPDATE grandcity_wallet_transactions SET created_at = created_at - INTERVAL '2 hours'"); }
  assert.equal((await b.move(KAI, 1, 'deposit')).limit, true); await b.db.exec("UPDATE grandcity_wallet_transactions SET created_at = created_at - INTERVAL '1 day'"); assert.equal((await b.move(KAI, 1, 'deposit')).status, 200);
});
check('does not count cash that was only taken out and put back', async (b) => {
  assert.equal((await b.move(KAI, LIMIT.hour, 'deposit')).status, 200); assert.equal((await b.move(KAI, -4000, 'withdrawal')).status, 200);
  assert.equal((await b.move(KAI, 4001, 'deposit')).limit, true); assert.equal((await b.move(KAI, 4000, 'deposit')).status, 200);
});
check('pays back no more for homes than was spent', async (b) => {
  assert.equal((await b.move(KAI, 100, 'sale')).status, 409); await b.move(KAI, -1000, 'purchase'); assert.equal((await b.move(KAI, 700, 'sale')).status, 200); assert.equal((await b.move(KAI, 700, 'sale')).status, 409); assert.equal(await b.balance(KAI), 49700);
});
check('only completes transfers that another member really sent', async (b) => {
  const id = `gc:${KAI}:w1234567890`; assert.equal((await b.move(NOVA, 1200, 'transfer_in', id + ':in')).status, 409);
  assert.equal((await b.move(KAI, -1200, 'transfer_out', id)).wallet, 48800); assert.equal((await b.move(NOVA, 1300, 'transfer_in', id + ':in')).status, 409);
  assert.equal((await b.move(NOVA, 1200, 'transfer_in', id + ':in')).wallet, 1300); assert.equal((await b.move(NOVA, 1200, 'transfer_in', id + ':in')).duplicate, true); assert.equal(await b.balance(NOVA), 1300);
});
check('counts correctly when many changes arrive at the same moment', async (b) => {
  await Promise.all(Array.from({ length: 30 }, () => b.move(KAI, -100, 'purchase'))); assert.equal(await b.balance(KAI), 47000);
  const all = await Promise.all(Array.from({ length: 12 }, () => b.move(KAI, 1000, 'deposit'))); assert.equal(all.filter((r) => r.status === 200).length, 10); assert.equal(await b.balance(KAI), 57000);
});

const bank = (b, who, amount, id = `gc:${who}:bank${Math.random().toString(36).slice(2, 12)}`) => fetch(b.base.replace('wallet/', 'bank'), { method: 'POST', headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' }, body: JSON.stringify({ discordId: who, requestId: id, amount }) }).then(async (r) => ({ status: r.status, ...(await r.json().catch(() => ({}))) }));
const stored = async (who) => { const v = (await db.query('SELECT value FROM temp_data WHERE key=$1', ['global:economy:' + who])).rows[0].value, e = (await db.query('SELECT balance, bank, data FROM economy WHERE user_id=$1', [who])).rows[0]; assert.equal(Number(e.balance), v.wallet); assert.equal(Number(e.data.wallet), v.wallet); return v; };

check('tells the game what is in the bank and how much fits', async (b) => {
  const r = await b.call(KAI); assert.equal(r.bank, 700); assert.equal(r.bankMax, 14000);
});
check('moves bCash into the bank and back, and creates none', async (b) => {
  assert.deepEqual(await bank(b, KAI, 5000), { status: 200, wallet: 45000, bank: 5700, bankMax: 14000, duplicate: false });
  assert.deepEqual(await bank(b, KAI, -1700), { status: 200, wallet: 46700, bank: 4000, bankMax: 14000, duplicate: false });
  const v = await stored(KAI); assert.equal(v.wallet, 46700); assert.equal(v.bank, 4000); assert.deepEqual(v.inventory, { rod: 1 });
});
check('refuses more than there is, more than fits, and nonsense', async (b) => {
  const full = await bank(b, KAI, 13301); assert.equal(full.status, 409); assert.equal(full.full, true); assert.equal(full.bank, 700);
  assert.equal((await bank(b, KAI, -701)).status, 409); assert.equal((await bank(b, NOVA, 101)).status, 409);
  for (const n of [0, 1.5, '5', null, 1e12]) assert.equal((await bank(b, KAI, n)).status, 400, String(n));
  assert.equal((await bank(b, KAI, 5, 'gc:' + NOVA + ':12345678')).status, 400); assert.equal((await bank(b, STRANGER, 5)).status, 403);
  assert.equal((await b.call(KAI)).wallet, 50000);
});
check('moves it once, however often it is asked for', async (b) => {
  const id = 'gc:' + KAI + ':same-bank-move', all = await Promise.all([1, 2, 3].map(() => bank(b, KAI, 1000, id)));
  assert.deepEqual(all.map((r) => [r.wallet, r.bank]), [[49000, 1700], [49000, 1700], [49000, 1700]]);
  assert.equal((await bank(b, KAI, 2000, id)).status, 409);
});
check('does not count bank moves as earnings', async (b) => {
  await bank(b, KAI, 9000); for (let i = 0; i < 3; i++) { await bank(b, KAI, -3000); }
  assert.equal((await b.move(KAI, LIMIT.hour, 'deposit')).status, 200); assert.equal((await b.move(KAI, 1, 'deposit')).status, 409);
});
check('pays with the bank card only when asked to, and only for what the wallet lacks', async (b) => {
  await db.query("UPDATE temp_data SET value = '{\"wallet\": 300, \"bank\": 900}' WHERE key = $1", ['global:economy:' + KAI]);
  const pay = (delta, card) => b.call('transaction', { discordId: KAI, requestId: 'gc:' + KAI + ':card' + delta + card, delta, reason: 'purchase', card, note: 'Test' });
  assert.equal((await pay(-500)).status, 409); assert.equal((await pay(-1201, true)).status, 409);
  const r = await pay(-500, true); assert.deepEqual([r.wallet, r.bank], [0, 700]); const v = await stored(KAI); assert.deepEqual([v.wallet, v.bank], [0, 700]);
  assert.deepEqual(await pay(-500, true).then((q) => [q.wallet, q.bank, q.duplicate]), [0, 700, true]);
  assert.equal((await b.call('transaction', { discordId: KAI, requestId: 'gc:' + KAI + ':wire0001', delta: -100, reason: 'transfer_out', card: true })).status, 409);
});
check('an odd bank balance never gets in the way of the wallet', async (b) => {
  for (const [odd, shown] of [['700.75', 700], ['-5', 0], ['null', 0], ['"many"', 0]]) {
    await db.query('UPDATE temp_data SET value = jsonb_set(value, \'{bank}\', $2::jsonb) WHERE key = $1', ['global:economy:' + KAI, odd]);
    assert.equal((await b.call(KAI)).bank, shown); const had = await b.balance(KAI); assert.equal((await b.move(KAI, -10, 'purchase')).wallet, had - 10);
    assert.equal(JSON.stringify((await db.query('SELECT value FROM temp_data WHERE key=$1', ['global:economy:' + KAI])).rows[0].value.bank), odd);
  }
});
