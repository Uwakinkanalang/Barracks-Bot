import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, LabelBuilder, TextInputBuilder, TextInputStyle } from 'discord.js';
import { randomInt } from 'node:crypto';
import { getEconomyData, setEconomyData } from '../utils/economy.js';

export const LOTTO_PRICE = 10000;
export const LOTTO_STARTING_JACKPOT = 500000;
export const LOTTO_HOUSE_SHARE = 0.15;
const LOTTO_SCHEDULE_VERSION = 3;
export const LOTTO_DEFAULT_CONFIG = Object.freeze({ ticketPrice: LOTTO_PRICE, startingJackpot: LOTTO_STARTING_JACKPOT, houseShare: LOTTO_HOUSE_SHARE, drawHour: 20, drawMinute: 0, announcementChannelId: '1573015325174268015', managerRoleId: '1466364437622423694' });
function normalizeLottoConfig(value = {}) {
  const config = { ...LOTTO_DEFAULT_CONFIG, ...(value || {}) };
  config.ticketPrice = Math.max(1, Math.floor(Number(config.ticketPrice) || LOTTO_PRICE));
  config.startingJackpot = Math.max(0, Math.floor(Number(config.startingJackpot) || 0));
  config.houseShare = Math.min(0.95, Math.max(0, Number(config.houseShare)));
  config.drawHour = Math.min(23, Math.max(0, Math.floor(Number(config.drawHour) || 0)));
  config.drawMinute = Math.min(59, Math.max(0, Math.floor(Number(config.drawMinute) || 0)));
  config.announcementChannelId = String(config.announcementChannelId || LOTTO_DEFAULT_CONFIG.announcementChannelId);
  config.managerRoleId = String(config.managerRoleId || LOTTO_DEFAULT_CONFIG.managerRoleId);
  return config;
}
function getNextLottoDrawAt(config = LOTTO_DEFAULT_CONFIG, now = Date.now()) {
  const manilaNow = new Date(now + 8 * 60 * 60 * 1000);
  let nextManila = Date.UTC(manilaNow.getUTCFullYear(), manilaNow.getUTCMonth(), manilaNow.getUTCDate(), config.drawHour, config.drawMinute, 0, 0);
  if (nextManila <= manilaNow.getTime()) nextManila += 24 * 60 * 60 * 1000;
  return nextManila - 8 * 60 * 60 * 1000;
}
const keyFor = guildId => `guild:${guildId}:barracksLotto`;
const configKeyFor = guildId => `guild:${guildId}:barracksLottoConfig`;
export async function getLottoConfig(client, guildId) {
  const stored = await client.db.get(configKeyFor(guildId), LOTTO_DEFAULT_CONFIG);
  // Migrate existing installations that still have the previous default values.
  const migratedValues = { ...(stored || {}) };
  let changed = false;
  if (Number(migratedValues.ticketPrice) === 20000) {
    migratedValues.ticketPrice = LOTTO_PRICE;
    changed = true;
  }
  if (Number(migratedValues.startingJackpot) === 1000000) {
    migratedValues.startingJackpot = LOTTO_STARTING_JACKPOT;
    changed = true;
  }
  if (changed) await client.db.set(configKeyFor(guildId), normalizeLottoConfig(migratedValues));
  return normalizeLottoConfig(changed ? migratedValues : stored);
}
export async function saveLottoConfig(client, guildId, config) { const normalized = normalizeLottoConfig(config); await client.db.set(configKeyFor(guildId), normalized); return normalized; }
const locks = new Set();

function freshState() {
  return { tickets: [], jackpot: LOTTO_STARTING_JACKPOT, jackpotBaseInitialized: true, nextDrawAt: getNextLottoDrawAt(), drawScheduleVersion: LOTTO_SCHEDULE_VERSION, totalDraws: 0, winners: [], panel: null, houseTotal: 0 };
}

export function buildLottoPanel(state) {
  const config = normalizeLottoConfig(state.config);
  const remaining = Math.max(0, state.nextDrawAt - Date.now());
  const hours = Math.floor(remaining / 3600000);
  const minutes = Math.floor((remaining % 3600000) / 60000);
  const bannerUrl = process.env.BARRACKS_LOTTO_BANNER_URL || 'https://cdn.discordapp.com/attachments/1572883657440366673/1573007614541963364/Makukulay_na_Barracks_Lotto_Game_Banner.png?ex=6b007100&is=6aff1f80&hm=1d3e2d7fe9e8b741aa5cddb82454daef75fd4af328e63f97d86876fa5583f64a&';
  const embed = new EmbedBuilder()
    .setColor(0xD4A017)
    .setTitle('🎖️ BARRACKS LOTTO')
    .setDescription(
      '**TRY YOUR LUCK, SOLDIER!**\n' +
      'Join the draw, collect your tickets, and stand a chance to claim the prize.\n\n' +
      '🎟️ **Choose how many tickets to buy**\n' +
      '🪖 **Review the total cost before confirming**\n' +
      '🏆 **Winner is selected randomly**'    )
    .addFields(
      { name: '💰 Current Jackpot', value: `₱${Number(state.jackpot || 0).toLocaleString()} bCash`, inline: true },
      { name: '🎫 Ticket Cost', value: `₱${config.ticketPrice.toLocaleString()} bCash`, inline: true },
      { name: '🎟️ Total Entries', value: String(state.tickets?.length || 0), inline: true },
      { name: '⏰ Next Draw', value: `**${String(config.drawHour).padStart(2,'0')}:${String(config.drawMinute).padStart(2,'0')} PHT**\n${hours}h ${minutes}m remaining`, inline: true },
    )
    .setTimestamp();
  if (bannerUrl) embed.setImage(bannerUrl);
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('barracksLotto:enter').setLabel('ENTER LOTTO').setEmoji('🎟️').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('barracksLotto:mine').setLabel('MY TICKETS').setEmoji('👤').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('barracksLotto:winners').setLabel('WINNERS').setEmoji('🏆').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('barracksLotto:info').setLabel('HOW TO PLAY').setEmoji('📋').setStyle(ButtonStyle.Secondary),
  );
  return { embeds: [embed], components: [row] };
}

export async function getLottoState(client, guildId) {
  const stored = await client.db.get(keyFor(guildId), null);
  if (!stored) { const fresh = freshState(); fresh.config = await getLottoConfig(client, guildId); fresh.nextDrawAt = getNextLottoDrawAt(fresh.config); return fresh; }
  let changed = false;
  stored.config = await getLottoConfig(client, guildId);
  if (!stored.jackpotBaseInitialized) {
    stored.jackpot = (Number(stored.jackpot) || 0) + LOTTO_STARTING_JACKPOT;
    stored.jackpotBaseInitialized = true;
    changed = true;
  }
  if (stored.drawScheduleVersion !== LOTTO_SCHEDULE_VERSION) {
    stored.nextDrawAt = getNextLottoDrawAt(stored.config);
    stored.drawScheduleVersion = LOTTO_SCHEDULE_VERSION;
    changed = true;
  }
  if (changed) await client.db.set(keyFor(guildId), stored);
  return stored;
}
async function save(client, guildId, state) {
  await client.db.set(keyFor(guildId), state);
}
async function refreshPanel(client, guildId, state) {
  if (!state.panel?.channelId || !state.panel?.messageId) return;
  const channel = await client.channels.fetch(state.panel.channelId).catch(() => null);
  const message = await channel?.messages.fetch(state.panel.messageId).catch(() => null);
  if (message) await message.edit(buildLottoPanel(state)).catch(() => {});
}
async function settleDraw(client, guildId, state) {
  if (!state.tickets.length) {
    state.winners.unshift({ winnerId: null, prize: 0, drawnAt: Date.now(), entries: 0 });
  } else {
    const ticket = state.tickets[randomInt(state.tickets.length)];
    const prize = Math.floor(state.jackpot);
    const account = await getEconomyData(client, guildId, ticket.userId);
    account.wallet = (Number(account.wallet) || 0) + prize;
    const saved = await setEconomyData(client, guildId, ticket.userId, account);
    if (!saved) throw new Error('Unable to save lotto winner payout');
    state.winners.unshift({ winnerId: ticket.userId, prize, drawnAt: Date.now(), entries: state.tickets.length });
    state.lastWinnerId = ticket.userId;
    state.lastPrize = prize;
  }
  state.winners = state.winners.slice(0, 10);
  state.totalDraws = (state.totalDraws || 0) + 1;
  state.tickets = [];
  state.jackpot = Number(state.config?.startingJackpot ?? LOTTO_STARTING_JACKPOT);
  state.jackpotBaseInitialized = true;
  state.nextDrawAt = getNextLottoDrawAt(state.config);
  await save(client, guildId, state);

  // Announce the result in the dedicated Barracks Lotto announcement channel.
  try {
    const announcementChannel = await client.channels.fetch(state.config?.announcementChannelId || LOTTO_DEFAULT_CONFIG.announcementChannelId).catch(() => null);
    if (announcementChannel?.isTextBased()) {
      const latestWinner = state.winners[0];
      const announcement = latestWinner?.winnerId
        ? `🏆 **BARRACKS LOTTO WINNER!**\n\n🎖️ Congratulations, <@${latestWinner.winnerId}>!\n\nYou're today's lucky soldier! You've won **₱${Number(latestWinner.prize).toLocaleString()} bCash**!\n\nYour prize has been credited to your wallet. Enjoy your winnings, soldier!`
        : '🎟️ **BARRACKS LOTTO DRAW COMPLETE!**\n\nNo tickets were entered this round. The next draw starts with the **₱1,000,000 bCash** starting jackpot.';
      await announcementChannel.send({
        content: announcement,
        allowedMentions: { users: latestWinner?.winnerId ? [latestWinner.winnerId] : [] },
      });
    } else {
      console.error('[LOTTO] Announcement channel is unavailable or is not text-based.');
    }
  } catch (error) {
    console.error('[LOTTO] Winner announcement failed:', error);
  }

  await refreshPanel(client, guildId, state);
}
export async function runLottoDraws(client) {
  const keys = await client.db.list('guild:');
  const list = Array.isArray(keys) ? keys : Object.keys(keys || {});
  for (const key of list.filter(value => /^guild:\d+:barracksLotto$/.test(value))) {
    const guildId = key.split(':')[1];
    if (locks.has(guildId)) continue;
    locks.add(guildId);
    try {
      const state = await getLottoState(client, guildId);
      if (Date.now() >= Number(state.nextDrawAt || 0)) await settleDraw(client, guildId, state);
      else await refreshPanel(client, guildId, state);
    } catch (error) {
      console.error('[LOTTO] Draw processing failed:', error);
    } finally { locks.delete(guildId); }
  }
}
export async function handleLottoButton(interaction, client) {
  if (!interaction.customId.startsWith('barracksLotto:')) return false;
  const action = interaction.customId.split(':')[1];
  const guildId = interaction.guildId;
  if (!guildId) { await interaction.reply({ content: 'This panel only works inside a server.', ephemeral: true }); return true; }
  if (locks.has(guildId)) { await interaction.reply({ content: 'The lotto is processing. Please try again.', ephemeral: true }); return true; }
  locks.add(guildId);
  try {
    const state = await getLottoState(client, guildId);
    if (Date.now() >= Number(state.nextDrawAt || 0)) await settleDraw(client, guildId, state);
    if (action === 'enter') {
      const modal = new ModalBuilder()
        .setCustomId('barracksLotto:purchase')
        .setTitle('Barracks Lotto — Buy Tickets')
        .addLabelComponents(
          new LabelBuilder()
            .setLabel('How many tickets?')
            .setDescription(`Each ticket costs ₱${Number(state.config?.ticketPrice ?? LOTTO_PRICE).toLocaleString()} bCash. Maximum 100 tickets per purchase.`)
            .setTextInputComponent(
              new TextInputBuilder()
                .setCustomId('ticket_quantity')
                .setStyle(TextInputStyle.Short)
                .setPlaceholder('e.g. 5')
                .setMinLength(1)
                .setMaxLength(3)
                .setRequired(true)
            )
        );
      await interaction.showModal(modal);
      return true;
    } else if (action === 'mine') {
      const count = state.tickets.filter(ticket => ticket.userId === interaction.user.id).length;
      await interaction.reply({ content: `🎟️ You currently have **${count}** ticket(s) in this draw.`, ephemeral: true });
    } else if (action === 'winners') {
      const lines = (state.winners || []).map((winner, index) => winner.winnerId ? `**${index + 1}.** <@!${winner.winnerId}> — ₱${Number(winner.prize).toLocaleString()} (${winner.entries} entries)` : `**${index + 1}.** No winner — no entries were submitted.`);
      await interaction.reply({ content: lines.length ? `🏆 **Previous Barracks Lotto Winners**\n${lines.join('\n')}` : 'No previous winners yet, soldier.', ephemeral: true });
    } else if (action === 'info') {
      await interaction.reply({ content: `🎟️ **Barracks Lotto Rules**\n• Each ticket costs **₱${Number(state.config?.ticketPrice ?? LOTTO_PRICE).toLocaleString()} bCash**.\n• Click Enter Lotto and choose how many tickets to buy.\n• ${Math.round((1-Number(state.config?.houseShare ?? LOTTO_HOUSE_SHARE))*100)}% of ticket sales goes into the jackpot; ${Math.round(Number(state.config?.houseShare ?? LOTTO_HOUSE_SHARE)*100)}% is retained by the house.\n• Draw happens daily at **${String(state.config?.drawHour ?? 20).padStart(2,'0')}:${String(state.config?.drawMinute ?? 0).padStart(2,'0')} PHT**.\n• The winner is selected randomly and paid automatically to their wallet.\n• Entries are final and non-refundable.`, ephemeral: true });
    }
    return true;
  } catch (error) {
    console.error('[LOTTO] Button failed:', error);
    if (interaction.deferred || interaction.replied) await interaction.followUp({ content: 'Something went wrong processing your lotto request. Please contact staff if bCash was affected.', ephemeral: true }).catch(() => {});
    else await interaction.reply({ content: 'Something went wrong. Please try again later.', ephemeral: true }).catch(() => {});
    return true;
  } finally { locks.delete(guildId); }
}
export async function handleLottoPurchaseModal(interaction, client) {
  if (interaction.customId !== 'barracksLotto:purchase') return false;
  const guildId = interaction.guildId;
  if (!guildId) {
    await interaction.reply({ content: 'This purchase can only be made inside a server.', ephemeral: true });
    return true;
  }
  const rawQuantity = interaction.fields.getTextInputValue('ticket_quantity').trim();
  if (!/^\d{1,3}$/.test(rawQuantity)) {
    await interaction.reply({ content: 'Enter a whole number from 1 to 100 tickets.', ephemeral: true });
    return true;
  }
  const quantity = Number(rawQuantity);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 100) {
    await interaction.reply({ content: 'You can purchase between 1 and 100 tickets at a time.', ephemeral: true });
    return true;
  }
  if (locks.has(guildId)) {
    await interaction.reply({ content: 'The lotto is processing. Please try your purchase again in a moment.', ephemeral: true });
    return true;
  }
  locks.add(guildId);
  try {
    const state = await getLottoState(client, guildId);
    if (Date.now() >= Number(state.nextDrawAt || 0)) await settleDraw(client, guildId, state);
    const totalCost = quantity * Number(state.config?.ticketPrice ?? LOTTO_PRICE);
    const account = await getEconomyData(client, guildId, interaction.user.id);
    const wallet = Number(account.wallet) || 0;
    if (wallet < totalCost) {
      await interaction.reply({
        content: `Not enough bCash for ${quantity} ticket(s). Total cost: **₱${totalCost.toLocaleString()}**. Your wallet: **₱${wallet.toLocaleString()}**.`,
        ephemeral: true,
      });
      return true;
    }
    account.wallet = wallet - totalCost;
    if (!await setEconomyData(client, guildId, interaction.user.id, account)) {
      await interaction.reply({ content: 'Your purchase could not be saved. No bCash was deducted.', ephemeral: true });
      return true;
    }
    const enteredAt = Date.now();
    for (let i = 0; i < quantity; i++) state.tickets.push({ userId: interaction.user.id, enteredAt });
    const houseShare = Number(state.config?.houseShare ?? LOTTO_HOUSE_SHARE);
    state.jackpot += Math.floor(totalCost * (1 - houseShare));
    state.houseTotal = (state.houseTotal || 0) + Math.floor(totalCost * houseShare);
    await save(client, guildId, state);
    await interaction.reply({
      content: `🎟️ **Lotto purchase confirmed!**\nTickets: **${quantity}**\nTotal paid: **₱${totalCost.toLocaleString()} bCash**\nWallet remaining: **₱${account.wallet.toLocaleString()} bCash**\nGood luck, soldier!`,
      ephemeral: true,
    });
    await refreshPanel(client, guildId, state);
    return true;
  } catch (error) {
    console.error('[LOTTO] Ticket purchase modal failed:', error);
    if (interaction.deferred || interaction.replied) await interaction.followUp({ content: 'Something went wrong processing your ticket purchase. Please contact staff if bCash was affected.', ephemeral: true }).catch(() => {});
    else await interaction.reply({ content: 'Something went wrong. Please try again later.', ephemeral: true }).catch(() => {});
    return true;
  } finally {
    locks.delete(guildId);
  }
}

export async function createLottoPanel(message, client) {
  const state = await getLottoState(client, message.guild.id);
  if (Date.now() >= Number(state.nextDrawAt || 0)) state.nextDrawAt = getNextLottoDrawAt(state.config);
  const posted = await message.channel.send(buildLottoPanel(state));
  state.panel = { channelId: posted.channelId, messageId: posted.id };
  await save(client, message.guild.id, state);
  return posted;
}
