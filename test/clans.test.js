// Every clan action, with somebody paying into the clan bank right before it saves. The deposit has to survive, and so
// does everything else that happens to a clan at the same moment. Run with: npm run test:economy
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import { Collection } from 'discord.js';
import { GUILD, account, accountKey, closeDatabase, dropConnection, freshDatabase, missing, put, stored } from './support/economyDatabase.js';

process.env.BARRACKS_GUILD_ID = GUILD; process.env.DASHBOARD_SESSION_SECRET = 'a-test-secret-that-is-not-used-anywhere';
const CLANS = `guild:${GUILD}:clans`, VOICE = '1574641736695816334';
const [LEADER, VICE, MEMBER, OTHER, PIA, STAFF, SECOND] = [1, 2, 3, 4, 5, 6, 7].map((n) => `10000000000000000${n}`);
const { default: screens } = await import('../src/events/interactionCreate.js'); const { default: command } = await import('../src/commands/Community/clan.js');
const { default: departed } = await import('../src/events/guildMemberRemove.js'); const { registerDashboardRoutes } = await import('../src/web/dashboard.js');
test.after(closeDatabase);

const alpha = (more = {}) => ({ id: 'c1', name: 'Alpha', tag: 'AL', status: 'approved', leaderId: LEADER, viceLeaderId: VICE, memberIds: [MEMBER], roleId: '701', roleHex: '#112233', bankBalance: 1000, bankTransactions: [{ type: 'deposit', amount: 1000, userId: LEADER, createdAt: 1 }], ...more });
const bravo = (more = {}) => ({ id: 'c2', name: 'Bravo', tag: 'BR', status: 'approved', leaderId: OTHER, viceLeaderId: null, memberIds: [], roleId: '702', roleHex: '#445566', ...more });
const clan = async (id = 'c1') => (await stored(CLANS)).find((c) => c.id === id);
const pay = async (amount = 500, id = 'c1') => { const list = await stored(CLANS), c = list.find((q) => q.id === id); c.bankBalance = (c.bankBalance || 0) + amount; c.bankTransactions = [...(c.bankTransactions || []), { type: 'deposit', amount, userId: VICE, createdAt: 2 }]; await put(CLANS, list); };

/** A Discord server with the people of these tests. */
function server(client) {
  const people = new Map(), said = [], guild = { id: GUILD, name: 'Barracks', iconURL: () => null };
  const role = (id) => ({ id, name: `role ${id}`, editable: true, position: 1, members: new Map(), toString: () => `<@&${id}>`, edit: async () => {}, setPosition: async () => {}, delete: async () => {} });
  const roles = new Map(['701', '702', '799'].map((id) => [id, role(id)]));
  const person = (id) => { if (!people.has(id)) { const had = new Map(id === LEADER || id === VICE || id === MEMBER ? [['701', role('701')]] : id === STAFF ? [['799', role('799')]] : []); people.set(id, { id, guild, client, nickname: null, displayName: `P${id.at(-1)}`, manageable: true, send: async () => {}, setNickname: async () => {}, joinedTimestamp: 1, user: { id, bot: false, username: `p${id.at(-1)}`, tag: `p${id.at(-1)}`, globalName: null, displayAvatarURL: () => 'https://example.com/a.png' }, roles: { cache: had, highest: { position: 0 }, add: async (r) => had.set(r.id ?? r, r), remove: async (r) => had.delete(r.id ?? r), fetch: async () => {} } }); } return people.get(id); };
  const channel = (id, name = 'x') => ({ id, name, type: id === VOICE ? 4 : 2, parentId: VOICE, isVoiceBased: () => id !== VOICE, isTextBased: () => false, manageable: true, permissionOverwrites: { cache: new Map(), edit: async () => {}, delete: async () => {} }, delete: async () => {}, edit: async () => {} }), channels = new Collection([[VOICE, channel(VOICE)], ['801', channel('801', 'Alpha')]]);
  Object.assign(guild, { members: { fetch: async (id) => person(String(id)), me: { permissions: { has: () => true }, roles: { highest: { position: 99 } } }, cache: people }, roles: { cache: roles, everyone: role(GUILD), fetch: async (id) => (id === undefined ? roles : roles.get(String(id)) || null), create: async () => { const r = role('703'); roles.set('703', r); return r; } }, channels: { cache: channels, fetch: async (id) => (id === undefined ? channels : channels.get(String(id)) || null), create: async ({ name }) => { const c = channel('802', name); channels.set('802', c); return c; } } });
  client.guilds = { fetch: async () => guild, cache: new Map([[GUILD, guild]]) }; client.channels = { fetch: async () => null, cache: new Map() }; client.rest = { patch: async () => {} }; client.user = { id: '1' };
  const press = async (customId, user, { kind = 'Button', values = [], fields = {}, options = null } = {}) => {
    const is = (name) => () => kind === name, tell = async (m) => { said.push(typeof m === 'string' ? m : m?.content || JSON.stringify(m?.embeds?.map((e) => e.data || e) || '')); };
    const i = { id: String(Math.random()), client, guild, guildId: GUILD, customId, values, user: person(user).user, member: person(user), createdTimestamp: Date.now(), deferred: false, replied: false, inGuild: () => true, isRepliable: () => true, message: { embeds: [], edit: async () => {} }, reply: tell, update: tell, editReply: tell, followUp: tell, deferUpdate: async () => {}, deferReply: async () => {}, showModal: async () => {}, fields: { getTextInputValue: (name) => fields[name] ?? '' }, isChatInputCommand: is('Command'), isCommand: is('Command'), isAutocomplete: is('-'), isButton: is('Button'), isModalSubmit: is('Modal'), isStringSelectMenu: is('Select'), isMentionableSelectMenu: is('-'), isUserSelectMenu: is('-'), isAnySelectMenu: is('Select'), isContextMenuCommand: is('-') };
    if (options) { i.options = { getSubcommand: () => options.subcommand, getSubcommandGroup: () => null, getString: (n) => options[n] ?? null, getUser: () => person(options.user).user }; await command.execute(i, {}, client); } else await screens.execute(i, client); return said.at(-1);
  };
  return { guild, press, said, person };
}
/** Something that happens after a clan action has loaded the clans, and before it saves them. */
const beforeSave = (client, happens) => { const { db } = client, set = db.set.bind(db), update = db.update.bind(db); let done = false; const first = async (key) => { if (key === CLANS && !done) { done = true; await happens(); } }; db.set = async (key, ...rest) => { await first(key); return set(key, ...rest); }; db.update = async (key, ...rest) => { await first(key); return update(key, ...rest); }; return () => { delete db.set; delete db.update; return done; }; };
const check = (name, run, clans = [alpha(), bravo()], accounts = {}) => test(name, { skip: missing }, async () => { const client = await freshDatabase(accounts); await put(CLANS, clans); await put(`guild:${GUILD}:clan_approval_role`, '799'); await run(client, server(client)); });
/** Check one action: the deposit made meanwhile is still there, and the action did what it should. */
const keeps = (name, act, result, clans, accounts) => check(`${name} keeps a deposit made at that moment`, async (client, s) => { const undo = beforeSave(client, () => pay()); let saved; try { await act(s, client); } finally { saved = undo(); } assert.ok(saved, `nothing was saved: ${s.said.at(-1)}`); const now = await clan(); assert.equal(now.bankBalance, 1500, s.said.at(-1) || 'the deposit is gone'); assert.equal(now.bankTransactions.length, 2); await result(now, s, client); }, clans, accounts);

const asked = alpha({ joinRequests: [{ requestId: 'jr1', userId: PIA, status: 'pending' }] }), waiting = bravo({ status: 'pending', roleId: null, viceLeaderId: SECOND, creationFeePaid: 3000000 });
keeps('leaving (button)', (s) => s.press(`clan:leave:confirm:${MEMBER}`, MEMBER), (now) => assert.deepEqual(now.memberIds, []));
keeps('leaving (command)', (s) => s.press('', MEMBER, { kind: 'Command', options: { subcommand: 'leave' } }), (now) => assert.deepEqual(now.memberIds, []));
keeps('a leader leaving', (s) => s.press(`clan:leave:confirm:${LEADER}`, LEADER), (now) => { assert.equal(now.leaderId, VICE); assert.equal(now.viceLeaderId, null); });
keeps('applying', (s) => s.press('clan:join:select', PIA, { kind: 'Select', values: ['c1'] }), (now) => assert.equal(now.joinRequests[0].userId, PIA));
keeps('accepting someone', (s) => s.press(`clan:join:decision:accept:${GUILD}:jr1`, LEADER), (now) => { assert.deepEqual(now.memberIds, [MEMBER, PIA]); assert.equal(now.joinRequests[0].status, 'accepted'); }, [asked, bravo()]);
keeps('declining someone', (s) => s.press(`clan:join:decision:reject:${GUILD}:jr1`, VICE), (now) => assert.equal(now.joinRequests[0].status, 'rejected'), [asked, bravo()]);
keeps('adding a member (form)', (s) => s.press('clan:leader:addmember:submit', LEADER, { kind: 'Modal', fields: { member_id: PIA } }), (now) => assert.deepEqual(now.memberIds, [MEMBER, PIA]));
keeps('removing a member (form)', (s) => s.press('clan:leader:kickmember:submit', LEADER, { kind: 'Modal', fields: { member_id: MEMBER } }), (now) => assert.deepEqual(now.memberIds, []));
keeps('adding a member (command)', (s) => s.press('', LEADER, { kind: 'Command', options: { subcommand: 'addmember', user: PIA } }), (now) => assert.deepEqual(now.memberIds, [MEMBER, PIA]));
keeps('removing a member (command)', (s) => s.press('', LEADER, { kind: 'Command', options: { subcommand: 'kick', user: MEMBER } }), (now) => assert.deepEqual(now.memberIds, []));
keeps('handing over the clan', (s) => s.press('clan:leader:transfer:select', LEADER, { kind: 'Select', values: [MEMBER] }), (now) => { assert.equal(now.leaderId, MEMBER); assert.deepEqual(now.memberIds, [LEADER]); });
keeps('a member leaving the server', async (s, client) => departed.execute({ ...s.person(MEMBER), client, guild: s.guild }), (now) => assert.deepEqual(now.memberIds, []));
keeps('registering another clan', (s) => s.press('clan:create:step1', PIA, { kind: 'Modal', fields: { clan_name: 'Charlie', clan_tag: 'CH', clan_role_hex: '#ABCDEF', clan_vice_leader: SECOND } }), async () => { assert.equal((await stored(CLANS)).length, 3); assert.equal((await account(PIA)).wallet, 1000000); }, undefined, { [PIA]: { wallet: 4000000 } });
keeps('approving another clan', (s) => s.press('clan:review:approve:c2', STAFF), async () => { const c = await clan('c2'); assert.equal(c.status, 'approved'); assert.equal(c.roleId, '703'); assert.equal(c.voiceChannelId, '802'); }, [alpha(), waiting]);
keeps('rejecting another clan', (s) => s.press('clan:review:reject:c2', STAFF), async () => { assert.equal(await clan('c2'), undefined); assert.equal((await account(OTHER)).wallet, 3000000); }, [alpha(), waiting], { [OTHER]: { wallet: 0 } });
keeps('deleting another clan', (s) => s.press(`clan:delete:confirm:${OTHER}`, OTHER), async () => assert.equal(await clan('c2'), undefined));
keeps('buying room for members', (s) => s.press(`clanShop:buy:${GUILD}:member-expansion`, LEADER), async (now) => { assert.equal(now.maxMembers, 20); assert.equal((await account(LEADER)).wallet, 500000); }, undefined, { [LEADER]: { wallet: 1500000 } });

keeps('switching "looking for members"', (s) => s.press('clanvoice:settings', LEADER, { kind: 'Select', values: ['lfm'] }), (now) => assert.equal(now.lfmEnabled, true), [alpha({ voiceChannelId: '801' }), bravo()]);
keeps('finding the voice channel of a clan', (s) => s.press('clanvoice:settings', LEADER, { kind: 'Select', values: ['limit'] }), (now) => assert.equal(now.voiceChannelId, '801'));

// ---------------------------------------------------------------- the web dashboard
const dashboard = async (client, method, path, body) => {
  const app = express(); app.use(express.json()); registerDashboardRoutes(app, client); const listening = await new Promise((r) => { const l = app.listen(0, '127.0.0.1', () => r(l)); });
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600, scope: 'barracks-dashboard', userId: 'owner', username: 'owner', role: 'owner' })).toString('base64url'), signatures = ['base64url', 'hex'].map((e) => crypto.createHmac('sha256', process.env.DASHBOARD_SESSION_SECRET).update(payload).digest(e));
  try { let last; for (const signature of signatures) { const r = await fetch(`http://127.0.0.1:${listening.address().port}/api/dashboard/clans${path}`, { method, headers: { authorization: `Bearer ${payload}.${signature}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }); last = { status: r.status, ...(await r.json()) }; if (r.status !== 401) break; } return last; } finally { listening.close(); listening.closeAllConnections(); }
};
const edited = { name: 'Alpha Two', tag: 'A2', roleHex: '#010203', description: 'New', rules: '' };
keeps('editing a clan in the dashboard', async (s, client) => { const r = await dashboard(client, 'PATCH', '/701', edited); assert.equal(r.status, 200, r.error); }, (now) => { assert.equal(now.name, 'Alpha Two'); assert.equal(now.tag, 'A2'); assert.deepEqual(now.memberIds, [MEMBER]); });
keeps('deleting another clan in the dashboard', async (s, client) => { const r = await dashboard(client, 'DELETE', '/702', { mode: 'record' }); assert.equal(r.status, 200, r.error); }, async () => assert.equal(await clan('c2'), undefined));
keeps('creating a clan in the dashboard', async (s, client) => { const r = await dashboard(client, 'POST', '', { name: 'Charlie', tag: 'CH', roleHex: '#ABCDEF', leaderId: PIA, viceLeaderId: SECOND }); assert.equal(r.status, 200, r.error); }, async () => assert.equal((await stored(CLANS)).length, 3));
check('looking at the dashboard changes nothing', async (client) => {
  await put(CLANS, [alpha({ joinRequests: [] }), bravo({ joinRequests: [] })]); const before = await stored(CLANS), undo = beforeSave(client, async () => {}); const r = await dashboard(client, 'GET', ''); assert.equal(undo(), false); assert.equal(r.clans.length, 2); assert.deepEqual(await stored(CLANS), before);
});
check('the dashboard does not replace clans it could not read', async (client) => {
  await put(`dashboard:clans:${GUILD}`, [bravo({ id: 'old', roleId: '709', name: 'Old', tag: 'OL' })]); const { db } = client, get = db.get.bind(db); db.get = async (key, fallback) => (key === CLANS ? fallback : get(key, fallback)); try { await dashboard(client, 'GET', ''); } finally { delete db.get; }
  const now = await stored(CLANS); assert.ok(now.find((c) => c.id === 'c1')); assert.equal(now.find((c) => c.id === 'c1').bankBalance, 1000);
});

// ---------------------------------------------------------------- two clan actions at the same moment
const two = alpha({ joinRequests: [{ requestId: 'jr1', userId: PIA, status: 'pending' }, { requestId: 'jr2', userId: SECOND, status: 'pending' }] });
check('two people accepted at the same moment are both in', async (client, s) => { await Promise.all([s.press(`clan:join:decision:accept:${GUILD}:jr1`, LEADER), s.press(`clan:join:decision:accept:${GUILD}:jr2`, VICE)]); assert.deepEqual((await clan()).memberIds.sort(), [MEMBER, PIA, SECOND].sort()); assert.deepEqual((await clan()).joinRequests.map((r) => r.status), ['accepted', 'accepted']); }, [two, bravo()]);
check('accepted by the leader and declined by the vice leader at the same moment: one decision counts', async (client, s) => { await Promise.all([s.press(`clan:join:decision:accept:${GUILD}:jr1`, LEADER), s.press(`clan:join:decision:reject:${GUILD}:jr1`, VICE)]); const now = await clan(), accepted = now.joinRequests[0].status === 'accepted'; assert.equal(now.memberIds.includes(PIA), accepted); assert.equal(s.person(PIA).roles.cache.has('701'), accepted); }, [asked, bravo()]);
check('the last place goes to one person', async (client, s) => {
  const nearlyFull = { ...two, memberIds: [MEMBER, ...[11, 12, 13, 14, 15, 16].map((n) => `1000000000000000${n}`)] }; await put(CLANS, [nearlyFull, bravo()]); await Promise.all([s.press(`clan:join:decision:accept:${GUILD}:jr1`, LEADER), s.press(`clan:join:decision:accept:${GUILD}:jr2`, VICE)]);
  const now = await clan(); assert.equal(now.memberIds.length, 8); const out = now.memberIds.includes(PIA) ? SECOND : PIA; assert.equal(s.person(out).roles.cache.has('701'), false); assert.equal(now.joinRequests.filter((r) => r.status === 'pending').length, 1);
});
check('one person cannot be accepted by two clans', async (client, s) => {
  await Promise.all([s.press(`clan:join:decision:accept:${GUILD}:jr1`, LEADER), s.press(`clan:join:decision:accept:${GUILD}:jr9`, OTHER)]); const now = await stored(CLANS); assert.equal(now.filter((c) => c.memberIds.includes(PIA)).length, 1); assert.equal([...s.person(PIA).roles.cache.keys()].length, 1);
}, [asked, bravo({ joinRequests: [{ requestId: 'jr9', userId: PIA, status: 'pending' }] })]);
check('two purchases of room both count', async (client, s) => { await Promise.all([s.press(`clanShop:buy:${GUILD}:member-expansion`, LEADER), s.press(`clanShop:buy:${GUILD}:member-expansion`, VICE)]); assert.equal((await clan()).maxMembers, 30); }, undefined, { [LEADER]: { wallet: 1000000 }, [VICE]: { wallet: 1000000 } });
check('a clan that was just deleted does not come back', async (client, s) => { const undo = beforeSave(client, async () => put(CLANS, [bravo()])); await s.press(`clan:leave:confirm:${MEMBER}`, MEMBER); undo(); assert.equal(await clan(), undefined); });

// ---------------------------------------------------------------- nothing is paid for that was not saved
const lose = (client) => { const { db } = client, set = db.set.bind(db), update = db.update.bind(db); db.set = async (key, ...rest) => { if (key === CLANS) return false; return set(key, ...rest); }; db.update = async (key, ...rest) => { if (key === CLANS) throw new Error('Connection terminated unexpectedly'); return update(key, ...rest); }; return () => { delete db.set; delete db.update; }; };
check('room that could not be saved is not charged', async (client, s) => { const undo = lose(client); await s.press(`clanShop:buy:${GUILD}:member-expansion`, LEADER); undo(); assert.equal((await account(LEADER)).wallet, 1500000); assert.doesNotMatch(s.said.at(-1), /has been expanded/); }, undefined, { [LEADER]: { wallet: 1500000 } });
check('a registration that could not be saved is not charged', async (client, s) => { const undo = lose(client); await s.press('clan:create:step1', PIA, { kind: 'Modal', fields: { clan_name: 'Charlie', clan_tag: 'CH', clan_role_hex: '#ABCDEF', clan_vice_leader: SECOND } }); undo(); assert.equal((await account(PIA)).wallet, 4000000); assert.equal((await stored(CLANS)).length, 2); }, undefined, { [PIA]: { wallet: 4000000 } });
check('a rejected clan is refunded once, or stays', async (client, s) => { let undo = lose(client); await s.press('clan:review:reject:c2', STAFF); undo(); assert.equal((await account(OTHER)).wallet, 0); assert.ok(await clan('c2')); await s.press('clan:review:reject:c2', STAFF); assert.equal((await account(OTHER)).wallet, 3000000); assert.equal(await clan('c2'), undefined); }, [alpha(), waiting], { [OTHER]: { wallet: 0 } });
check('a rejected clan whose refund failed can be rejected again', async (client, s) => { const { db } = client, update = db.update.bind(db); db.update = async (key, ...rest) => { if (key === accountKey(OTHER)) throw new Error('Connection terminated unexpectedly'); return update(key, ...rest); }; await s.press('clan:review:reject:c2', STAFF); delete db.update; assert.equal((await account(OTHER)).wallet, 0); assert.equal((await clan('c2')).status, 'pending'); }, [alpha(), waiting], { [OTHER]: { wallet: 0 } });
check('says so when a clan could not be saved', async (client, s) => { const undo = lose(client); await s.press('clan:leader:kickmember:submit', LEADER, { kind: 'Modal', fields: { member_id: MEMBER } }); undo(); dropConnection(0); assert.deepEqual((await clan()).memberIds, [MEMBER]); assert.doesNotMatch(s.said.at(-1) || '', /has been removed/); });
