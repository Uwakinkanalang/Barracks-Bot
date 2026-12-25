// The real commands, with something else changing the account at the worst possible moment. bCash may never appear from
// nothing, and nothing may be handed out that was not paid for. Run with: npm run test:economy
import test from 'node:test';
import assert from 'node:assert/strict';
import { GUILD, KAI, NOVA, account, accountKey, closeDatabase, elsewhere, freshDatabase, missing, put, stored } from './support/economyDatabase.js';

const load = async (file) => (await import(`../src/${file}`)).default;
test.after(closeDatabase);
const CLANS = `guild:${GUILD}:clans`;
const check = (name, run, accounts = { [KAI]: { wallet: 1000, bank: 0 }, [NOVA]: { wallet: 1000, bank: 0 } }) => test(name, { skip: missing }, async () => { const random = Math.random; try { await run(await freshDatabase(accounts)); } finally { Math.random = random; } });
const wallets = async () => (await account(KAI)).wallet + (await account(NOVA)).wallet;

/** The same database, with `meanwhile` happening after an account was loaded and before it is saved. */
const during = (client, meanwhile) => { let done = false; const db = Object.create(client.db); db.update = async (...args) => { if (!done) { done = true; await meanwhile(); } return client.db.update(...args); }; return { ...client, db }; };
/** The same database, which cannot save the account of `id`. */
const cannotSave = (client, id, times = 1) => { let left = times; const db = Object.create(client.db); db.update = async (key, change) => { if (key === accountKey(id) && left-- > 0) throw new Error('Connection terminated unexpectedly'); return client.db.update(key, change); }; return { ...client, db }; };

function interaction(client, options = {}, id = KAI) {
  const said = [], roles = new Set(), tell = async (message) => { said.push(typeof message === 'string' ? message : message.content || JSON.stringify(message.embeds?.map((e) => e.data || e))); };
  const user = (userId) => ({ id: userId, username: userId === KAI ? 'Kai' : 'Nova', bot: false, displayAvatarURL: () => '' });
  return {
    said, roles, client, id: '1', guildId: GUILD, user: user(id), createdTimestamp: Date.now(), deferred: true, replied: false, isChatInputCommand: () => true, isCommand: () => true, inGuild: () => true,
    reply: tell, editReply: tell, followUp: tell,
    options: { getSubcommand: () => options.subcommand, getSubcommandGroup: () => null, getString: (name) => String(options[name]), getInteger: (name) => options[name] ?? null, getUser: () => user(options.user), get: (name) => options[name] },
    guild: { id: GUILD, roles: { cache: new Map([['77', { id: '77', toString: () => '@Premium' }]]) }, members: { fetch: async () => null } },
    member: { roles: { cache: roles, add: async (role) => roles.add(role.id), remove: async (role) => roles.delete(role.id ?? role) } },
  };
}

check('a payment does not arrive when the sender has already spent the money', async (client) => {
  const { default: Service } = await import('../src/services/economyService.js'); const busy = during(client, () => elsewhere(KAI, -900));
  await assert.rejects(Service.transferMoney(busy, GUILD, KAI, NOVA, 500), (error) => /not enough left/.test(error.userMessage)); assert.equal((await account(KAI)).wallet, 100); assert.equal((await account(NOVA)).wallet, 1000);
});
check('a payment that cannot arrive goes back to the sender', async (client) => {
  const { default: Service } = await import('../src/services/economyService.js'); let once = false; const broken = cannotSave(client, NOVA), db = Object.create(broken.db); db.update = async (key, change) => { if (key === accountKey(NOVA) && !once) { once = true; await elsewhere(KAI, -100); } return broken.db.update(key, change); };
  await assert.rejects(Service.transferMoney({ ...broken, db }, GUILD, KAI, NOVA, 500), (error) => /try again/.test(error.userMessage)); assert.equal((await account(KAI)).wallet, 900); assert.equal((await account(NOVA)).wallet, 1000);
});
check('a normal payment still works', async (client) => {
  const { default: Service } = await import('../src/services/economyService.js'); const r = await Service.transferMoney(client, GUILD, KAI, NOVA, 500); assert.equal(r.senderNewBalance, 500); assert.equal(r.receiverNewBalance, 1500); assert.equal(await wallets(), 2000);
});

const clan = (bankBalance) => put(CLANS, [{ id: 'c1', name: 'Alpha', tag: 'A', status: 'approved', leaderId: KAI, viceLeaderId: NOVA, memberIds: [], bankBalance, bankTransactions: [] }]);
const clanBank = async () => (await stored(CLANS))[0].bankBalance;
check('a clan deposit needs the money to be there', async (client) => {
  await clan(0); const command = await load('commands/Community/clan.js'), i = interaction(during(client, () => elsewhere(KAI, -900)), { subcommand: 'deposit', amount: '500' });
  await command.execute(i, {}, i.client); assert.equal(await clanBank(), 0); assert.equal((await account(KAI)).wallet, 100); assert.doesNotMatch(i.said.join(), /✅/);
});
check('a clan bank is emptied only once', async (client) => {
  await clan(800); const command = await load('commands/Community/clan.js'), tries = [KAI, KAI, NOVA].map((id) => interaction(client, { subcommand: 'withdraw', amount: 'all' }, id));
  await Promise.all(tries.map((i) => command.execute(i, {}, client))); assert.equal(await clanBank(), 0); assert.equal(await wallets(), 2800); assert.equal((await stored(CLANS))[0].bankTransactions.length, 1);
});
check('a clan withdrawal that cannot be paid out stays in the clan bank', async (client) => {
  await clan(800); const command = await load('commands/Community/clan.js'), broken = cannotSave(client, KAI), i = interaction(broken, { subcommand: 'withdraw', amount: '300' });
  await command.execute(i, {}, broken); assert.equal(await clanBank(), 800); assert.equal((await account(KAI)).wallet, 1000); assert.doesNotMatch(i.said.join(), /✅/);
});
check('a clan deposit that cannot arrive goes back to the member', async (client) => {
  await clan(800); const command = await load('commands/Community/clan.js'), db = Object.create(client.db); db.update = async (key, change) => { if (key === CLANS) throw new Error('Connection terminated unexpectedly'); return client.db.update(key, change); }; const broken = { ...client, db }, i = interaction(broken, { subcommand: 'deposit', amount: '300' });
  await command.execute(i, {}, broken); assert.equal((await account(KAI)).wallet, 1000); assert.equal(await clanBank(), 800); assert.match(i.said[0], /everything was put back/);
});
check('clan deposits and withdrawals still work', async (client) => {
  await clan(100); const command = await load('commands/Community/clan.js'); let i = interaction(client, { subcommand: 'deposit', amount: '400' }); await command.execute(i, {}, client); assert.match(i.said[0], /✅ Deposited/); assert.equal(await clanBank(), 500);
  i = interaction(client, { subcommand: 'withdraw', amount: 'all' }); await command.execute(i, {}, client); assert.match(i.said[0], /✅ Withdrew/); assert.equal(await clanBank(), 0); assert.equal((await account(KAI)).wallet, 1100);
});

check('a robber gets nothing when the victim has just spent it', async (client) => {
  Math.random = () => 0; const command = await load('commands/Economy/rob.js'), busy = during(client, () => elsewhere(NOVA, -1000)), i = interaction(busy, { user: NOVA });
  await assert.rejects(command.execute(i, {}, busy)); assert.equal((await account(KAI)).wallet, 1000); assert.equal((await account(NOVA)).wallet, 0);
});
check('two robberies at the same moment count as one', async (client) => {
  Math.random = () => 0; const command = await load('commands/Economy/rob.js'); await Promise.allSettled([1, 2].map(() => command.execute(interaction(client, { user: NOVA }), {}, client)));
  assert.equal((await account(KAI)).wallet, 1150); assert.equal((await account(NOVA)).wallet, 850);
});
check('a failed robbery takes a fine and leaves the victim alone', async (client) => {
  Math.random = () => 0.999; const command = await load('commands/Economy/rob.js'), busy = during(client, () => elsewhere(KAI, -950)); await command.execute(interaction(busy, { user: NOVA }), {}, busy);
  assert.equal((await account(KAI)).wallet, 0); assert.equal((await account(NOVA)).wallet, 1000);
});
check('a normal robbery still works', async (client) => { Math.random = () => 0; const command = await load('commands/Economy/rob.js'), i = interaction(client, { user: NOVA }); await command.execute(i, {}, client); assert.equal((await account(KAI)).wallet, 1150); assert.equal(await wallets(), 2000); assert.match(i.said.join(), /1,150/); });

check('a bet that is already spent is not played', async (client) => {
  Math.random = () => 0.999; const command = await load('commands/Economy/coinflip.js'), busy = during(client, () => elsewhere(KAI, -900)), i = interaction(busy, { bet: '500', amount: '500', guess: 'heads', side: 'heads', choice: 'heads' });
  await assert.rejects(command.execute(i, {}, busy)); assert.equal((await account(KAI)).wallet, 100);
});
check('a role that was not paid for is taken back', async (client) => {
  await put(`guild:${GUILD}:config`, { premiumRoleId: '77' }); const command = await load('commands/Economy/buy.js'), db = Object.create(client.db); let first = true;
  db.get = async (key, fallback) => (/config/.test(key) ? { premiumRoleId: '77' } : client.db.get(key, fallback)); db.update = async (...args) => { if (first) { first = false; await elsewhere(KAI, -999000); } return client.db.update(...args); };
  const busy = { ...client, db }, i = interaction(busy, { item_id: 'premium_role', item: 'premium_role', quantity: 1 }); await assert.rejects(command.execute(i, {}, busy), /not saved/); assert.equal(i.roles.size, 0); assert.equal((await account(KAI)).wallet, 1000);
}, { [KAI]: { wallet: 1000000, bank: 0 } });
check('a game does not start when the bet is already spent', async (client) => {
  const { removeMoney, addMoney } = await import('../src/utils/economy.js'); await assert.rejects(removeMoney(during(client, () => elsewhere(KAI, -900)), GUILD, KAI, 500, 'wallet'), (error) => /not enough left/.test(error.userMessage)); assert.equal((await account(KAI)).wallet, 100);
  assert.equal((await addMoney(during(client, () => elsewhere(KAI, -100)), GUILD, KAI, 500, 'wallet')).newBalance, 500);
});

/** Start a two-player game and press one button twice at the same moment, like a double click. */
async function doubleClick(client, file, options, button) {
  const command = await load(file), heard = {}, message = { edit: async () => {}, createMessageComponentCollector: () => ({ on: (name, run) => { heard[name] = run; }, stop: () => {} }) }, i = interaction(client, options);
  i.reply = async () => message; i.fetchReply = async () => message; i.guild.members.fetch = async () => ({ displayName: 'Nova' }); i.user.displayAvatarURL = () => 'https://example.com/a.png'; const other = i.options.getUser(); other.displayAvatarURL = () => 'https://example.com/a.png'; i.options.getUser = () => other; i.options.getInteger = () => 300;
  await command.execute(i, {}, client); const press = () => heard.collect({ user: { id: NOVA }, customId: button, reply: async () => {}, update: async () => {}, deferUpdate: async () => {} }); await Promise.allSettled([press(), press()]);
}
check('a double click on Accept takes each bet once', async (client) => { await doubleClick(client, 'commands/Economy/rps.js', { user: NOVA }, 'rps:1:accept'); assert.equal((await account(KAI)).wallet, 700); assert.equal((await account(NOVA)).wallet, 700); });
check('a double click on Join takes the bet once', async (client) => { await doubleClick(client, 'commands/Fun/tictactoe.js', { user: NOVA }, 'tictactoe:1:join'); assert.equal((await account(KAI)).wallet, 700); assert.equal((await account(NOVA)).wallet, 700); });

test('purchases and clan reviews run one at a time', async () => {
  const { oneAtATime } = await import('../src/utils/oneAtATime.js'); let runs = 0; const said = [], press = (customId, id = KAI) => oneAtATime({ customId, user: { id }, reply: async (m) => said.push(m.content) }, async () => { runs++; await new Promise((r) => setTimeout(r, 20)); });
  await Promise.all([press('roleShop:buy:1:2'), press('roleShop:buy:1:2'), press('clanShop:buy:1:9')]); assert.equal(runs, 1); assert.equal(said.length, 2);
  runs = 0; await Promise.all([press('roleShop:buy:1:2'), press('roleShop:buy:1:2', NOVA)]); assert.equal(runs, 2); runs = 0; await Promise.all([press('clan:review:reject:clan_1_2', KAI), press('clan:review:approve:clan_1_2', NOVA), press('clan:review:reject:clan_9_9', NOVA)]); assert.equal(runs, 2);
  runs = 0; await Promise.all([press('help:page:1'), press('help:page:1'), press(undefined)]); assert.equal(runs, 3); await assert.rejects(oneAtATime({ customId: 'bankUpgrade:buy:1', user: { id: KAI } }, async () => { throw new Error('x'); })); runs = 0; await press('bankUpgrade:buy:1'); assert.equal(runs, 1);
});
check('work pays on top of what a game changed', async (client) => {
  const command = await load('commands/Economy/work.js'), busy = during(client, () => elsewhere(KAI, -400)), i = interaction(busy); await command.execute(i, {}, busy); const now = await account(KAI);
  assert.ok(now.wallet > 600, `${now.wallet}`); assert.ok(now.lastWork > 0);
});
