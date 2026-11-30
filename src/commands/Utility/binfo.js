import { SlashCommandBuilder, AttachmentBuilder } from 'discord.js';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { getEconomyData, getMaxBankCapacity } from '../../utils/economy.js';
import { getUserLevelData, getLevelingConfig, getLeaderboard } from '../../services/leveling/leveling.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';

const WIDTH = 1200;
const HEIGHT = 720;
const MANILA_TZ = 'Asia/Manila';

function todayKey() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: MANILA_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const get = type => parts.find(part => part.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function formatVoiceTime(ms) {
  const minutes = Math.max(0, Math.floor(ms / 60000));
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return hours ? `${hours}h ${remainder}m` : `${remainder}m`;
}

function roundedRect(ctx, x, y, width, height, radius) {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
}

function drawStat(ctx, x, y, label, value) {
  ctx.fillStyle = '#9CA3AF';
  ctx.font = '600 18px Arial';
  ctx.fillText(label.toUpperCase(), x, y);
  ctx.fillStyle = '#FFFFFF';
  ctx.font = 'bold 29px Arial';
  ctx.fillText(String(value), x, y + 42);
}

async function renderProfile({ member, level, economy, bankLimit, rank, leaderboardRank, voiceMs, messagesToday, clanName }) {
  const canvas = createCanvas(WIDTH, HEIGHT);
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#090B0F';
  ctx.fillRect(0, 0, WIDTH, HEIGHT);

  // Restrained military styling: charcoal panels, silver borders, red insignia.
  ctx.fillStyle = '#11151B';
  roundedRect(ctx, 28, 28, WIDTH - 56, HEIGHT - 56, 28);
  ctx.fill();
  ctx.strokeStyle = '#AEB6C2';
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = '#D71920';
  ctx.fillRect(60, 58, 8, HEIGHT - 116);
  ctx.fillStyle = '#E5E7EB';
  ctx.font = 'bold 18px Arial';
  ctx.fillText('BARRACKS  /  MILITARY PERSONNEL RECORD', 92, 91);
  ctx.fillStyle = '#D71920';
  ctx.fillRect(92, 112, 1016, 3);

  const avatarUrl = member.displayAvatarURL({ extension: 'png', size: 256 });
  try {
    const avatar = await loadImage(avatarUrl);
    ctx.save();
    ctx.beginPath();
    ctx.arc(170, 220, 72, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(avatar, 98, 148, 144, 144);
    ctx.restore();
    ctx.strokeStyle = '#D71920';
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.arc(170, 220, 76, 0, Math.PI * 2);
    ctx.stroke();
  } catch {}

  ctx.fillStyle = '#FFFFFF';
  ctx.font = 'bold 42px Arial';
  ctx.fillText(member.displayName.slice(0, 28), 280, 196);
  ctx.fillStyle = '#9CA3AF';
  ctx.font = '22px Arial';
  ctx.fillText(`@${member.user.username}`, 282, 234);
  ctx.fillStyle = '#D71920';
  ctx.font = 'bold 17px Arial';
  ctx.fillText('ACTIVE BARRACKS MEMBER', 282, 272);

  // Personal statistics
  ctx.fillStyle = '#D1D5DB';
  ctx.font = 'bold 21px Arial';
  ctx.fillText('PERSONAL STATS', 92, 365);
  ctx.fillStyle = '#D71920';
  ctx.fillRect(92, 380, 480, 2);
  drawStat(ctx, 98, 430, 'Level', level.level);
  drawStat(ctx, 350, 430, 'Wallet', `₱${Number(economy.wallet || 0).toLocaleString('en-PH')}`);
  drawStat(ctx, 98, 525, 'Bank', `₱${Number(economy.bank || 0).toLocaleString('en-PH')} / ₱${Number(bankLimit || 0).toLocaleString('en-PH')}`);
  drawStat(ctx, 350, 525, 'Voice time today', formatVoiceTime(voiceMs));

  // Rank and activity
  ctx.fillStyle = '#D1D5DB';
  ctx.font = 'bold 21px Arial';
  ctx.fillText('RANK & ACTIVITY', 650, 365);
  ctx.fillStyle = '#D71920';
  ctx.fillRect(650, 380, 458, 2);
  drawStat(ctx, 656, 430, 'Military rank', rank);
  drawStat(ctx, 900, 430, 'Leaderboard', leaderboardRank > 0 ? `#${leaderboardRank}` : 'Unranked');
  drawStat(ctx, 656, 525, 'Messages today', Number(messagesToday || 0).toLocaleString('en-PH'));
  drawStat(ctx, 900, 525, 'Clan', clanName || 'None');

  ctx.fillStyle = '#6B7280';
  ctx.font = '16px Arial';
  ctx.fillText('BARRACKS • DISCIPLINE • LOYALTY', 92, 650);
  ctx.fillStyle = '#D71920';
  ctx.fillRect(1010, 635, 98, 5);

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
    await InteractionHelper.safeDefer(interaction);
    const targetUser = interaction.options.getUser('user') || interaction.user;
    const member = interaction.guild.members.cache.get(targetUser.id)
      || await interaction.guild.members.fetch(targetUser.id).catch(() => null);
    if (!member) {
      return InteractionHelper.safeEditReply(interaction, { content: '❌ I could not find that server member.' });
    }

    const guildId = interaction.guildId;
    const [economy, level, levelingConfig, leaderboard] = await Promise.all([
      getEconomyData(client, guildId, targetUser.id),
      getUserLevelData(client, guildId, targetUser.id),
      getLevelingConfig(client, guildId),
      getLeaderboard(client, guildId, 100000),
    ]);

    const roleEntries = Object.entries(levelingConfig.roleRewards || {})
      .map(([requiredLevel, roleId]) => ({ requiredLevel: Number(requiredLevel), roleId }))
      .filter(entry => Number.isFinite(entry.requiredLevel) && member.roles.cache.has(entry.roleId))
      .sort((a, b) => b.requiredLevel - a.requiredLevel);
    const rankRole = roleEntries[0] ? interaction.guild.roles.cache.get(roleEntries[0].roleId) : null;
    const rank = rankRole?.name || 'Recruit';
    const leaderboardRank = leaderboard.findIndex(entry => entry.userId === targetUser.id) + 1;

    const day = todayKey();
    const activity = await client.db.get(`guild:${guildId}:profileActivity:${day}:${targetUser.id}`, {});
    let voiceMs = Number(activity?.voiceMs) || 0;
    const activeVoiceSession = await client.db.get(`guild:${guildId}:profileVoiceSession:${targetUser.id}`, null);
    if (activeVoiceSession?.startedAt && member.voice?.channelId) {
      const manilaParts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit',
      }).formatToParts(new Date());
      const part = type => manilaParts.find(item => item.type === type)?.value;
      const manilaMidnight = Date.UTC(Number(part('year')), Number(part('month')) - 1, Number(part('day'))) - 8 * 60 * 60 * 1000;
      voiceMs += Math.max(0, Date.now() - Math.max(Number(activeVoiceSession.startedAt), manilaMidnight));
    }
    const messagesToday = Number(activity?.messages) || 0;
    const clanList = await client.db.get(`guild:${guildId}:clans`, []);
    const clans = Array.isArray(clanList) ? clanList : [];
    const memberClan = clans.find(clan => clan?.status === 'approved' && (
      String(clan.leaderId || '') === targetUser.id ||
      String(clan.viceLeaderId || '') === targetUser.id ||
      (Array.isArray(clan.memberIds) && clan.memberIds.map(String).includes(targetUser.id))
    ));
    const clanName = memberClan?.name ? String(memberClan.name) : 'None';

    const image = await renderProfile({
      member, level, economy, bankLimit: getMaxBankCapacity({ ...economy, level: level.level }),
      rank, leaderboardRank, voiceMs, messagesToday, clanName,
    });
    const attachment = new AttachmentBuilder(image, { name: 'barracks-profile.png' });
    return InteractionHelper.safeEditReply(interaction, { files: [attachment] });
  },
};
