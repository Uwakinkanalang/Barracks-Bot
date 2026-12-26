// The arcade machines in Barracks: Grand City, on a throwaway in-memory Postgres. To run it:
//   npm install --no-save @electric-sql/pglite
//   node --test test/wagers.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { registerGrandCityRoutes } from '../src/services/grandCityWallet.js';
import { WAGER_TABLES, createWagerHandler } from '../src/services/wagerService.js';

const { PGlite } = await import('@electric-sql/pglite').catch(() => ({}));
const GUILD = '900000000000000001', KAI = '100000000000000001', NOVA = '100000000000000002', STRANGER = '100000000000000003';
const SECRET = 'a-long-test-secret-that-is-not-used-anywhere';
const db = PGlite && new PGlite();
test.after(() => db?.close());

async function bot() {
  await db.exec(`
    DROP TABLE IF EXISTS grandcity_wallet_transactions, bgames_wager_transactions, bgames_mine_rounds, economy, temp_data, users, guilds;
    CREATE TABLE guilds (id VARCHAR(20) PRIMARY KEY, created_at TIMESTAMP DEFAULT NOW());
    CREATE TABLE users (id VARCHAR(20) PRIMARY KEY, created_at TIMESTAMP DEFAULT NOW());
    CREATE TABLE economy (guild_id VARCHAR(20) REFERENCES guilds(id), user_id VARCHAR(20) REFERENCES users(id), balance BIGINT DEFAULT 0, bank BIGINT DEFAULT 0, data JSONB DEFAULT '{}', updated_at TIMESTAMP DEFAULT NOW(), PRIMARY KEY (guild_id, user_id));
    CREATE TABLE temp_data (key VARCHAR(255) PRIMARY KEY, value JSONB NOT NULL, expires_at TIMESTAMP);
    INSERT INTO temp_data (key, value) VALUES ('global:economy:${KAI}', '{"wallet": 50000, "bank": 700, "inventory": {"rod": 1}}'), ('global:economy:${NOVA}', '{"wallet": 150}');
  `);
  for (const sql of WAGER_TABLES) await db.query(sql);
  let turn = Promise.resolve();
  const pool = {
    query: (text, values) => db.query(text, values),
    async connect() { const before = turn; let done; turn = new Promise((r) => (done = r)); await before; return { query: (text, values) => db.query(text, values), release: done }; },
  };
  const members = { cache: new Map(), fetch: async (id) => { if (id === STRANGER) throw Object.assign(new Error('Unknown Member'), { code: 10007 }); return { user: { id, bot: false } }; } };
  const client = { guilds: { cache: new Map([[GUILD, { members }]]) } }, errors = [], logger = { error: (...a) => errors.push(a.join(' ')) };
  const account = async (_guild, id) => (await pool.query('SELECT value FROM temp_data WHERE key=$1', ['global:economy:' + id])).rows[0]?.value || { wallet: 0, bank: 0 };
  const app = express(), wager = createWagerHandler({ discord: client, database: () => pool, guild: () => GUILD, account, ready: Promise.resolve(true), logger });
  await registerGrandCityRoutes(app, { client, pool, secret: () => SECRET, guildId: () => GUILD, logger, account, wager });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); }), base = `http://127.0.0.1:${server.address().port}/internal/grandcity/`;
  let n = 0; const id = (who) => `gc:${who}:w${++n}0000000`;
  const send = async (body, secret = SECRET) => { const r = await fetch(base + 'wager', { method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json().catch(() => ({}))) }; };
  return { errors, send, id, play: (who, o) => send({ discordId: who, requestId: id(who), action: 'play', ...o }), account: (who) => account(GUILD, who), wallet: async (who) => (await account(GUILD, who)).wallet, stop: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}
const check = (name, run) => test(name, { skip: !PGlite && 'needs @electric-sql/pglite' }, async () => { const b = await bot(); try { await run(b); assert.deepEqual(b.errors, []); } finally { await b.stop(); } });

check('every machine pays exactly what its answer says', async (b) => {
  let has = 50000;
  for (const o of [{ game: 'bcoinflip', choice: 'heads' }, { game: 'btalpak', choice: 'Wala' }, { game: 'bslot' }, { game: 'broulette', betType: 'red' }, { game: 'broulette', betType: 'number', number: 0 }]) for (let i = 0; i < 6; i++) {
    const r = await b.play(KAI, { bet: 1000, ...o }); assert.equal(r.status, 200, r.error); assert.equal(r.net, r.payout - 1000); has += r.net; assert.equal(r.wallet, has); assert.equal(await b.wallet(KAI), has);
  }
  const all = await b.account(KAI); assert.equal(all.bank, 700); assert.deepEqual(all.inventory, { rod: 1 });
});
check('asking twice for the same bet bets once', async (b) => {
  const body = { discordId: KAI, requestId: b.id(KAI), action: 'play', game: 'bcoinflip', choice: 'tails', bet: 500 }, all = await Promise.all([b.send(body), b.send(body), b.send(body)]);
  for (const r of all) { assert.equal(r.status, 200); assert.deepEqual(r.result, all[0].result); assert.equal(r.wallet, all[0].wallet); }
  assert.equal(await b.wallet(KAI), all[0].wallet); assert.equal(Math.abs(all[0].wallet - 50000), 500);
});
check('only the game server gets in, and only with ids of its own', async (b) => {
  const bet = { discordId: KAI, action: 'play', game: 'bcoinflip', choice: 'heads', bet: 500 };
  assert.equal((await b.send({ ...bet, requestId: b.id(KAI) }, 'wrong')).status, 401);
  assert.equal((await b.send({ ...bet, requestId: b.id(NOVA) })).status, 400);
  assert.equal((await b.send({ ...bet, requestId: 'short' })).status, 400);
  assert.equal(await b.wallet(KAI), 50000);
});
check('nobody bets more than they have, outside the limits, or without being a member', async (b) => {
  const flip = { game: 'bcoinflip', choice: 'heads' };
  const broke = await b.play(NOVA, { ...flip, bet: 200 }); assert.equal(broke.status, 409); assert.equal(broke.wallet, 150);
  for (const bet of [0, 99, -500, 250001, 1.5, '1e9', null]) assert.equal((await b.play(KAI, { ...flip, bet })).status, 400, String(bet));
  assert.equal((await b.play(KAI, { game: 'broulette', betType: 'red', bet: 500 })).status, 400);
  assert.equal((await b.play(KAI, { game: 'bjackpot', bet: 500 })).status, 400);
  assert.equal((await b.play(STRANGER, { ...flip, bet: 500 })).status, 403);
  assert.equal(await b.wallet(KAI), 50000); assert.equal(await b.wallet(NOVA), 150);
});
check('a mine round takes the bet once and pays when cashed out', async (b) => {
  const on = (o) => b.play(KAI, { game: 'bmine', ...o }), start = await on({ action: 'start', bet: 1000 }); assert.equal(start.status, 200, start.error); assert.equal(start.wallet, 49000); assert.equal(start.round.mines, undefined);
  const again = await on({ action: 'start', bet: 1000 }); assert.equal(again.requiresPick, true); assert.equal(again.round.id, start.round.id); assert.equal(await b.wallet(KAI), 49000);
  const mines = (await db.query('SELECT mines FROM bgames_mine_rounds WHERE id=$1', [start.round.id])).rows[0].mines, safe = [0, 1, 2, 3, 4, 5, 6, 7, 8].filter((t) => !mines.includes(t)), roundId = start.round.id;
  assert.equal((await on({ action: 'cashout', roundId })).status, 409);
  const one = await on({ action: 'pick', roundId, tile: safe[0] }); assert.equal(one.round.outcome, 'safe'); assert.equal(one.round.mines, undefined); await on({ action: 'pick', roundId, tile: safe[1] });
  const out = await on({ action: 'cashout', roundId }); assert.equal(out.round.payout, Math.floor(1000 * 0.97 / ((6 / 9) * (5 / 8)))); assert.equal(out.wallet, 49000 + out.round.payout); assert.equal(await b.wallet(KAI), out.wallet);
  assert.equal((await on({ action: 'cashout', roundId })).status, 409); assert.equal(await b.wallet(KAI), out.wallet);
});
check('a mine ends the round, and nobody plays the round of someone else', async (b) => {
  const { round } = await b.play(KAI, { game: 'bmine', action: 'start', bet: 1000 }), mines = (await db.query('SELECT mines FROM bgames_mine_rounds WHERE id=$1', [round.id])).rows[0].mines;
  assert.equal((await b.play(NOVA, { game: 'bmine', action: 'pick', roundId: round.id, tile: mines[0] })).status, 404);
  const hit = await b.play(KAI, { game: 'bmine', action: 'pick', roundId: round.id, tile: mines[0] }); assert.equal(hit.round.status, 'lost'); assert.deepEqual(hit.round.mines, mines);
  assert.equal((await b.play(KAI, { game: 'bmine', action: 'cashout', roundId: round.id })).status, 409); assert.equal(await b.wallet(KAI), 49000);
});
check('a round that ran out of time gives the bet back', async (b) => {
  const { round } = await b.play(KAI, { game: 'bmine', action: 'start', bet: 1000 }); await db.query("UPDATE bgames_mine_rounds SET expires_at=NOW()-INTERVAL '1 minute'");
  const late = await b.play(KAI, { game: 'bmine', action: 'pick', roundId: round.id, tile: 0 }); assert.equal(late.round.status, 'expired'); assert.equal(late.wallet, 50000); assert.equal(await b.wallet(KAI), 50000);
});
