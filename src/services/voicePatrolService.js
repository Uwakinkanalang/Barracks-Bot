import { Routes } from 'discord.js';
import EconomyService from './economyService.js';
import { logger } from '../utils/logger.js';

const REWARD_AMOUNT = 30_000;
const REQUIRED_VOICE_MS = 4 * 60 * 60 * 1000;
const SCAN_INTERVAL_MS = 15_000;
const MAX_CREDIT_PER_SCAN_MS = 30_000;

const startedClients = new WeakSet();
const activeLocks = new Set();

function getStateKey(guildId, userId) {
  return `guild:${guildId}:voicePatrol:${userId}`;
}

function isEligibleChannel(guild, channel) {
  return Boolean(channel?.isVoiceBased?.() && channel.id !== guild.afkChannelId);
}

function getPhilippineDateKey(timestamp) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(timestamp);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function resetProgressForNewDay(state, now) {
  const today = getPhilippineDateKey(now);
  if (state.patrolDateKey !== today) {
    state.progressMs = 0;
    state.rewardsToday = 0;
    state.patrolDateKey = today;
    state.lastTickAt = now;
  }
}

async function saveState(client, guildId, userId, state) {
  await client.db.set(getStateKey(guildId, userId), state);
}

async function announceReward(client, guild, channelId, userId) {
  const reward = `₱${REWARD_AMOUNT.toLocaleString('en-US')} bCash`;
  try {
    await client.rest.post(Routes.channelMessages(channelId), {
      body: {
        embeds: [{
          color: 0x2ECC71,
          title: '🎖️ VOICE PATROL COMPLETED!',
          description: `Congratulations, <@${userId}>!\nYou've successfully completed your **Voice Patrol**.`,
          fields: [{ name: '🪙 Reward', value: `**${reward}**`, inline: true }],
          footer: { text: 'BARRACKS • DAILY QUEST' },
        }],
        allowed_mentions: { parse: [], users: [userId] },
      },
    });
  } catch (error) {
    logger.warn(`[VOICE_PATROL] Could not announce reward in voice channel ${channelId} (guild ${guild.id}): ${error.message}`);
  }
}

async function applyElapsed(client, guild, userId, state, channelId, now) {
  const previousTick = Number(state.lastTickAt) || now;
  const elapsed = Math.max(0, Math.min(now - previousTick, MAX_CREDIT_PER_SCAN_MS));
  state.lastTickAt = now;

  state.progressMs = Math.max(0, Number(state.progressMs) || 0) + elapsed;

  if (state.progressMs >= REQUIRED_VOICE_MS) {
    await EconomyService.addMoney(client, guild.id, userId, REWARD_AMOUNT, 'voice_patrol');
    state.progressMs -= REQUIRED_VOICE_MS;
    state.rewardsToday = (Number(state.rewardsToday) || 0) + 1;
    await saveState(client, guild.id, userId, state);
    await announceReward(client, guild, channelId, userId);
    logger.info(`[VOICE_PATROL] Awarded ₱${REWARD_AMOUNT} to ${userId} in guild ${guild.id}`);
    return;
  }

  await saveState(client, guild.id, userId, state);
}

async function withMemberLock(guildId, userId, task) {
  const key = `${guildId}:${userId}`;
  if (activeLocks.has(key)) return;
  activeLocks.add(key);
  try {
    await task();
  } finally {
    activeLocks.delete(key);
  }
}

export async function handleVoicePatrolState(oldState, newState, client) {
  if (oldState.channelId === newState.channelId) return;

  const guild = newState.guild || oldState.guild;
  const userId = newState.id || oldState.id;
  if (!guild || !userId) return;

  await withMemberLock(guild.id, userId, async () => {
    const now = Date.now();
    const key = getStateKey(guild.id, userId);
    const state = await client.db.get(key, {
      progressMs: 0,
      rewardsToday: 0,
      patrolDateKey: getPhilippineDateKey(now),
      lastTickAt: now,
      activeChannelId: null,
    });
    resetProgressForNewDay(state, now);

    if (oldState.channelId && state.activeChannelId === oldState.channelId && oldState.channelId !== guild.afkChannelId) {
      await applyElapsed(client, guild, userId, state, oldState.channelId, now);
    }

    state.activeChannelId = isEligibleChannel(guild, newState.channel) ? newState.channelId : null;
    state.lastTickAt = now;
    await saveState(client, guild.id, userId, state);
  });
}

async function scanActiveVoiceMembers(client) {
  for (const guild of client.guilds.cache.values()) {
    for (const channel of guild.channels.cache.values()) {
      if (!isEligibleChannel(guild, channel)) continue;

      for (const member of channel.members.values()) {
        if (member.user.bot) continue;

        await withMemberLock(guild.id, member.id, async () => {
          const now = Date.now();
          const key = getStateKey(guild.id, member.id);
          const state = await client.db.get(key, {
            progressMs: 0,
            rewardsToday: 0,
            patrolDateKey: getPhilippineDateKey(now),
            lastTickAt: now,
            activeChannelId: channel.id,
          });
          resetProgressForNewDay(state, now);

          if (state.activeChannelId !== channel.id) {
            state.activeChannelId = channel.id;
            state.lastTickAt = now;
            await saveState(client, guild.id, member.id, state);
            return;
          }

          await applyElapsed(client, guild, member.id, state, channel.id, now);
        });
      }
    }
  }
}

export async function getVoicePatrolStatus(client, guildId, userId) {
  const now = Date.now();
  const state = await client.db.get(getStateKey(guildId, userId), {
    progressMs: 0,
    rewardsToday: 0,
    patrolDateKey: getPhilippineDateKey(now),
    lastTickAt: now,
    activeChannelId: null,
  });
  resetProgressForNewDay(state, now);
  await saveState(client, guildId, userId, state);

  const progressMs = Math.max(0, Number(state.progressMs) || 0);
  const remainingMs = Math.max(0, REQUIRED_VOICE_MS - progressMs);
  return {
    progressMs,
    requiredVoiceMs: REQUIRED_VOICE_MS,
    remainingMs,
    rewardsToday: Math.max(0, Number(state.rewardsToday) || 0),
    isInEligibleVoice: Boolean(state.activeChannelId),
  };
}

export function startVoicePatrol(client) {
  if (startedClients.has(client)) return;
  startedClients.add(client);

  const runScan = () => scanActiveVoiceMembers(client).catch(error => {
    logger.error('[VOICE_PATROL] Voice Patrol scan failed:', error);
  });

  runScan();
  const timer = setInterval(runScan, SCAN_INTERVAL_MS);
  timer.unref?.();
  logger.info('[VOICE_PATROL] Automatic Voice Patrol tracking started (4 hours per ₱30,000 reward; resets daily at 12:00 AM Asia/Manila; solo voice enabled).');
}

export const voicePatrolSettings = {
  rewardAmount: REWARD_AMOUNT,
  requiredVoiceMs: REQUIRED_VOICE_MS,
  afkExcluded: true,
  soloVoiceCounts: true,
};
