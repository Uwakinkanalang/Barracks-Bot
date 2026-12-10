import { EmbedBuilder, Events, MessageFlags, ContainerBuilder, SectionBuilder, TextDisplayBuilder, SeparatorBuilder, SeparatorSpacingSize, ThumbnailBuilder, MediaGalleryBuilder, MediaGalleryItemBuilder } from 'discord.js';
import { logger } from '../utils/logger.js';
import { getLevelingConfig, getUserLevelData } from '../services/leveling/leveling.js';
import { addXp } from '../services/leveling/xpSystem.js';
import { checkRateLimit } from '../utils/rateLimiter.js';
import { parsePrefixCommand } from '../utils/prefixParser.js';
import { getWelcomeConfig } from '../utils/database.js';
import { buildWelcomeCard } from './guildMemberAdd.js';
import { AttachmentBuilder, PermissionFlagsBits } from 'discord.js';
import { supportsPrefixExecution, executePrefixCommand, resolvePrefixAccessKey } from '../utils/messageAdapter.js';
import { resolveCommandAlias, resolveSubcommandAlias } from '../config/commands/commandAliases.js';
import { getPrefixRestriction } from '../config/commands/prefixRestrictions.js';
import { getGuildConfig } from '../services/config/guildConfig.js';
import { getCommandPrefix, getBotMessage, isBotOwner, isCommandCategoryEnabled, isMaintenanceMode } from '../config/bot.js';
import { enforceAbuseProtection, formatCooldownDuration } from '../utils/abuseProtection.js';
import { createEmbed } from '../utils/embeds.js';
import { getVoicePatrolStatus } from '../services/voicePatrolService.js';
import { isCommandEnabled } from '../services/commandAccessService.js';
import { getItems as getBShopItems, getColorItems as getBShopColorItems, getBoosterColorItems as getBShopBoosterColorItems, buildShopPage as buildBShopPage, buildColorShopPage as buildBShopColorPage, buildBoosterColorShopPage as buildBShopBoosterColorPage } from '../commands/Economy/roleshop.js';
import { handleClanShopPrefixCommand } from '../commands/Economy/clanshop.js';
import { handleMusicPoolPrefix, isMusicPoolEnabled, isMusicPoolSessionOwner } from '../services/music/poolCoordinator.js';
import {
  getCountingGameConfig,
  saveCountingGameConfig,
  isValidCountingMessage,
  recordCorrectCount,
} from '../services/countingGameService.js';

function getManilaDateKey(timestamp = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(timestamp));
  const value = type => parts.find(part => part.type === type)?.value;
  return `${value('year')}-${value('month')}-${value('day')}`;
}

const friendsMarketActivityThrottle = new Map();
async function notifyFriendsMarketActivity(discordId, activityType) {
  const now = Date.now();
  if (now - (friendsMarketActivityThrottle.get(String(discordId)) || 0) < 5 * 60 * 1000) return;
  friendsMarketActivityThrottle.set(String(discordId), now);
  const secret = process.env.MARKETPLACE_API_SECRET || '';
  if (!secret) return;
  const base = (process.env.MARKETPLACE_API_URL || 'https://barracks-friends.up.railway.app').replace(/\/+$/, '');
  try {
    await fetch(base + '/internal/marketplace/activity', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
      body: JSON.stringify({ discordId: String(discordId), activityType }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (error) {
    logger.warn('[FRIENDS_MARKET] Could not sync member activity:', error.message);
  }
}

async function recordProfileMessage(message, client) {
  try {
    const day = getManilaDateKey(message.createdTimestamp || Date.now());
    const key = `guild:${message.guild.id}:profileActivity:${day}:${message.author.id}`;
    const current = await client.db.get(key, {});
    await client.db.set(key, {
      ...current,
      messages: Math.max(0, Number(current?.messages) || 0) + 1,
    });
  } catch (error) {
    logger.warn('Could not record daily profile message activity:', error);
  }
}

const MESSAGE_XP_RATE_LIMIT_ATTEMPTS = 12;
const MESSAGE_XP_RATE_LIMIT_WINDOW_MS = 10000;

const LRCLIB_API = 'https://lrclib.net/api';
const LYRICS_REQUEST_TIMEOUT_MS = 10000;

async function requestLrclib(path) {
  const response = await fetch(`${LRCLIB_API}${path}`, {
    headers: { 'User-Agent': 'Barracks-Bot/2.1.0 (https://github.com/Uwakinkanalang/Barracks-Bot)' },
    signal: AbortSignal.timeout(LYRICS_REQUEST_TIMEOUT_MS),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`LRCLIB returned HTTP ${response.status}`);
  return response.json();
}

function normalizeLyricsText(record) {
  if (record?.plainLyrics?.trim()) return record.plainLyrics.trim();
  if (record?.syncedLyrics?.trim()) {
    return record.syncedLyrics
      .split(/\r?\n/)
      .map(line => line.replace(/^\[\d{1,2}:\d{2}(?:\.\d{1,3})?\]\s*/, '').trim())
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

async function handleLyricsPrefix(message, client, query) {
  const player = client.riffy?.players?.get(message.guild.id);
  const info = player?.current?.info;
  const memberVoiceChannelId = message.member?.voice?.channelId;
  // Lyrics only respond from the bot currently playing in the command user's
  // exact voice channel. Ignore commands from users in another channel.
  if (!info || !player?.voiceChannel || !memberVoiceChannelId) return;
  if (String(memberVoiceChannelId) !== String(player.voiceChannel)) return;
  if (isMusicPoolEnabled()) {
    const ownsSession = await isMusicPoolSessionOwner({
      guildId: message.guild.id,
      voiceChannelId: player.voiceChannel,
      botId: client.user.id,
    }).catch(() => false);
    if (!ownsSession) return;
  }

  const rawTitle = String(query || info.title || '').trim();
  if (!rawTitle) {
    await message.reply('🎵 Nothing is playing. Use b!lyrics <song title> to search for lyrics.');
    return;
  }

  const stripExtras = value => String(value || '')
    .replace(/\s*\|\s*.*$/, '')
    .replace(/\s*[\[(](?:official\s*)?(?:lyrics?|lyric\s*video|lyric\s*visualizer|visualizer|audio|music\s*video|video)[^\])]*[\])]/ig, '')
    .replace(/\s*[-|]\s*(?:official\s*)?(?:lyrics?|lyric\s*video|lyric\s*visualizer|visualizer|audio|music\s*video|video)\s*$/i, '')
    .replace(/\s+/g, ' ').trim().replace(/^["'“”]+|["'“”]+$/g, '');

  const parseArtistTitle = value => {
    const clean = stripExtras(value);
    const match = clean.match(/^(.+?)\s*[-–—]\s*["'“”]?(.+?)["'“”]?$/);
    return match ? { artist: match[1].trim(), title: match[2].trim() } : { artist: String(info.author || '').trim(), title: clean };
  };
  const parsed = parseArtistTitle(rawTitle);
  const title = stripExtras(parsed.title);
  const artist = String(parsed.artist || info.author || '').trim().replace(/\s+(?:ft\.?|feat\.?|featuring)\s+.+$/i, '').trim();

  await message.channel.sendTyping().catch(() => {});
  const searchTerms = [...new Set([[title, artist].filter(Boolean).join(' '), title, [stripExtras(rawTitle), artist].filter(Boolean).join(' ')].map(x => x.trim()).filter(Boolean))];
  const normalize = value => String(value || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
  const targetTitle = normalize(title), targetArtist = normalize(artist);
  let record = null, bestScore = -1;

  for (const searchText of searchTerms) {
    const response = await fetch('https://lrclib.net/api/search?q=' + encodeURIComponent(searchText), {
      headers: { 'User-Agent': 'Barracks Music Bot/1.0' }, signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) { if (response.status === 404) continue; throw new Error('LRCLIB request failed: HTTP ' + response.status); }
    const results = await response.json();
    if (!Array.isArray(results)) continue;
    for (const item of results) {
      if (!item.plainLyrics?.trim() && !item.syncedLyrics?.trim()) continue;
      const candidateTitle = normalize(item.trackName), candidateArtist = normalize(item.artistName);
      const wantedWords = targetTitle.split(' ').filter(Boolean), foundWords = new Set(candidateTitle.split(' ').filter(Boolean));
      const overlap = wantedWords.length ? wantedWords.filter(word => foundWords.has(word)).length / wantedWords.length : 0;
      let score = candidateTitle === targetTitle ? 100 : candidateTitle.includes(targetTitle) || targetTitle.includes(candidateTitle) ? 75 : Math.round(overlap * 55);
      if (targetArtist && candidateArtist) score += candidateArtist === targetArtist ? 35 : candidateArtist.includes(targetArtist) || targetArtist.includes(candidateArtist) ? 20 : 0;
      if (score > bestScore) { bestScore = score; record = item; }
    }
    if (record && bestScore >= 130) break;
  }

  if (!record || bestScore < 45) {
    await message.reply('❌ I could not find lyrics for **' + title + '** in the lyrics database. Try b!lyrics song title.');
    return;
  }

  let lyrics = record.plainLyrics?.trim() || '';
  if (!lyrics && record.syncedLyrics) {
    lyrics = record.syncedLyrics.split(/\r?\n/)
      .map(line => line.replace(/^\[\d{1,2}:\d{2}(?:\.\d{1,3})?\]\s*/, '').trim())
      .filter(Boolean).join('\n');
  }
  if (!lyrics) { await message.reply('❌ Lyrics are unavailable for **' + title + '**.'); return; }

  const chunks = [];
  let remaining = lyrics;
  const maxLength = 3600;
  while (remaining.length) {
    if (remaining.length <= maxLength) { chunks.push(remaining); break; }
    let splitAt = remaining.lastIndexOf('\n', maxLength);
    if (splitAt < maxLength * 0.55) splitAt = maxLength;
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).replace(/^\n+/, '');
  }
  const embeds = chunks.map((chunk, index) => new EmbedBuilder()
    .setColor(0x3D7A4A)
    .setTitle((record.trackName || title).slice(0, 256))
    .setDescription('**Page ' + (index + 1) + '/' + chunks.length + '**\n\n' + chunk)
    .setFooter({ text: (record.artistName || artist || 'Unknown artist').slice(0, 200) }));
  await message.reply({ embeds: [embeds[0]] });
  for (let index = 1; index < embeds.length; index++) await message.channel.send({ embeds: [embeds[index]] });
}


async function sendVoicePatrolProgress(message, client, targetUser = message.author, targetMember = message.member) {
  const status = await getVoicePatrolStatus(client, message.guild.id, targetUser.id);
  const progress = Math.min(status.progressMs, status.requiredVoiceMs);
  const percent = Math.min(100, Math.floor((progress / status.requiredVoiceMs) * 100));
  const barLength = 20;
  const filled = Math.round((percent / 100) * barLength);
  const bar = '▰'.repeat(filled) + '▱'.repeat(barLength - filled);
  const formatDuration = ms => {
    const totalMinutes = Math.floor(Math.max(0, ms) / 60_000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
  };

  const remaining = status.remainingMs === 0 ? 'Reward ready!' : formatDuration(status.remainingMs);
  const voiceChannel = targetMember?.voice?.channel;
  const isOnPatrol = Boolean(status.isInEligibleVoice && voiceChannel);
  const accentColor = isOnPatrol ? 0x2ECC71 : 0x7F8C8D;
  const isAlone = Boolean(targetMember?.voice?.channel && !isOnPatrol);
  const channelStatus = isOnPatrol
    ? `🟢 Group patrol: <#${voiceChannel.id}>`
    : isAlone
      ? `🟠 In voice, but alone: <#${voiceChannel.id}>`
      : '🔴 Not in an eligible voice channel';
  const progressMessage = percent >= 100
    ? '🏆 Mission complete! Your reward is ready automatically.'
    : percent >= 75
      ? '🔥 Almost there! Keep your patrol active.'
      : percent >= 40
        ? '💪 Good progress! Keep going.'
        : isAlone
        ? '👥 Join at least one other member in your voice channel to earn progress.'
        : '🎙️ Join a voice channel with at least one other member to build progress.';

  const introSection = new SectionBuilder()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `## 🎖️ VOICE PATROL\n` +
        `**${targetMember?.displayName || targetUser.username}**\n` +
        'Earn **₱20,000 bCash** every **4 hours**.'
      )
    )
    .setThumbnailAccessory(
      new ThumbnailBuilder()
        .setURL(targetUser.displayAvatarURL({ size: 256 }))
        .setDescription(`${targetUser.username}'s avatar`)
    );

  const container = new ContainerBuilder()
    .setAccentColor(accentColor)
    .addSectionComponents(introSection)
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `**MISSION PROGRESS • ${percent}%**\n` +
        `[${bar}]\n` +
        `⏱️ ${formatDuration(progress)} / 4h 00m\n\n` +
        progressMessage
      )
    )
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `**📡 PATROL STATUS**\n` +
        `${channelStatus}\n\n` +
        `**⏳ Time Remaining** • ${remaining}\n` +
        '**💰 Mission Reward** • ₱20,000 bCash'
      )
    )
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent('*BARRACKS • DAILY QUEST*')
    );

  await message.reply({
    components: [container],
    flags: MessageFlags.IsComponentsV2,
  });
}
const FRIENDS_MARKET_LINK = 'https://barracks-friends.up.railway.app/';
const friendsMarketLinkReplyThrottle = new Map();
async function replyWithFriendsMarketCard(message) {
  if (!/https?:\/\/(?:www\.)?barracks-friends\.up\.railway\.app\/?(?:\?[\w=&%-]*)?/i.test(message.content || '')) return false;
  const channelId = String(message.channelId);
  const now = Date.now();
  if (now - (friendsMarketLinkReplyThrottle.get(channelId) || 0) < 30_000) return false;
  friendsMarketLinkReplyThrottle.set(channelId, now);
  const card = new ContainerBuilder()
    .setAccentColor(0x3D7A4A)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '## 🎖️ BARRACKS FRIENDS MARKET\n' +
        '### Buy • Sell • Connect\n' +
        'Buy, sell, collect, and connect with fellow Barracks members!\n\n' +
        '💎 **Dynamic Member Value**  •  💚 **Find Barracks Friends**\n' +
        '❤️ **Grow Your Popularity**  •  🏪 **Member Marketplace**\n\n' +
        '🌐 [**Visit Barracks Friends Market**](' + FRIENDS_MARKET_LINK + ')'
      )
    )
    .addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder().setURL('https://cdn.discordapp.com/attachments/1572883657440366673/1580647449712660632/Pamilihang_Kaibigan_sa_Barracks.png?ex=6b1c3c27&is=6b1aeaa7&hm=b494cda40d8cc52e937f904264fb19eb731533d6269e76c2c303d527d6d3ebd6')
      )
    )
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent('*BARRACKS • FRIENDS MARKET*'));
  await message.reply({ components: [card], flags: MessageFlags.IsComponentsV2, allowedMentions: { repliedUser: false } });
  return true;
}

export default {
  name: Events.MessageCreate,
  async execute(message, client) {
    try {
      if (message.author.bot || !message.guild) return;
      void notifyFriendsMarketActivity(message.author.id, 'message');
      if (message.content && /barracks-friends\.up\.railway\.app/i.test(message.content)) {
        try { await replyWithFriendsMarketCard(message); }
        catch (error) { logger.warn('[FRIENDS_MARKET] Could not send Components V2 link card:', error.message); }
      }

      const voicePatrolMatch = message.content.trim().match(/^b!voicepatrol(?:\s+(<@!?\d+>))?\s*$/i);
      if (voicePatrolMatch) {
        try {
          const targetUser = voicePatrolMatch[1]
            ? (message.mentions.users.first() || await client.users.fetch(voicePatrolMatch[1].replace(/\D/g, '')).catch(() => null))
            : message.author;
          if (!targetUser) {
            await message.reply('❌ I could not find that member. Please mention a valid server member.');
            return;
          }
          const targetMember = await message.guild.members.fetch(targetUser.id).catch(() => null);
          if (!targetMember) {
            await message.reply('❌ That user is not a member of this server.');
            return;
          }
          await sendVoicePatrolProgress(message, client, targetUser, targetMember);
        } catch (error) {
          logger.error('Voice Patrol progress command failed:', error);
          await message.reply('❌ I could not load Voice Patrol progress right now.').catch(() => {});
        }
        return;
      }

      logger.debug(`Message received from ${message.author.tag}: ${message.content}`);

      const countingProcessed = await handleCountingGame(message, client);
      if (countingProcessed) {
        return;
      }

      await recordProfileMessage(message, client);
      await handlePrefixCommand(message, client);

      await handleLeveling(message, client);
    } catch (error) {
      logger.error('Error in messageCreate event:', error);
    }
  }
};

async function handlePrefixCommand(message, client) {
  try {
    const guildConfig = await getGuildConfig(client, message.guild.id);
    const prefix = guildConfig?.prefix || getCommandPrefix();

    const trimmedContent = message.content.trim();

    const infoMatch = trimmedContent.match(/^b!info(?:\s+(<@!?\d+>))?\s*$/i);
    if (infoMatch) {
      const infoCommand = client.commands.get('binfo');
      if (!infoCommand) {
        await message.reply('❌ The Barracks profile is temporarily unavailable.').catch(() => {});
        return;
      }
      await executePrefixCommand(
        infoCommand,
        message,
        infoMatch[1] ? [infoMatch[1]] : [],
        client,
        prefix,
        guildConfig,
      );
      return;
    }

    const lyricsMatch = trimmedContent.match(/^b!lyrics(?:\s+([\s\S]+))?$/i);
    if (lyricsMatch) {
      try {
        await handleLyricsPrefix(message, client, lyricsMatch[1]?.trim() || '');
      } catch (error) {
        logger.warn('Lyrics command failed:', error);
        await message.reply('❌ Lyrics lookup is temporarily unavailable. Please try again in a moment.').catch(() => {});
      }
      return;
    }

    if (/^b!play\s+/i.test(trimmedContent)) {
      if (!isMusicPoolEnabled()) {
        await message.reply('🎵 Barracks Music Pool is not configured yet. Please use `/play` for now.').catch(() => {});
        return;
      }
      if (await handleMusicPoolPrefix(message, client, { fallbackDelayMs: 1600, fallbackWaitMs: 40000, reportDenials: true, reportErrors: true })) return;
    }

    // Barracks Lotto public entry panel.
    if (/^b!lotto\s+panel$/i.test(trimmedContent)) {
      const { getLottoConfig } = await import('../services/barracksLottoService.js');
      const lottoConfig = await getLottoConfig(client, message.guild.id);
      const isServerManager = message.member?.roles?.cache?.has(lottoConfig.managerRoleId);
      if (!isServerManager) {
        await message.reply('❌ Only members with the **Server Manager** role can create the Barracks Lotto panel.');
        return;
      }
      const { createLottoPanel } = await import('../services/barracksLottoService.js');
      const panel = await createLottoPanel(message, client);
      await message.reply(`✅ Barracks Lotto panel created: ${panel.url}`);
      return;
    }

    // Send a Barracks Lotto reminder using the live jackpot saved at send time.
    if (/^b!lotto\\s+announce$/i.test(trimmedContent)) {
      const { getLottoConfig } = await import('../services/barracksLottoService.js');
      const lottoConfig = await getLottoConfig(client, message.guild.id);
      const isServerManager = message.member?.roles?.cache?.has(lottoConfig.managerRoleId);
      if (!isServerManager) {
        await message.reply('❌ Only members with the **Server Manager** role can send the Barracks Lotto announcement.');
        return;
      }
      const { getLottoState } = await import('../services/barracksLottoService.js');
      const state = await getLottoState(client, message.guild.id);
      const announcementChannelId = lottoConfig.announcementChannelId;
      const announcementChannel = await message.guild.channels.fetch(announcementChannelId).catch(() => null);
      if (!announcementChannel?.isTextBased() || !announcementChannel.send) {
        await message.reply(`❌ I could not find the configured lotto announcement channel <#${announcementChannelId}>.`);
        return;
      }
      const jackpot = Number(state.jackpot) || 0;
      const announcement =
        `🎟️ **BARRACKS LOTTO!** 🎖️\n\n` +
        `Hurry, soldiers! Join now for the **${String(lottoConfig.drawHour).padStart(2,'0')}:${String(lottoConfig.drawMinute).padStart(2,'0')} PHT Draw!** 🏆\n\n` +
        `💰 **Current Jackpot: ₱${jackpot.toLocaleString()} bCash**\n` +
        `🎫 Tickets: **₱${lottoConfig.ticketPrice.toLocaleString()} bCash**\n\n` +
        `Enter here: <#${announcementChannelId}>\n\n` +
        `🍀 Good luck, soldiers! 🫡`;
      await announcementChannel.send({ content: announcement });
      await message.reply(`✅ Lotto announcement sent to <#${announcementChannelId}> with the current jackpot of **₱${jackpot.toLocaleString()} bCash**.`);
      return;
    }

    // Test the Barracks Lotto winner announcement without running a real draw or paying bCash.
    if (/^b!lottowin\s+test$/i.test(trimmedContent)) {
      const isServerManager = message.member?.roles?.cache?.has('1466364437622423694');
      if (!isServerManager) {
        await message.reply('❌ Only members with the **Server Manager** role can test the lotto winner announcement.');
        return;
      }
      const announcementChannelId = lottoConfig.announcementChannelId;
      const announcementChannel = await message.guild.channels.fetch(announcementChannelId).catch(() => null);
      if (!announcementChannel?.isTextBased() || !announcementChannel.send) {
        await message.reply(`❌ I could not find the configured lotto announcement channel <#${announcementChannelId}>.`);
        return;
      }
      const testAnnouncement =
        `🧪 **TEST — BARRACKS LOTTO WINNER!**\n\n` +
        `🎖️ Congratulations, ${message.author}!\n\n` +
        `You're today's lucky soldier! You've won **₱1,000,000 bCash**!\n\n` +
        `This is only a test announcement. No bCash was awarded.`;
      await announcementChannel.send({
        content: testAnnouncement,
        allowedMentions: { users: [message.author.id] },
      });
      await message.reply(`✅ Test winner announcement sent to <#${announcementChannelId}>. No bCash was awarded.`);
      return;
    }

    // Manual welcome banner preview: b!welcomebanner test
    if (/^b!welcomebanner\s+test$/i.test(trimmedContent)) {
      const canTestWelcomeBanner =
        message.member?.permissions?.has(PermissionFlagsBits.ManageGuild) ||
        message.member?.roles?.cache?.has('1557784202844446750');
      if (!canTestWelcomeBanner) {
        await message.reply('❌ You need **Manage Server** permission or the authorized staff role to test the welcome banner.');
        return;
      }

      const welcomeConfig = await getWelcomeConfig(client, message.guild.id);
      const backgroundUrl = welcomeConfig?.welcomeImage || welcomeConfig?.welcomeEmbed?.image?.url;
      if (!welcomeConfig?.enabled || !welcomeConfig?.channelId) {
        await message.reply('❌ Welcome is not enabled yet. Configure it first in **/greet dashboard**.');
        return;
      }
      if (!backgroundUrl) {
        await message.reply('❌ No Welcome Image is configured. Upload your camouflage background in **/greet dashboard → Welcome Image**, save it, then try again.');
        return;
      }

      try {
        const testMember = message.member || await message.guild.members.fetch(message.author.id);
        const card = await buildWelcomeCard(testMember, backgroundUrl, message.guild.memberCount);
        const attachment = new AttachmentBuilder(card, { name: 'barracks-welcome-card.svg' });
        await message.channel.send({
          content: `🪖 Welcome banner test for ${message.author} — this is a preview only; it does not change the member count or trigger a real join.`,
          files: [attachment],
          allowedMentions: { users: [message.author.id] },
        });
      } catch (error) {
        logger.error('Welcome banner test failed:', error);
        await message.reply(`❌ Welcome banner test failed: ${error.message || 'Could not render the card.'}`);
      }
      return;
    }

    // Barracks boost announcement test (direct handler; independent of command registry).
    if (/^b!booster\s+test$/i.test(trimmedContent)) {
      const hasAccess = message.member?.permissions?.has(PermissionFlagsBits.ManageGuild) || message.member?.roles?.cache?.has('1557784202844446750');
      if (!hasAccess) { await message.reply('❌ You need **Manage Server** permission to use this command.'); return; }
      const boostChannelId = '1572841358270402673';
      const bannerUrl = 'https://cdn.discordapp.com/attachments/1572883657440366673/1572920805241790545/Salamat_Sundalo_Barracks_Boost_Banner.png?ex=6b002027&is=6afecea7&hm=398065df88e897f01aa44b531da036e5d9816656112d2baa5350fa5c07c05f75';
      const boostChannel = await message.guild.channels.fetch(boostChannelId).catch(() => null);
      if (!boostChannel?.isTextBased() || !boostChannel.send) { await message.reply('❌ I could not find the configured boost announcement channel.'); return; }
      const testEmbed = new EmbedBuilder().setColor(0xD6A632)
         .setTitle(`${message.member?.displayName || message.author.globalName || message.author.username} boosted the server!`)
        .setDescription(`Thank you **${message.author}** for boosting Barracks!\n\nYour support helps our Barracks grow stronger.\nWe appreciate your contribution, soldier!`)
        .setThumbnail(message.member.displayAvatarURL({ size: 256 }))
        .setImage(bannerUrl).setFooter({ text: 'BARRACKS • THANK YOU FOR YOUR SUPPORT!' }).setTimestamp();
      await boostChannel.send({ embeds: [testEmbed], allowedMentions: { users: [message.author.id] } });
      await message.reply('✅ Test boost announcement sent to <#' + boostChannelId + '>.');
      return;
    }
    // Math challenge prefix command: b!math [easy|hard|random|add|subtract|multiply|divide]
    // Route it explicitly so the game works even if generic prefix parsing changes.
    const mathMatch = trimmedContent.match(/^b!math(?:\s+(easy|hard|random|add|subtract|multiply|divide))?$/i);
    if (mathMatch) {
      const mathCommand = client.commands.get('math');
      if (!mathCommand) {
        logger.error('Math command is not loaded.');
        await message.reply('❌ The Math Challenge is temporarily unavailable. Please contact an administrator.');
        return;
      }
      if (!(await isCommandEnabled(client, message.guild.id, 'math', mathCommand.category, 'prefix'))) {
        const embed = createEmbed({
          title: 'Command Disabled',
          description: 'This command has been disabled for this server.',
          color: 'error',
        });
        await message.channel.send({ embeds: [embed] }).catch(() => {});
        return;
      }
      await executePrefixCommand(
        mathCommand,
        message,
        mathMatch[1] ? [mathMatch[1].toLowerCase()] : [],
        client,
        prefix,
        guildConfig,
      );
      return;
    }

    // Bank Upgrade panel prefix command: b!bankpanel upgrade
    if (/^b!bankpanel\s+upgrade$/i.test(trimmedContent)) {
      const bankUpgradeCommand = client.commands.get('bankupgrade');
      const hasBankPanelAccess = message.member?.permissions?.has('ManageGuild') || message.member?.roles?.cache?.has('1557784202844446750');
      if (!hasBankPanelAccess) {
        await message.reply('❌ You need **Manage Server** permission to post the Bank Upgrade Panel.');
        return;
      }
      if (!bankUpgradeCommand?.prefixExecute) {
        logger.error('Bank Upgrade panel command is not loaded.');
        await message.reply('❌ The Bank Upgrade Panel command is unavailable. Please contact an administrator.');
        return;
      }
      await bankUpgradeCommand.prefixExecute({
        guildId: message.guild.id,
        guild: message.guild,
        channel: message.channel,
        member: message.member,
        user: message.author,
        reply: payload => message.reply(payload),
      }, guildConfig, client);
      return;
    }

    // Standalone Clan Shop panel and owner-only text management commands.
    if (await handleClanShopPrefixCommand(message, client)) return;

    // Clan Shop public panel command.
    if (await handleClanShopPrefixCommand(message, client)) return;

    // Plain-text publisher: type "brole panel" (not a slash command).
    if (/^brole\s+panel$/i.test(trimmedContent)) {
      const staffRoles = await client.db.get(`guild:${message.guild.id}:rolePanelStaffRoles`, []);
      if (!Array.isArray(staffRoles) || !staffRoles.some(id => message.member?.roles?.cache?.has(id))) {
        await message.reply('❌ Only members with a configured role-panel staff role can publish or update this panel.');
        return;
      }
      const roles = await client.db.get(`guild:${message.guild.id}:rolePanelRoles`, []);
      if (!Array.isArray(roles) || roles.length === 0 || roles.length > 12) {
        await message.reply('❌ Configure between 1 and 12 roles first using /rolepanel add.');
        return;
      }
      const { ContainerBuilder, SectionBuilder, TextDisplayBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits } = await import('discord.js');
      const botMember = message.guild.members.me || await message.guild.members.fetchMe();
      if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles)) {
        await message.reply('❌ I need Manage Roles permission to publish and operate this panel.');
        return;
      }
      for (const item of roles) {
        const role = await message.guild.roles.fetch(String(item?.role || '')).catch(() => null);
        if (!role || role.id === message.guild.id || role.managed || role.position >= botMember.roles.highest.position ||
            role.permissions.toArray().some(permission => ['Administrator','ManageGuild','ManageRoles','BanMembers','KickMembers','ManageChannels','ManageWebhooks','MentionEveryone'].includes(permission))) {
          await message.reply(`❌ The configured role ${item?.role ? `<@&${item.role}>` : '(missing role)'} cannot be self-assigned or is above my highest role.`);
          return;
        }
      }
      const container = new ContainerBuilder().setAccentColor(0x5865F2)
        .addTextDisplayComponents(new TextDisplayBuilder().setContent('## Pick your roles'))
        .addTextDisplayComponents(new TextDisplayBuilder().setContent('Press **Get / Remove** beside a role to add it, and again to take it off.'));
      for (const item of roles) {
        container.addSectionComponents(new SectionBuilder()
          .addTextDisplayComponents(new TextDisplayBuilder().setContent(`**${item.emoji || ''} <@&${item.role}>**\n${item.description || ''}`))
          .setButtonAccessory(new ButtonBuilder().setCustomId(`rolepanel:toggle:${message.guild.id}:${item.role}`).setLabel('Get / Remove').setStyle(ButtonStyle.Secondary)));
      }
      const payload = { components: [container], flags: MessageFlags.IsComponentsV2 };
      const key = `guild:${message.guild.id}:rolePanelMessage`;
      const saved = await client.db.get(key, null);
      let panelMessage = null;
      if (saved?.channelId && saved?.messageId) {
        const channel = await message.guild.channels.fetch(saved.channelId).catch(() => null);
        panelMessage = await channel?.messages.fetch(saved.messageId).catch(() => null);
      }
      if (panelMessage) {
        await panelMessage.edit(payload);
        await message.reply(`✅ Role panel updated: ${panelMessage.url}`);
      } else {
        panelMessage = await message.channel.send(payload);
        await client.db.set(key, { channelId: panelMessage.channelId, messageId: panelMessage.id });
        await message.reply(`✅ Role panel posted: ${panelMessage.url}`);
      }
      return;
    }

    // B-Shop panel remains a plain-text command; management uses slash subcommands.
    if (/^bshop\s+panel$/i.test(trimmedContent)) {
      if (message.author.id !== message.guild.ownerId) {
        await message.reply('❌ Only the **server owner** can use this command.');
        return;
      }
      const items = await getBShopItems(client, message.guild.id);
      await message.channel.send({
        components: [buildBShopPage(items, message.guild.id, 0)],
        flags: MessageFlags.IsComponentsV2,
      });
      return;
    }

    // Separate public panel for purchasable color roles.
    if (/^bshop\s+color$/i.test(trimmedContent)) {
      const items = await getBShopColorItems(client, message.guild.id);
      await message.channel.send({
        components: [buildBShopColorPage(items, message.guild, 0)],
        flags: MessageFlags.IsComponentsV2,
      });
      return;
    }

    // Public panel for Barracks Booster members' exclusive color roles.
    if (/^bshop\s+booster-color$/i.test(trimmedContent)) {
      const items = await getBShopBoosterColorItems(client, message.guild.id);
      await message.channel.send({
        components: [buildBShopBoosterColorPage(items, message.guild, 0)],
        flags: MessageFlags.IsComponentsV2,
      });
      return;
    }

    // Manage public invite reward announcements with prefix commands.
    const inviteRewardsMatch = trimmedContent.match(/^b!invite\s+rewards\s+(view|disable)$/i);
    if (inviteRewardsMatch) {
      if (!message.member?.permissions?.has('ManageGuild')) {
        await message.reply('❌ You need **Manage Server** permission to use this command.');
        return;
      }

      const inviteRewardChannelKey = `guild:${message.guild.id}:invite_reward_channel`;
      const action = inviteRewardsMatch[1].toLowerCase();

      if (action === 'view') {
        const channelId = await client.db.get(inviteRewardChannelKey, null);
        if (!channelId) {
          await message.reply('No public invite reward channel is configured. Inviter DMs will still be sent when possible.');
          return;
        }

        const channel = await message.guild.channels.fetch(channelId).catch(() => null);
        if (!channel) {
          await message.reply('The saved channel no longer exists. Use **/invite-rewards set-channel** to choose another one.');
          return;
        }

        await message.reply(`📍 Invite reward announcements: <#${channel.id}>`);
        return;
      }

      await client.db.delete(inviteRewardChannelKey);
      await message.reply('✅ Public invite reward announcements are disabled. Inviter DMs will still be sent when possible.');
      return;
    }

    // Owner-only test utility for the Barracks invite bCash reward.
    if (/^b!testinvite\s+reward$/i.test(trimmedContent)) {
      const BARRACKS_GUILD_ID = '1137695060096471160';
      if (message.guild.id !== BARRACKS_GUILD_ID) {
        await message.reply('❌ This test command is only available in the Barracks server.');
        return;
      }
      if (!isBotOwner(message.author.id)) {
        await message.reply('❌ Only the configured bot owner can use this test command.');
        return;
      }

      const { addMoney } = await import('../utils/economy.js');
      const reward = await addMoney(client, message.guild.id, message.author.id, 100000, 'wallet');
      const amountText = '100,000';
      const balanceText = Number(reward.newBalance || 0).toLocaleString('en-US');
      const testEmbed = new EmbedBuilder()
        .setColor(0xD4AF37)
        .setTitle('🎉 Invite Reward Received!')
        .setDescription('Thanks for helping grow the **Barracks** community! Your invite brought a new recruit to Barracks.')
        .addFields(
          { name: '💰 Reward Earned', value: `**+${amountText} bCash**`, inline: true },
          { name: '🪖 New Recruit', value: '**@John Smith**', inline: true },
          { name: '💳 New Wallet Balance', value: `**${balanceText} bCash**`, inline: false },
        )
        .setFooter({ text: 'Barracks • Invite Rewards' })
        .setTimestamp();

      try {
        await message.author.send({ embeds: [testEmbed] });
        await message.reply('✅ Test reward credited! I sent the confirmation to your DMs.');
      } catch (error) {
        logger.info(`Could not DM invite reward test confirmation to ${message.author.id}: ${error.message}`);
        await message.reply('✅ Test reward was credited, but I could not DM you. Please enable server-member DMs and check your wallet before running the command again.');
      }
      return;
    }

    // Authorized staff entry point for the paid nickname panel.
    // Keep this ahead of category/command-access gates.
    if (/^b!nickname\s+panel$/i.test(trimmedContent)) {
      const hasNicknamePanelAccess =
        message.author.id === message.guild.ownerId ||
        message.member?.permissions?.has('ManageGuild') ||
        message.member?.roles?.cache?.has('1557784202844446750');
      if (!hasNicknamePanelAccess) {
        await message.reply('❌ You need **Manage Server** permission or the authorized Nickname Panel role to post this panel.');
        return;
      }
      const nicknameCommand = client.commands.get('nickname');
      if (!nicknameCommand?.execute) {
        logger.error('Nickname panel command is not loaded.');
        await message.channel.send('❌ The nickname panel is temporarily unavailable. Please contact an administrator.');
        return;
      }
      await nicknameCommand.execute({
        channel: message.channel,
        user: message.author,
        client,
        guild: message.guild,
        guildId: message.guild.id,
      });
      return;
    }
    if (/^bclan\s+joinpanel$/i.test(trimmedContent)) {
      if (!message.member?.permissions?.has('ManageGuild')) {
        await message.reply('❌ Only members with **Manage Server** permission can post the Clan Joining Panel.');
        return;
      }
      const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = await import('discord.js');
      const approved = await client.db.get(`guild:${message.guild.id}:clans`, []);
      const available = (Array.isArray(approved) ? approved : []).filter(clan => clan.status === 'approved' && clan.roleId);
      const panelEmbed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('🛡️ JOIN AN EXISTING CLAN')
        .setDescription(
          'Looking to join a squad? Browse the approved clans and submit your membership application.\n\n' +
          '**How it works**\n' +
          '• Choose an approved clan from the list.\n' +
          '• Your application is sent privately to the Clan Leader and Vice Clan Leader.\n' +
          '• Either leader can accept or decline your application.\n' +
          '• If accepted, you receive the clan role and clan tag in your nickname.\n\n' +
          (available.length ? `**Currently available:** ${available.length} approved clan(s)` : 'There are no approved clans available right now.')
        )
        .setFooter({ text: 'Barracks • Clan Registry' });
      const panelRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('clan:join:open').setLabel('Browse Clans').setEmoji('🏰').setStyle(ButtonStyle.Primary)
      );
      await message.channel.send({ embeds: [panelEmbed], components: [panelRow] });
      return;
    }

    if (/^bclan\s+panel$/i.test(trimmedContent)) {
      if (!message.member?.permissions?.has('ManageGuild')) {
        await message.reply('❌ Only members with **Manage Server** permission can post the Clan Registration Panel.');
        return;
      }
      const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = await import('discord.js');
      const panelEmbed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('🏰 BARRACKS CLAN REGISTRATION')
        .setDescription(
          'Ready to lead your own squad? Create a clan and bring your soldiers together!\n\n' +
          '**Information required**\n' +
          '• Clan Name\n' +
          '• Clan Tag + Role Hex (1–6 characters; letters, numbers, symbols, or emoji)\n' +
          '• Clan Description\n' +
          '• Vice Clan Leader\n' +
          '• Clan Logo\n\n' +
          'Your account will automatically be registered as the **Clan Leader**.\n' +
          'All clan registrations are subject to staff approval.'
        )
        .setFooter({ text: 'Barracks • Clan Registry' });
      const panelRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId('clan:create')
          .setLabel('Create a Clan')
          .setEmoji('🏰')
          .setStyle(ButtonStyle.Primary)
      );
      await message.channel.send({ embeds: [panelEmbed], components: [panelRow] });
      return;
    }

    const bareCountMatch = trimmedContent.match(/^bcount(?:\s+([\s\S]+))?$/i);
    const bareBgiveMatch = trimmedContent.match(/^bgive(?:\s+([\s\S]+))?$/i);
    const bareMinesMatch = trimmedContent.match(/^bmines?(?:\s+([\s\S]+))?$/i);
    const bareCashMatch = trimmedContent.match(/^bcash(?:\s+([\s\S]+))?$/i);
    const bareRobMatch = trimmedContent.match(/^brob(?:\s+([\s\S]+))?$/i);
    const bareBlackjackMatch = trimmedContent.match(/^bbj(?:\s+([\s\S]+))?$/i);
    const bareSlotsMatch = trimmedContent.match(/^bslot(?:\s+([\s\S]+))?$/i);
    const bareMemoryMatch = trimmedContent.match(/^bmem(?:\s+([\s\S]+))?$/i);
    const bareHigherLowerMatch = trimmedContent.match(/^bhl(?:\s+([\s\S]+))?$/i);
    const bareDailyMatch = trimmedContent.match(/^bdaily$/i);
    const bareWorkMatch = trimmedContent.match(/^bwork$/i);
    const bareShopMatch = trimmedContent.match(/^bshop$/i);
    const bareTalpakMatch = trimmedContent.match(/^btalpak(?:\s+([\s\S]+))?$/i);
    const bareDepositMatch = trimmedContent.match(/^bdeposit(?:\s+([\s\S]+))?$/i);
    const bareBdepMatch = trimmedContent.match(/^bdep(?:\s+([\s\S]+))?$/i);
    const bareWithdrawMatch = trimmedContent.match(/^bwithdraw(?:\s+([\s\S]+))?$/i);
    const bareBwithMatch = trimmedContent.match(/^bwith(?:\s+([\s\S]+))?$/i);
    const bareTicTacToeMatch = trimmedContent.match(/^(?:bttt|btictactoe)(?:\s+([\s\S]+))?$/i);
    const bareCoinFlipMatch = trimmedContent.match(/^bcf(?:\s+([\s\S]+))?$/i);
    const bareRouletteMatch = trimmedContent.match(/^broulette(?:\s+([\s\S]+))?$/i);
    const bareRpsMatch = trimmedContent.match(/^(?:brps|b!rps)(?:\s+([\s\S]+))?$/i);
    const parsed = bareMemoryMatch
      ? { commandName: 'bmem', args: bareMemoryMatch[1] ? bareMemoryMatch[1].trim().split(/\s+/) : [] }
      : bareCountMatch
      ? { commandName: 'bcount', args: bareCountMatch[1] ? bareCountMatch[1].trim().split(/\s+/) : [] }
      : bareBgiveMatch
      ? (() => {
          const parts = bareBgiveMatch[1] ? bareBgiveMatch[1].trim().split(/\s+/) : [];
          // Accept both: bgive @receiver amount, and bgive amount @receiver.
          const isMention = (value) => /^<@!?\d+>$/.test(value || '');
          const args = parts.length >= 2 && /^\d+$/.test(parts[0]) && isMention(parts[1])
            ? [parts[1], parts[0], ...parts.slice(2)]
            : parts;
          return { commandName: 'bgive', args };
        })()
      : bareMinesMatch
      ? { commandName: 'bmine', args: bareMinesMatch[1] ? bareMinesMatch[1].trim().split(/\s+/) : [] }
      : bareRobMatch
        ? { commandName: 'rob', args: bareRobMatch[1] ? bareRobMatch[1].trim().split(/\s+/) : [] }
      : bareCashMatch
        ? { commandName: 'bcash', args: bareCashMatch[1] ? bareCashMatch[1].trim().split(/\s+/) : [] }
        : bareBlackjackMatch
          ? { commandName: 'bblackjack', args: bareBlackjackMatch[1] ? bareBlackjackMatch[1].trim().split(/\s+/) : [] }
          : bareSlotsMatch
            ? { commandName: 'bslot', args: bareSlotsMatch[1] ? bareSlotsMatch[1].trim().split(/\s+/) : [] }
            : bareHigherLowerMatch
            ? { commandName: 'bhl', args: bareHigherLowerMatch[1] ? bareHigherLowerMatch[1].trim().split(/\s+/) : [] }
          : bareDailyMatch
            ? { commandName: 'daily', args: [] }
            : bareWorkMatch
              ? { commandName: 'work', args: [] }
              : bareShopMatch
                ? { commandName: 'shop', args: [] }
                : bareTalpakMatch
                  ? { commandName: 'btalpak', args: bareTalpakMatch[1] ? bareTalpakMatch[1].trim().split(/\s+/) : [] }
                  : (bareDepositMatch || bareBdepMatch)
            ? { commandName: 'deposit', args: (bareDepositMatch || bareBdepMatch)[1] ? [(bareDepositMatch || bareBdepMatch)[1].trim()] : [] }
            : (bareWithdrawMatch || bareBwithMatch)
              ? { commandName: 'withdraw', args: (bareWithdrawMatch || bareBwithMatch)[1] ? [(bareWithdrawMatch || bareBwithMatch)[1].trim()] : [] }
              : bareTicTacToeMatch
                ? { commandName: 'tictactoe', args: bareTicTacToeMatch[1] ? bareTicTacToeMatch[1].trim().split(/\s+/) : [] }
              : bareRouletteMatch
              ? { commandName: 'broulette', args: bareRouletteMatch[1] ? bareRouletteMatch[1].trim().split(/\s+/) : [] }
              : bareRpsMatch
              ? { commandName: 'rps', args: bareRpsMatch[1] ? bareRpsMatch[1].trim().split(/\s+/) : [] }
              : bareCoinFlipMatch
              ? (() => {
                  const parts = bareCoinFlipMatch[1] ? bareCoinFlipMatch[1].trim().split(/\s+/) : [];
                  const first = parts[0]?.toLowerCase();
                  const last = parts[1]?.toLowerCase();

                  // Accept both bcf t 1000 and bcf 1000 t (same for heads).
                  if (first === 't' || first === 'tails') {
                    return { commandName: 'coinflip', args: [parts[1] || '', 'tails'] };
                  }
                  if (first === 'h' || first === 'heads') {
                    return { commandName: 'coinflip', args: [parts[1] || '', 'heads'] };
                  }
                  if (last === 't' || last === 'tails') {
                    return { commandName: 'coinflip', args: [parts[0] || '', 'tails'] };
                  }
                  if (last === 'h' || last === 'heads') {
                    return { commandName: 'coinflip', args: [parts[0] || '', 'heads'] };
                  }
                  return { commandName: 'coinflip', args: [parts[0] || '', 'heads'] };
                })()
              : (() => {
                  // Allow registered Economy/Arcade commands with b-prefixed
                  // public names to run without a message prefix.
                  const tokenMatch = trimmedContent.match(/^(\S+)/);
                  const token = tokenMatch?.[1]?.toLowerCase();
                  const candidateName = token ? resolveCommandAlias(token) : null;
                  const candidate = (candidateName && client.commands.get(candidateName))
                    || (token && client.commands.get(token));
                  const category = String(candidate?.category || '').toLowerCase();
                  const isEconomyOrArcade = ['economy', 'arcade', 'games', 'games & activities'].includes(category);
                  if (candidate && isEconomyOrArcade && supportsPrefixExecution(candidate)) {
                    const remainder = trimmedContent.slice(tokenMatch[0].length).trim();
                    return { commandName: token, args: remainder ? remainder.split(/\s+/) : [] };
                  }
                  return parsePrefixCommand(message.content, prefix)
                    || (prefix === 'b!' ? null : parsePrefixCommand(message.content, 'b!'));
                })();

    if (!parsed) {
      return; 
    }

    let { commandName, args } = parsed;
    const musicPrefixShortcut = commandName.toLowerCase();
    const MUSIC_PREFIX_SHORTCUTS = new Set(['leave', 'pause', 'resume', 'skip', 'stop', 'volume']);
    if (MUSIC_PREFIX_SHORTCUTS.has(musicPrefixShortcut)) {
      commandName = 'music';
      args = [musicPrefixShortcut, ...args];
    }

    logger.info(`Prefix command detected: ${commandName}, args: ${args.join(', ')}`);

    const resolvedCommandName = resolveCommandAlias(commandName);
    logger.info(`Resolved command name: ${resolvedCommandName}`);
    const command = client.commands.get(resolvedCommandName);

    if (!command) {
      logger.warn(`Command not found: ${resolvedCommandName}`);
      return; 
    }

    if (isMaintenanceMode() && !isBotOwner(message.author.id)) {
      await message.channel.send({
        embeds: [createEmbed({
          title: 'Maintenance Mode',
          description: getBotMessage('maintenanceMode'),
          color: 'warning',
        })],
      }).catch(() => {});
      return;
    }

    if (!isCommandCategoryEnabled(command.category)) {
      await message.channel.send({
        embeds: [createEmbed({
          title: 'Feature Disabled',
          description: getBotMessage('commandDisabled'),
          color: 'error',
        })],
      }).catch(() => {});
      return;
    }

    // RPS prefix aliases accept the opponent and optional wager in either order:
    // brps @member bet:50000 | brps bet:50000 @member | b!rps ...
    if (resolvedCommandName === 'rps' && /^(?:brps|b!rps|b\s+rps)\\b/i.test(trimmedContent)) {
      const tail = trimmedContent.replace(/^(?:brps|b!rps|b\s+rps)\\b/i, '').trim();
      const mention = tail.match(/<@!?(\d+)>/);
      const betMatch = tail.match(/(?:^|\s)bet\s*:\s*(\d+)(?=\s|$)/i);
      if (!mention) {
        await message.reply('Usage: `brps @member bet:50000` or `brps bet:50000 @member`');
        return;
      }
      const opponent = await client.users.fetch(mention[1]).catch(() => null);
      if (!opponent) {
        await message.reply('❌ I could not find that member. Please mention a server member.');
        return;
      }
      const bet = betMatch ? Number(betMatch[1]) : null;
      if (betMatch && (!Number.isSafeInteger(bet) || bet < 1 || bet > 1000000000)) {
        await message.reply('❌ Bet must be between 1 and 1,000,000,000 bCash.');
        return;
      }
      const rpsCommand = client.commands.get('rps');
      const fakeInteraction = {
        id: message.id,
        client,
        guild: message.guild,
        guildId: message.guild.id,
        user: message.author,
        member: message.member,
        inGuild: () => true,
        options: {
          getUser: () => opponent,
          getInteger: () => bet,
        },
        reply: async payload => message.channel.send({
          content: payload.content,
          embeds: payload.embeds,
          components: payload.components,
          allowedMentions: { parse: ['users'] },
        }),
      };
      await rpsCommand.execute(fakeInteraction);
      return;
    }

    const restriction = getPrefixRestriction(command, args, resolveSubcommandAlias);
    if (!supportsPrefixExecution(command) || restriction.blocked) {
      if (restriction.blocked && restriction.reason) {
        const embed = createEmbed({
          title: 'Slash Command Only',
          description: `${restriction.reason}\nUse \`/${resolvedCommandName}\` instead.`,
          color: 'info',
        });
        await message.channel.send({ embeds: [embed] }).catch(() => {});
      }
      return;
    }

    if (!(await isCommandEnabled(client, message.guild.id, resolvePrefixAccessKey(command.data, args), command.category, 'prefix'))) {
      const embed = createEmbed({
        title: 'Command Disabled',
        description: 'This command has been disabled for this server.',
        color: 'error',
      });
      await message.channel.send({ embeds: [embed] }).catch(() => {});
      return;
    }

    const mockInteractionForProtection = {
      guildId: message.guild.id,
      user: message.author,
    };
    const abuseProtection = await enforceAbuseProtection(
      mockInteractionForProtection,
      command,
      resolvedCommandName,
    );
    if (!abuseProtection.allowed) {
      const formattedCooldown = formatCooldownDuration(abuseProtection.remainingMs);
      const embed = createEmbed({
        title: 'Command Cooldown',
        description: `This command is on cooldown. Please wait ${formattedCooldown} before trying again.`,
        color: 'error',
      });
      await message.channel.send({ embeds: [embed] }).catch(() => {});
      return;
    }

    logger.info(`Executing prefix command: ${prefix}${commandName} (resolved to ${resolvedCommandName}) by ${message.author.tag}`);
    
    await executePrefixCommand(command, message, args, client, prefix, guildConfig);
  } catch (error) {
    logger.error('Error handling prefix command:', error);
  }
}

async function handleCountingGame(message, client) {
  try {
    // Economy and arcade commands must not be consumed by the counting game.
    const commandToken = message.content.trim().match(/^(\S+)/)?.[1]?.toLowerCase();
    const knownBareGamesCommands = new Set([
      'bcash', 'bdaily', 'bwork', 'bslot', 'bmine', 'bmines', 'bbj', 'bmem',
      'bhl', 'brob', 'bgive', 'bdeposit', 'bdep', 'bwithdraw', 'bwith',
      'bcf', 'broulette', 'brps', 'bttt', 'btictactoe', 'btalpak', 'bshop',
      'bcount', 'bblackjack', 'bslots',
    ]);
    const registeredName = commandToken ? resolveCommandAlias(commandToken) : null;
    const registeredCommand = (registeredName && client.commands.get(registeredName))
      || (commandToken && client.commands.get(commandToken));
    const registeredCategory = String(registeredCommand?.category || '').toLowerCase();
    if (
      knownBareGamesCommands.has(commandToken) ||
      ['economy', 'arcade', 'games', 'games & activities'].includes(registeredCategory)
    ) return false;
    const config = await getCountingGameConfig(client, message.guild.id);
    if (!config.enabled || !config.channelId || message.channel.id !== config.channelId) {
      return false;
    }

    const content = message.content.trim();
    const validCount = isValidCountingMessage(content, config);
    const invalidAttempt = !validCount || message.author.id === config.lastUserId;

    if (invalidAttempt) {
      // Keep the incorrect message visible so members can see the ❌ reaction.
      await message.react('❌').catch(error => {
        logger.warn('Could not add incorrect-count reaction:', error);
      });
      await saveCountingGameConfig(client, message.guild.id, {
        ...config,
        nextNumber: 1,
        lastUserId: null,
        currentStreak: 0,
      });

      const failureMessage = await message.channel.send(`❌ Count broken by <@${message.author.id}>. The sequence has been reset to **1**.`);
      setTimeout(() => {
        failureMessage.delete().catch(() => {});
      }, 10000);

      return true;
    }

    await recordCorrectCount(client, message.guild.id, message.author.id);
    await message.react('✅').catch(error => {
      logger.warn('Could not add correct-count reaction:', error);
    });
    return true;
  } catch (error) {
    logger.error('Error handling counting game:', error);
    return false;
  }
}

async function handleLeveling(message, client) {
  try {
    const rateLimitKey = `xp-event:${message.guild.id}:${message.author.id}`;
    const canProcess = await checkRateLimit(rateLimitKey, MESSAGE_XP_RATE_LIMIT_ATTEMPTS, MESSAGE_XP_RATE_LIMIT_WINDOW_MS);
    if (!canProcess) {
      return;
    }

    const levelingConfig = await getLevelingConfig(client, message.guild.id);
    
    if (!levelingConfig?.enabled) {
      return;
    }

    if (levelingConfig.ignoredChannels?.includes(message.channel.id)) {
      return;
    }

    if (levelingConfig.ignoredRoles?.length > 0) {
      const member = await message.guild.members.fetch(message.author.id).catch(() => {
        return null;
      });
      if (member && member.roles.cache.some(role => levelingConfig.ignoredRoles.includes(role.id))) {
        return;
      }
    }

    if (levelingConfig.blacklistedUsers?.includes(message.author.id)) {
      return;
    }

    if (!message.content || message.content.trim().length === 0) {
      return;
    }

    const userData = await getUserLevelData(client, message.guild.id, message.author.id);

    const cooldownTime = levelingConfig.xpCooldown ?? 60;
    const now = Date.now();
    const timeSinceLastMessage = now - (userData.lastMessage || 0);

    if (timeSinceLastMessage < cooldownTime * 1000) {
      return;
    }

    const minXP = levelingConfig.xpRange?.min || levelingConfig.xpPerMessage?.min || 15;
    const maxXP = levelingConfig.xpRange?.max || levelingConfig.xpPerMessage?.max || 25;

    const safeMinXP = Math.max(1, minXP);
    const safeMaxXP = Math.max(safeMinXP, maxXP);

    const xpToGive = Math.floor(Math.random() * (safeMaxXP - safeMinXP + 1)) + safeMinXP;

    let finalXP = xpToGive;
    if (levelingConfig.xpMultiplier && levelingConfig.xpMultiplier > 1) {
      finalXP = Math.floor(finalXP * levelingConfig.xpMultiplier);
    }

    const result = await addXp(client, message.guild, message.member, finalXP);

    if (result?.leveledUp) {
      logger.info(
        `${message.author.tag} leveled up to level ${result.level} in ${message.guild.name}`
      );
    }
  } catch (error) {
    logger.error('Error handling leveling for message:', error);
  }
}
