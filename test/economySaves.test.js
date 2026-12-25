// Accounts must come out right when two things change them at the same moment. To run it:
//   npm install --no-save @electric-sql/pglite
//   npm run test:economy
import test from 'node:test';
import assert from 'node:assert/strict';
import { GUILD, KAI, NOVA, account, accountKey, closeDatabase, dropConnection, elsewhere, freshDatabase, missing, put, remove } from './support/economyDatabase.js';
import * as economy from '../src/utils/economy.js';

const { getEconomyData, setEconomyData, updateBalance } = economy;
test.after(closeDatabase);
const START = { [KAI]: { wallet: 1000, bank: 500, inventory: { fishing_rod: 1 } }, [NOVA]: { wallet: 200, bank: 0 } };
const check = (name, run, accounts = START) => test(name, { skip: missing }, async () => run(await freshDatabase(accounts)));
const load = (client, id = KAI) => getEconomyData(client, GUILD, id);
const save = (client, data, id = KAI, options) => setEconomyData(client, GUILD, id, data, options);

// ---------------------------------------------------------------- nothing gets lost
check('keeps a purchase made in a game while a command was running', async (client) => {
  const data = await load(client); await elsewhere(KAI, -400); data.wallet += 300; assert.equal(await save(client, data), true);
  assert.equal((await account(KAI)).wallet, 900);
});
check('keeps a deposit made in a game while a command was running', async (client) => {
  const data = await load(client); await elsewhere(KAI, 700); data.wallet -= 100; assert.equal(await save(client, data), true);
  assert.equal((await account(KAI)).wallet, 1600);
});
check('counts two commands that run at the same moment', async (client) => {
  const [one, two] = await Promise.all([load(client), load(client)]); one.wallet -= 100; two.wallet -= 250; two.bank += 250;
  assert.deepEqual(await Promise.all([save(client, one), save(client, two)]), [true, true]);
  const now = await account(KAI); assert.equal(now.wallet, 650); assert.equal(now.bank, 750);
});
check('counts items that are bought at the same moment', async (client) => {
  const [one, two] = await Promise.all([load(client), load(client)]); one.inventory.lucky_charm = 1; two.inventory.lucky_charm = 2; two.inventory.fishing_rod += 1;
  await save(client, one); await save(client, two); assert.deepEqual((await account(KAI)).inventory, { fishing_rod: 2, lucky_charm: 3 });
});
check('leaves alone what a command did not touch', async (client) => {
  const data = await load(client); await put(accountKey(KAI), { ...START[KAI], bank: 9000, nickname: 'new' }); data.wallet += 1; await save(client, data);
  const now = await account(KAI); assert.equal(now.bank, 9000); assert.equal(now.nickname, 'new'); assert.equal(now.wallet, 1001);
});
check('saves the same account twice without counting anything twice', async (client) => {
  const data = await load(client); data.wallet -= 100; await save(client, data); await elsewhere(KAI, -50); data.wallet += 30; await save(client, data);
  assert.equal((await account(KAI)).wallet, 880);
});
check('shows the real balance after saving', async (client) => {
  const data = await load(client); await elsewhere(KAI, -400); data.wallet += 300; await save(client, data); assert.equal(data.wallet, 900);
});

// ---------------------------------------------------------------- nothing happens twice
check('pays a daily reward once when it is claimed twice at the same moment', async (client) => {
  const claims = await Promise.all([load(client), load(client)]); claims.forEach((data, i) => { data.wallet += 5000; data.lastDaily = 1700000000000 + i; data.dailyStreak = 1; });
  assert.deepEqual((await Promise.all(claims.map((data) => save(client, data)))).sort(), [false, true]); assert.equal((await account(KAI)).wallet, 6000);
});
check('pays a role reward once, even if both claims look the same', async (client) => {
  const claims = await Promise.all([load(client), load(client)]); for (const data of claims) { data.wallet += 900; data.inventory.roleRewardClaims = { 10: true }; }
  assert.deepEqual((await Promise.all(claims.map((data) => save(client, data)))).sort(), [false, true]); assert.equal((await account(KAI)).wallet, 1900);
});
check('pays two different role rewards that arrive together', async (client) => {
  const [one, two] = await Promise.all([load(client), load(client)]); one.wallet += 900; one.inventory.roleRewardClaims = { 10: true }; two.wallet += 100; two.inventory.roleRewardClaims = { 20: true };
  await save(client, one); await save(client, two); const now = await account(KAI); assert.equal(now.wallet, 2000); assert.deepEqual(now.inventory.roleRewardClaims, { 10: true, 20: true });
});

// ---------------------------------------------------------------- nothing is spent twice
check('refuses to spend money that is already gone, and changes nothing', async (client) => {
  const data = await load(client); await elsewhere(KAI, -800); data.wallet -= 500; data.inventory.pickaxe = 1; assert.equal(await save(client, data), false);
  const now = await account(KAI); assert.equal(now.wallet, 200); assert.deepEqual(now.inventory, { fishing_rod: 1 });
});
check('refuses to use an item that is already used up', async (client) => {
  const [one, two] = await Promise.all([load(client), load(client)]); one.inventory.fishing_rod -= 1; two.inventory.fishing_rod -= 1;
  assert.equal(await save(client, one), true); assert.equal(await save(client, two), false);
});
check('a fine takes what is left', async (client) => {
  const data = await load(client); await elsewhere(KAI, -800); data.wallet -= 500; assert.equal(await save(client, data, KAI, { takeWhatIsLeft: true }), true); assert.equal((await account(KAI)).wallet, 0);
});
check('taking back a reward never leaves less than nothing', async (client) => { const now = await updateBalance(client, GUILD, KAI, { wallet: -5000 }); assert.equal(now.wallet, 0); assert.equal((await account(KAI)).bank, 500); });

// ---------------------------------------------------------------- trouble with the database
check('does not replace an account it could not read', async (client) => {
  dropConnection(3); const data = await load(client); dropConnection(0); assert.equal(data.wallet, 0); data.wallet += 300; await save(client, data);
  const now = await account(KAI); assert.equal(now.wallet, 1300); assert.equal(now.bank, 500); assert.deepEqual(now.inventory, { fishing_rod: 1 });
});
check('does not give a second daily reward after a failed read', async (client) => {
  dropConnection(3); const data = await load(client); dropConnection(0); data.wallet += 5000; data.lastDaily = 1700000000500; assert.equal(await save(client, data), false); assert.equal((await account(KAI)).wallet, 1000);
}, { [KAI]: { wallet: 1000, lastDaily: 1700000000000 } });
check('says so when saving fails', async (client) => { const data = await load(client); data.wallet += 300; dropConnection(20); assert.equal(await save(client, data), false); dropConnection(0); assert.equal((await account(KAI)).wallet, 1000); });
check('an old account from before does not replace the current one', async (client) => {
  const reads = { ...client, db: { get: async () => null, set: (...a) => client.db.set(...a), update: (...a) => client.db.update(...a), list: async () => [`guild:${GUILD}:economy:${KAI}`] } }; reads.db.get = async (key) => (key.startsWith('guild:') ? { wallet: 7, bank: 7 } : null);
  await getEconomyData(reads, GUILD, KAI); assert.equal((await account(KAI)).wallet, 1000);
});

// ---------------------------------------------------------------- accounts that come and go
check('opens an account for a new member', async (client) => { const data = await load(client, NOVA); data.wallet += 50; assert.equal(await save(client, data, NOVA), true); assert.equal((await account(NOVA)).wallet, 50); }, {});
check('two first commands of a new member both count', async (client) => {
  const [one, two] = await Promise.all([load(client, NOVA), load(client, NOVA)]); one.wallet += 50; two.wallet += 20; await Promise.all([save(client, one, NOVA), save(client, two, NOVA)]); assert.equal((await account(NOVA)).wallet, 70);
}, {});
check('does not bring back an account that was wiped', async (client) => { const data = await load(client); await remove(accountKey(KAI)); data.wallet += 10; await save(client, data); const now = await account(KAI); assert.equal(now.wallet, 10); assert.equal(now.bank, 0); });
check('still stores the current level', async (client) => {
  const [one, two] = await Promise.all([load(client), load(client)]); one.level = 12; two.level = 12; one.wallet += 1; two.wallet += 1; assert.deepEqual([await save(client, one), await save(client, two)], [true, true]); assert.equal((await account(KAI)).level, 12);
});
check('works the same without a database', async () => {
  const { MemoryStorage } = await import('../src/utils/memoryStorage.js'); const client = { db: new MemoryStorage() };
  const [one, two] = await Promise.all([load(client), load(client)]); one.wallet += 50; two.wallet += 20; await save(client, one); await save(client, two); assert.equal((await load(client)).wallet, 70);
});

// ---------------------------------------------------------------- commands that cannot go on without saving
check('stops a command and tells the member why', async (client) => {
  const data = await load(client); await elsewhere(KAI, -800); data.wallet -= 500;
  await assert.rejects(economy.saveEconomyData(client, GUILD, KAI, data), (error) => /not enough left/i.test(error.userMessage));
  const claims = await Promise.all([load(client), load(client)]); claims.forEach((d, i) => { d.lastDaily = 5 + i; }); await economy.saveEconomyData(client, GUILD, KAI, claims[0]);
  await assert.rejects(economy.saveEconomyData(client, GUILD, KAI, claims[1]), (error) => /at the same moment/i.test(error.userMessage));
});
