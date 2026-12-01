import { SlashCommandBuilder, AttachmentBuilder } from 'discord.js';
import { createCanvas, loadImage, GlobalFonts } from '@napi-rs/canvas';
import { existsSync } from 'node:fs';
import { logger } from '../../utils/logger.js';
import { getEconomyData, getMaxBankCapacity } from '../../utils/economy.js';
import { getUserLevelData, getLevelingConfig, getLeaderboardRank } from '../../services/leveling/leveling.js';
import { getEconomyRank } from '../../services/economyLeaderboardService.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';

const FONT_FAMILY = '"Noto Sans", "Noto Color Emoji", "Noto Emoji", "Noto Sans Symbols 2", "DejaVu Sans"';

// Register available system fonts explicitly so Skia can render Unicode/emoji glyphs.
for (const [path, family] of [
  ['/usr/share/fonts/noto/NotoSans-Regular.ttf', 'Noto Sans'],
  ['/usr/share/fonts/noto/NotoColorEmoji.ttf', 'Noto Emoji'],
  ['/usr/share/fonts/noto/NotoColorEmoji.ttf', 'Noto Color Emoji'],
  ['/usr/share/fonts/noto/NotoEmoji-Regular.ttf', 'Noto Emoji'],
  ['/usr/share/fonts/noto/NotoSansSymbols2-Regular.ttf', 'Noto Sans Symbols 2'],
  ['/usr/share/fonts/noto/NotoSansSymbols-Regular.ttf', 'Noto Sans Symbols'],
  ['/usr/share/fonts/TTF/DejaVuSans.ttf', 'DejaVu Sans'],
]) {
  try { if (existsSync(path)) GlobalFonts.registerFromPath(path, family); } catch {}
}

const avatarCache = new Map();
const AVATAR_CACHE_TTL_MS = 5 * 60 * 1000;

async function loadCachedAvatar(url) {
  const cached = avatarCache.get(url);
  if (cached && Date.now() - cached.createdAt < AVATAR_CACHE_TTL_MS) return cached.promise;
  const promise = loadImage(url).catch(error => {
    if (avatarCache.get(url)?.promise === promise) avatarCache.delete(url);
    throw error;
  });
  avatarCache.set(url, { createdAt: Date.now(), promise });
  if (avatarCache.size > 200) avatarCache.delete(avatarCache.keys().next().value);
  return promise;
}

const WIDTH = 1536;
const HEIGHT = 1024;
const TZ = 'Asia/Manila';
const C = {
  bg: '#07090B', panel: '#101316', panel2: '#171B1F', line: '#5E6266',
  red: '#E51B23', green: '#54D62A', white: '#F5F6F7', muted: '#B9BEC4',
  gold: '#F2C400', blue: '#24B8E8',
};

function todayKey() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const get = type => parts.find(part => part.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function formatJoinDate(date) {
  if (!date || Number.isNaN(new Date(date).getTime())) return 'Date unavailable';
  return new Intl.DateTimeFormat('en-PH', {
    day: '2-digit', month: 'short', year: 'numeric', timeZone: TZ,
  }).format(new Date(date));
}

function readableClanName(value) {
  // NFKC converts decorative mathematical/Fraktur alphabets into readable
  // standard letters, while preserving emoji and symbols such as 🤙🏻.
  return cleanText(value).normalize('NFKC') || 'Clan tag unavailable';
}function formatVoiceTime(ms) {
  const minutes = Math.max(0, Math.floor(ms / 60000));
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

// Canvas on minimal Linux images may not have Discord emoji fonts. Keep labels readable.
function cleanText(value) {
  return String(value ?? '')
    .normalize('NFC')
    .replace(/[\x00-\x1F\x7F]/g, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function rounded(ctx, x, y, w, h, r, fill, stroke = null, lineWidth = 2) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lineWidth; ctx.stroke(); }
}

function fitText(ctx, text, maxWidth, startSize, minSize = 17, weight = '700') {
  let size = startSize;
  while (size > minSize) {
    ctx.font = `${weight} ${size}px ${FONT_FAMILY}`;
    if (ctx.measureText(text).width <= maxWidth) break;
    size -= 1;
  }
  return size;
}

function drawPanelTitle(ctx, x, y, w, title, accent = C.red) {
  rounded(ctx, x, y, w, 58, 15, C.panel2, '#42474D', 2);
  ctx.fillStyle = accent;
  ctx.beginPath();
  ctx.moveTo(x + 22, y); ctx.lineTo(x + 46, y); ctx.lineTo(x + 20, y + 58); ctx.lineTo(x, y + 58);
  ctx.closePath(); ctx.fill();
  ctx.fillStyle = C.white;
  ctx.font = `800 27px ${FONT_FAMILY}`;
  ctx.fillText(title, x + 64, y + 38);
}

function drawRow(ctx, x, y, w, label, value, options = {}) {
  const { accent = C.white, sub = '', valueSize = 30, icon = '' } = options;
  ctx.fillStyle = C.muted;
  if (icon) {
    ctx.font = `600 27px ${FONT_FAMILY}`;
    ctx.fillText(icon, x, y);
  }
  ctx.font = `500 23px ${FONT_FAMILY}`;
  ctx.fillText(label, x + (icon ? 40 : 0), y);
  const cleanValue = cleanText(value);
  const size = fitText(ctx, cleanValue, w * 0.55, valueSize, 18, '800');
  ctx.font = `800 ${size}px ${FONT_FAMILY}`;
  ctx.textAlign = 'right';
  ctx.fillStyle = accent;
  ctx.fillText(cleanValue, x + w, y);
  ctx.textAlign = 'left';
  if (sub) {
    ctx.fillStyle = '#A8ADB3';
    ctx.font = `500 17px ${FONT_FAMILY}`;
    ctx.textAlign = 'right';
    ctx.fillText(sub, x + w, y + 23);
    ctx.textAlign = 'left';
  }
  ctx.strokeStyle = '#353A40';
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(x, y + 18); ctx.lineTo(x + w, y + 18); ctx.stroke();
}

async function drawClanRow(ctx, x, y, w, value) {
  // Always draw the field label independently of the clan name or emoji load.
  ctx.textAlign = 'left';
  ctx.fillStyle = '#A8ADB3';
  ctx.font = `500 26px ${FONT_FAMILY}`;
  // Dedicated vector shield symbol for Clan; independent of emoji fonts.
  ctx.save();
  ctx.translate(x + 2, y - 24);
  ctx.beginPath();
  ctx.moveTo(13, 0); ctx.lineTo(25, 5); ctx.lineTo(23, 20);
  ctx.quadraticCurveTo(20, 28, 13, 32);
  ctx.quadraticCurveTo(6, 28, 3, 20); ctx.lineTo(1, 5); ctx.closePath();
  ctx.fillStyle = '#A8ADB3'; ctx.fill();
  ctx.lineWidth = 2; ctx.strokeStyle = '#D5DCE3'; ctx.stroke();
  ctx.beginPath(); ctx.moveTo(7, 13); ctx.lineTo(12, 18); ctx.lineTo(20, 9);
  ctx.strokeStyle = '#30363D'; ctx.lineWidth = 2.5; ctx.stroke();
  ctx.restore();
  ctx.fillText('Clan', x + 40, y);

  const full = readableClanName(value || 'None');
  const segments = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(full)].map(item => item.segment);
  const emojiSegments = segments.filter(segment => /\p{Extended_Pictographic}/u.test(segment));
  const plain = segments.filter(segment => !/\p{Extended_Pictographic}/u.test(segment)).join('').trim() || 'Clan';
  const iconSize = 30;
  const gap = emojiSegments.length ? 7 : 0;
  const plainSize = fitText(ctx, plain, w * 0.46, 32, 18, '800');
  ctx.font = `800 ${plainSize}px ${FONT_FAMILY}`;
  const plainWidth = ctx.measureText(plain).width;
  const emojiImages = [];

  // Emoji images are best-effort; failure must never hide the Clan field.
  for (const emoji of emojiSegments.slice(0, 3)) {
    const codepoints = [...emoji]
      .map(char => char.codePointAt(0).toString(16))
      .filter(code => !['fe0f', 'fe0e'].includes(code))
      .join('-');
    try {
      const image = await loadImage(`https://cdn.jsdelivr.net/gh/twitter/twemoji@14.0.2/assets/72x72/${codepoints}.png`);
      emojiImages.push(image);
    } catch (error) {
      logger.debug?.('Could not load clan emoji artwork:', error?.message);
    }
  }

  const imagesWidth = emojiImages.length * iconSize + Math.max(0, emojiImages.length - 1) * 3;
  const totalWidth = imagesWidth + (emojiImages.length ? gap : 0) + plainWidth;
  let cursor = x + w - Math.min(totalWidth, w * 0.70);
  ctx.fillStyle = C.green;
  ctx.font = `800 ${plainSize}px ${FONT_FAMILY}`;
  for (const image of emojiImages) {
    ctx.drawImage(image, cursor, y - iconSize + 3, iconSize, iconSize);
    cursor += iconSize + 3;
  }
  if (emojiImages.length) cursor += gap - 3;
  ctx.fillText(plain, cursor, y);

  ctx.textAlign = 'left';
  ctx.strokeStyle = '#353A40';
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(x, y + 18); ctx.lineTo(x + w, y + 18); ctx.stroke();
}
async function renderProfile({ member, level, economy, bankLimit, rank, leaderboardRank, economyRank, voiceMs, messagesToday, clanName }) {
  const canvas = createCanvas(WIDTH, HEIGHT);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);

  // Angular military frame and restrained red/green accents.
  ctx.fillStyle = '#24282B';
  ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(190, 0); ctx.lineTo(0, 190); ctx.closePath(); ctx.fill();
  ctx.fillStyle = C.red;
  ctx.beginPath(); ctx.moveTo(105, 0); ctx.lineTo(155, 0); ctx.lineTo(0, 155); ctx.lineTo(0, 105); ctx.closePath(); ctx.fill();
  ctx.fillStyle = '#252A25';
  ctx.beginPath(); ctx.moveTo(WIDTH, HEIGHT); ctx.lineTo(WIDTH - 250, HEIGHT); ctx.lineTo(WIDTH, HEIGHT - 250); ctx.closePath(); ctx.fill();
  ctx.fillStyle = C.green;
  ctx.beginPath(); ctx.moveTo(WIDTH - 110, HEIGHT); ctx.lineTo(WIDTH - 65, HEIGHT); ctx.lineTo(WIDTH, HEIGHT - 65); ctx.lineTo(WIDTH, HEIGHT - 110); ctx.closePath(); ctx.fill();

  rounded(ctx, 20, 20, WIDTH - 40, HEIGHT - 40, 28, '#080A0C', '#5C6064', 2);

  // Header / identity strip.
  const avatarUrl = member.displayAvatarURL({ extension: 'png', size: 512 });
  try {
    const avatar = await loadCachedAvatar(avatarUrl);
    ctx.save();
    ctx.beginPath(); ctx.arc(150, 150, 100, 0, Math.PI * 2); ctx.clip();
    ctx.drawImage(avatar, 50, 50, 200, 200);
    ctx.restore();
  } catch {}
  ctx.strokeStyle = C.red; ctx.lineWidth = 9;
  ctx.beginPath(); ctx.arc(150, 150, 105, 0, Math.PI * 2); ctx.stroke();

  const displayName = cleanText(member.displayName || member.user.username) || member.user.username;
  ctx.fillStyle = C.white;
  ctx.font = `800 ${fitText(ctx, displayName, 560, 76, 34)}px ${FONT_FAMILY}`;
  ctx.fillText(displayName, 300, 115);
  ctx.fillStyle = C.muted;
  ctx.font = `500 27px ${FONT_FAMILY}`;
  ctx.fillText(`@${cleanText(member.user.username)}`, 304, 160);
  ctx.fillStyle = C.green;
  ctx.font = `800 28px ${FONT_FAMILY}`;
  ctx.fillText('BARRACKS MILITARY PROFILE', 304, 211);
  // Keep the header branding text-only as requested.
  ctx.fillStyle = C.white;
  ctx.textAlign = 'right';
  ctx.font = `900 ${fitText(ctx, 'BARRACKS', 300, 52, 34)}px ${FONT_FAMILY}`;
  ctx.fillText('BARRACKS', 1440, 105);
  ctx.fillStyle = C.red;
  ctx.fillRect(1230, 122, 210, 5);
  ctx.textAlign = 'left';


  // Section cards, modeled on the supplied military profile reference.
  const leftX = 55, leftW = 700, rightX = 785, rightW = 695;
  const panelY = 285;
  rounded(ctx, leftX, panelY, leftW, 510, 24, C.panel, '#4B5055', 2);
  rounded(ctx, rightX, panelY, rightW, 510, 24, C.panel, '#4B5055', 2);
  drawPanelTitle(ctx, leftX + 20, panelY + 18, 420, 'USER STATUS');
  drawPanelTitle(ctx, rightX + 20, panelY + 18, 420, 'RANK STATS', C.green);

  const lx = leftX + 55, lw = leftW - 105;
  drawRow(ctx, lx, 405, lw, 'Level', String(level.level ?? 0), { accent: C.white, valueSize: 38, icon: '⭐' });
  drawRow(ctx, lx, 490, lw, 'bCash Wallet', `₱${Number(economy.wallet || 0).toLocaleString('en-PH')}`, { accent: C.gold, valueSize: 34, icon: '🪙' });
  drawRow(ctx, lx, 575, lw, 'Bank Balance', `₱${Number(economy.bank || 0).toLocaleString('en-PH')}`, {
    accent: C.white, valueSize: 33, icon: '🏦', sub: `Bank Limit: ₱${Number(bankLimit || 0).toLocaleString('en-PH')}`,
  });
  drawRow(ctx, lx, 675, lw, 'Voice Hour (Today)', formatVoiceTime(voiceMs), { accent: C.blue, valueSize: 34, icon: '🎙️' });
  drawRow(ctx, lx, 755, lw, 'Sent Message (Today)', Number(messagesToday || 0).toLocaleString('en-PH'), { accent: C.white, valueSize: 34, icon: '💬' });

  const rx = rightX + 55, rw = rightW - 105;
  drawRow(ctx, rx, 405, rw, 'Rank', rank, { accent: C.red, valueSize: 34, icon: '🎖️' });
  drawRow(ctx, rx, 505, rw, 'Level Leaderboard', leaderboardRank > 0 ? `#${leaderboardRank}` : 'Updating…', { accent: C.white, valueSize: 38, icon: '🌐' });
  drawRow(ctx, rx, 605, rw, 'Economy Rank', economyRank > 0 ? `#${economyRank}` : 'Updating…', { accent: C.gold, valueSize: 38, icon: '🪙' });
  await drawClanRow(ctx, rx, 705, rw, clanName || 'None');

  // Bottom identity bar.
  rounded(ctx, 55, 825, WIDTH - 110, 125, 20, '#0E1113', '#41464B', 2);
  ctx.fillStyle = C.red;
  ctx.fillRect(55, 825, 14, 125);
  ctx.fillStyle = C.white;
  ctx.font = `800 29px ${FONT_FAMILY}`;
  ctx.fillText('MILITARY RECORD', 100, 878);
  // Removed the old 'Serve • Play • Grow' slogan from the profile card.
  // Real member join date is displayed inside the record panel (not left blank).
  ctx.fillStyle = C.muted;
  ctx.font = `600 20px ${FONT_FAMILY}`;
  ctx.fillText('📅 JOINED SERVER', 650, 878);
  ctx.fillStyle = C.white;
  const joinedText = formatJoinDate(member.joinedAt);
  ctx.font = `800 ${fitText(ctx, joinedText, 370, 27, 18)}px ${FONT_FAMILY}`;
  ctx.fillText(joinedText, 650, 918);
  ctx.fillStyle = C.green;
  ctx.fillRect(1195, 895, 220, 6);

  return canvas.toBuffer('image/png');
}

export default {
  prefixOnly: true,
  data: new SlashCommandBuilder()
    .setName('binfo')
    .setDescription('View a Barracks military profile')
    .setDMPermission(false)
    .addUserOption(option => option.setName('user').setDescription('Member to view').setRequired(false)),
  category: 'Utility',

  async execute(interaction, config, client) {
    const startedAt = Date.now();
    await InteractionHelper.safeDefer(interaction);
    if (interaction._isPrefixCommand) {
      await InteractionHelper.safeReply(interaction, { content: '⏳ Loading your Barracks profile…' });
    }
    try {
      const targetUser = interaction.options.getUser('user') || interaction.user;
      const member = interaction.guild.members.cache.get(targetUser.id)
        || await interaction.guild.members.fetch(targetUser.id).catch(() => null);
      if (!member) return InteractionHelper.safeEditReply(interaction, { content: '❌ I could not find that server member.' });

      const guildId = interaction.guildId;
      // Ranking data is shared through short-lived leaderboard caches. The first
      // lookup refreshes the cache; subsequent profile requests only read it.
      const [economy, level, levelingConfig, levelLeaderboard, economyRank] = await Promise.all([
        getEconomyData(client, guildId, targetUser.id),
        getUserLevelData(client, guildId, targetUser.id),
        getLevelingConfig(client, guildId),
        Promise.resolve(getLeaderboardRank(client, guildId, targetUser.id)),
        Promise.resolve(getEconomyRank(client, guildId, targetUser.id)),
      ]);

    const roleEntries = Object.entries(levelingConfig.roleRewards || {})
      .map(([requiredLevel, roleId]) => ({ requiredLevel: Number(requiredLevel), roleId }))
      .filter(entry => Number.isFinite(entry.requiredLevel) && member.roles.cache.has(entry.roleId))
      .sort((a, b) => b.requiredLevel - a.requiredLevel);
    const rankRole = roleEntries[0] ? interaction.guild.roles.cache.get(roleEntries[0].roleId) : null;
    const rank = cleanText(rankRole?.name || 'Recruit') || 'Recruit';
    const leaderboardRank = Number(levelLeaderboard) > 0 ? Number(levelLeaderboard) : 0;

    const day = todayKey();
    const [activity, activeVoiceSession, clanList] = await Promise.all([
      client.db.get(`guild:${guildId}:profileActivity:${day}:${targetUser.id}`, {}),
      client.db.get(`guild:${guildId}:profileVoiceSession:${targetUser.id}`, null),
      client.db.get(`guild:${guildId}:clans`, []),
    ]);
    let voiceMs = Number(activity?.voiceMs) || 0;
    if (activeVoiceSession?.startedAt && member.voice?.channelId) {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
      }).formatToParts(new Date());
      const get = type => parts.find(item => item.type === type)?.value;
      const midnight = Date.UTC(Number(get('year')), Number(get('month')) - 1, Number(get('day'))) - 8 * 60 * 60 * 1000;
      voiceMs += Math.max(0, Date.now() - Math.max(Number(activeVoiceSession.startedAt), midnight));
    }

    const clans = Array.isArray(clanList) ? clanList : [];
    const memberClan = clans.find(clan => clan?.status === 'approved' && (
      String(clan.leaderId || '') === targetUser.id ||
      String(clan.viceLeaderId || '') === targetUser.id ||
      (Array.isArray(clan.memberIds) && clan.memberIds.map(String).includes(targetUser.id))
    ));
    const clanName = memberClan ? readableClanName(memberClan.name || memberClan.tag || 'Clan') : 'None';

    const image = await renderProfile({
      member, level, economy,
      bankLimit: getMaxBankCapacity({ ...economy, level: level.level }),
      rank, leaderboardRank, economyRank, voiceMs,
      messagesToday: Number(activity?.messages) || 0,
      clanName,
    });
    const attachment = new AttachmentBuilder(image, { name: 'barracks-profile.png' });
    const result = await InteractionHelper.safeEditReply(interaction, { content: '', files: [attachment] });
    logger.info(`b!info profile rendered for ${targetUser.id} in ${Date.now() - startedAt}ms`);
    return result;
    } catch (error) {
      logger.error('b!info profile failed:', error);
      return InteractionHelper.safeEditReply(interaction, { content: '❌ I could not render your Barracks profile right now. Please try again shortly.', files: [] });
    }
  },
};
