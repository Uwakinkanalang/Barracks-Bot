import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
import { getEconomyData, setEconomyData } from '../utils/economy.js';

const ENTRY_FEE = 10000;
const MIN_PLAYERS = 2;
const MAX_PLAYERS = 50;
const HOUSE_RATE = 0.10;
const KEY = guildId => 'guild:' + guildId + ':barracksBingo';

export function makeCard() {
  const ranges = [[1,15],[16,30],[31,45],[46,60],[61,75]];
  const columns = ranges.map(([min,max]) => {
    const values = [];
    while (values.length < 5) {
      const n = min + Math.floor(Math.random() * (max - min + 1));
      if (!values.includes(n)) values.push(n);
    }
    return values;
  });
  return Array.from({length:5}, (_, row) =>
    Array.from({length:5}, (_, col) => row === 2 && col === 2 ? 'FREE' : columns[col][row]));
}
function cardText(card, called) {
  return card.map(row => row.map(n => {
    const hit = n === 'FREE' || called.includes(n);
    const value = n === 'FREE' ? '★' : String(n).padStart(2,'0');
    return (hit ? '🟩' : '⬛') + value;
  }).join(' │ ')).join('\n');
}
export function hasBingo(card, called) {
  const marked = (r,c) => card[r][c] === 'FREE' || called.includes(card[r][c]);
  const lines = [];
  for (let r=0;r<5;r++) lines.push(Array.from({length:5},(_,c)=>marked(r,c)));
  for (let c=0;c<5;c++) lines.push(Array.from({length:5},(_,r)=>marked(r,c)));
  lines.push(Array.from({length:5},(_,i)=>marked(i,i)));
  lines.push(Array.from({length:5},(_,i)=>marked(i,4-i)));
  return lines.some(line => line.every(Boolean)) || card.every((row,r)=>row.every((n,c)=>marked(r,c)));
}
function panelPayload(guildId, game) {
  const names = game.players.map(p => '<@' + p.userId + '>').join(', ') || 'No players yet';
  const embed = new EmbedBuilder().setColor(0x3D7A4A).setTitle('🎖️ BARRACKS BINGO')
    .setDescription('**75-Ball Bingo** • 5×5 card • FREE center\n\n**Status:** ' + (game.status === 'lobby' ? 'Registration open' : 'Game in progress') +
      '\n**Entry fee:** ₱10,000\n**Players (' + game.players.length + '/' + MAX_PLAYERS + '):**\n' + names +
      '\n\n**Prize pool:** ₱' + (game.players.length * ENTRY_FEE).toLocaleString() +
      '\n**Winner receives:** 90% • **House:** 10%' +
      (game.called.length ? '\n\n**Last call:** ' + game.called[game.called.length - 1] : ''))
    .setFooter({text:'Join the round, then wait for the host to start calling numbers.'});
  return {embeds:[embed],components:[
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('bingo:join:' + guildId).setLabel('Join • ₱10,000').setStyle(ButtonStyle.Success).setDisabled(game.status !== 'lobby' || game.players.length >= MAX_PLAYERS),
      new ButtonBuilder().setCustomId('bingo:leave:' + guildId).setLabel('Leave').setStyle(ButtonStyle.Secondary).setDisabled(game.status !== 'lobby'),
      new ButtonBuilder().setCustomId('bingo:card:' + guildId).setLabel('My Card').setStyle(ButtonStyle.Primary).setDisabled(game.players.length === 0)
    ),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('bingo:start:' + guildId).setLabel('Start Round').setStyle(ButtonStyle.Primary).setDisabled(game.status !== 'lobby' || game.players.length < MIN_PLAYERS),
      new ButtonBuilder().setCustomId('bingo:call:' + guildId).setLabel('Call Number').setStyle(ButtonStyle.Secondary).setDisabled(game.status !== 'playing'),
      new ButtonBuilder().setCustomId('bingo:claim:' + guildId).setLabel('Claim BINGO').setStyle(ButtonStyle.Success).setDisabled(game.status !== 'playing')
    )
  ]};
}
function hasDurableDatabase(client) {
  const db = client?.db;
  if (!db || typeof db.get !== 'function' || typeof db.set !== 'function') return false;
  if (typeof db.isDegraded === 'function' && db.isDegraded()) return false;
  if (typeof db.getStatus === 'function' && db.getStatus()?.isDegraded) return false;
  return true;
}

async function save(client,guildId,game) {
  const key = KEY(guildId);
  const saved = await client.db.set(key,game);
  if (saved === false) return false;
  const check = await client.db.get(key,null);
  return Boolean(check && check.status === game.status && check.createdAt === game.createdAt && check.players?.length === game.players.length && check.called?.length === game.called.length);
}

export async function createBingoLobby(message,client) {
  if (!hasDurableDatabase(client)) {
    await message.reply('❌ Bingo is unavailable because persistent database storage is offline. No bCash has been charged.');
    return;
  }
  // Prefix commands receive a mock interaction (user/guildId), while
  // legacy message callers expose author/guild. Normalize both shapes.
  const guildId = message.guildId || message.guild?.id;
  const author = message.user || message.author;
  if (!guildId || !author?.id || !message.channel?.id) {
    await message.reply('❌ I could not identify the server, host, or channel for this Bingo lobby.');
    return;
  }
  const old = await client.db.get(KEY(guildId),null);
  if (old && ['lobby','playing'].includes(old.status)) {
    await message.reply('❌ A Barracks Bingo round is already active in this server.'); return;
  }
  const game = {status:'lobby',hostId:author.id,channelId:message.channel.id,messageId:null,players:[],called:[],createdAt:Date.now()};
  if (!(await save(client,guildId,game))) {
    await message.reply('❌ Could not save the Bingo lobby. Please try again later.');
    return;
  }
  const panel = await message.channel.send(panelPayload(guildId,game));
  game.messageId = panel.id;
  if (!(await save(client,guildId,game))) {
    await panel.edit({content:'❌ Bingo lobby could not be saved. This round is cancelled.',embeds:[],components:[]}).catch(() => {});
    await client.db.delete(KEY(guildId));
    return;
  }
  await message.reply('✅ Barracks Bingo lobby created: ' + panel.url);
}

async function handleBingoButtonLocked(interaction,client) {
  const [,action,guildId] = interaction.customId.split(':');
  if (!hasDurableDatabase(client)) {
    await interaction.reply({content:'Bingo is temporarily unavailable because persistent database storage is offline. No bCash has been charged.',ephemeral:true});
    return;
  }
  if (interaction.guildId !== guildId) { await interaction.reply({content:'This Bingo panel belongs to another server.',ephemeral:true}); return; }
  const game = await client.db.get(KEY(guildId),null);
  if (!game || !['lobby','playing'].includes(game.status)) { await interaction.reply({content:'There is no active Bingo round.',ephemeral:true}); return; }
  const player = game.players.find(p=>p.userId===interaction.user.id);
  if (action === 'card') {
    if (!player) { await interaction.reply({content:'Join the round first to receive a card.',ephemeral:true}); return; }
    await interaction.reply({content:'🎟️ **Your Barracks Bingo Card**\n' + cardText(player.card,game.called),ephemeral:true}); return;
  }
  if (action === 'join') {
    if (game.status !== 'lobby' || player || game.players.length >= MAX_PLAYERS) { await interaction.reply({content:'You cannot join this round right now.',ephemeral:true}); return; }
    const data = await getEconomyData(client,guildId,interaction.user.id);
    if ((Number(data.wallet)||0) < ENTRY_FEE) { await interaction.reply({content:'You need ₱10,000 in your wallet to join.',ephemeral:true}); return; }
    data.wallet -= ENTRY_FEE;
    if (!(await setEconomyData(client,guildId,interaction.user.id,data))) { await interaction.reply({content:'Could not save your entry. No fee was taken.',ephemeral:true}); return; }
    const joinedPlayer = {userId:interaction.user.id,card:makeCard()};
    game.players.push(joinedPlayer);
    if (!(await save(client,guildId,game))) {
      game.players = game.players.filter(p => p.userId !== interaction.user.id);
      const rollback = await getEconomyData(client,guildId,interaction.user.id);
      rollback.wallet = (Number(rollback.wallet)||0) + ENTRY_FEE;
      const refunded = await setEconomyData(client,guildId,interaction.user.id,rollback);
      await interaction.reply({content:refunded
        ? '❌ Your Bingo entry could not be saved. Your ₱10,000 entry fee was refunded.'
        : '⚠️ Your Bingo entry could not be saved and the automatic refund failed. Please contact staff immediately.',
        ephemeral:true});
      return;
    }
    await interaction.update(panelPayload(guildId,game)); return;
  }
  if (action === 'leave') {
    if (game.status !== 'lobby' || !player) { await interaction.reply({content:'You cannot leave this round.',ephemeral:true}); return; }
    const removedPlayer = player;
    game.players = game.players.filter(p=>p.userId!==interaction.user.id);
    if (!(await save(client,guildId,game))) {
      game.players.push(removedPlayer);
      await interaction.reply({content:'❌ Could not save your departure. Your entry remains active and no refund was issued.',ephemeral:true});
      return;
    }
    const data = await getEconomyData(client,guildId,interaction.user.id);
    data.wallet = (Number(data.wallet)||0) + ENTRY_FEE;
    if (!(await setEconomyData(client,guildId,interaction.user.id,data))) {
      game.players.push(removedPlayer);
      await save(client,guildId,game);
      await interaction.reply({content:'⚠️ Your refund could not be saved. Your entry was restored; please contact staff if this persists.',ephemeral:true});
      return;
    }
    await interaction.update(panelPayload(guildId,game)); return;
  }
  const manager = interaction.memberPermissions?.has('ManageGuild');
  if (['start','call'].includes(action) && interaction.user.id !== game.hostId && !manager) {
    await interaction.reply({content:'Only the host or a server manager can control the round.',ephemeral:true}); return;
  }
  if (action === 'start') {
    if (game.status !== 'lobby' || game.players.length < MIN_PLAYERS) { await interaction.reply({content:'At least 2 players are required.',ephemeral:true}); return; }
    game.status = 'playing';
    if (!(await save(client,guildId,game))) { game.status = 'lobby'; await interaction.reply({content:'Could not save the round start. Please try again.',ephemeral:true}); return; }
    await interaction.update(panelPayload(guildId,game)); return;
  }
  if (action === 'call') {
    if (game.status !== 'playing') { await interaction.reply({content:'The round is not running.',ephemeral:true}); return; }
    const remaining = Array.from({length:75},(_,i)=>i+1).filter(n=>!game.called.includes(n));
    if (!remaining.length) { await interaction.reply({content:'All numbers have been called.',ephemeral:true}); return; }
    const n = remaining[Math.floor(Math.random()*remaining.length)];
    const letter = n<=15?'B':n<=30?'I':n<=45?'N':n<=60?'G':'O';
    game.called.push(n);
    if (!(await save(client,guildId,game))) { game.called.pop(); await interaction.reply({content:'Could not save that number call. No number was consumed; please try again.',ephemeral:true}); return; }
    await interaction.update({...panelPayload(guildId,game),content:'📣 **' + letter + '-' + n + '**'}); return;
  }
  if (action === 'claim') {
    if (game.status !== 'playing' || !player) { await interaction.reply({content:'You are not eligible to claim this round.',ephemeral:true}); return; }
    if (!hasBingo(player.card,game.called)) { await interaction.reply({content:'❌ No valid BINGO yet. Keep playing!',ephemeral:true}); return; }
    const pool = game.players.length * ENTRY_FEE, prize = Math.floor(pool * (1-HOUSE_RATE));
    const previousStatus = game.status;
    game.status='finished'; game.winnerId=interaction.user.id; game.prize=prize; game.payoutStatus='pending';
    if (!(await save(client,guildId,game))) {
      game.status=previousStatus; delete game.winnerId; delete game.prize; delete game.payoutStatus;
      await interaction.reply({content:'Could not securely record the winning claim. No prize was paid. Please try again.',ephemeral:true});
      return;
    }
    const data = await getEconomyData(client,guildId,interaction.user.id);
    data.wallet = (Number(data.wallet)||0) + prize;
    if (!(await setEconomyData(client,guildId,interaction.user.id,data))) {
      game.payoutStatus='failed';
      await save(client,guildId,game);
      await interaction.reply({content:'⚠️ Your winning claim is recorded, but the prize payout failed. Do not claim again; contact staff for manual payout.',ephemeral:true});
      return;
    }
    game.payoutStatus='paid';
    await save(client,guildId,game);
    await interaction.update({embeds:[new EmbedBuilder().setColor(0xD4A017).setTitle('🏆 BARRACKS BINGO — WINNER!').setDescription('Congratulations <@' + interaction.user.id + '>!\n\nPrize: **₱' + prize.toLocaleString() + ' bCash**\nHouse share: **₱' + (pool-prize).toLocaleString() + '**')],components:[]});
  }
}


// Serialize button actions per guild in this Node process. This prevents two
// simultaneous join/leave/claim clicks from reading and overwriting stale game state.
const guildActionQueues = new Map();

export async function handleBingoButton(interaction,client) {
  const parts = interaction.customId.split(':');
  const guildId = parts[2];
  if (!guildId) {
    await interaction.reply({content:'Invalid Bingo panel action.',ephemeral:true});
    return;
  }

  const previous = guildActionQueues.get(guildId) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  guildActionQueues.set(guildId,current);
  await previous.catch(() => {});
  try {
    return await handleBingoButtonLocked(interaction,client);
  } finally {
    release();
    if (guildActionQueues.get(guildId) === current) guildActionQueues.delete(guildId);
  }
}
