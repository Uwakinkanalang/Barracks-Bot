import { timingSafeEqual } from 'node:crypto';
import {
  getPlayer, playQuery, playNowQuery, skipTrack, pausePlayback, resumePlayback,
  shuffleQueue, setLoopMode, setVolume, clearQueue, leaveVoiceChannel, removeFromQueue,
} from './musicActions.js';
import { getGuildMusicData } from './playerStore.js';

function authorized(req) {
  const expected = Buffer.from(process.env.MUSIC_WEB_API_SECRET || '');
  const supplied = Buffer.from(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
  return expected.length > 0 && expected.length === supplied.length && timingSafeEqual(expected, supplied);
}
function playerState(client, guildId) {
  const player = getPlayer(client, guildId);
  const data = getGuildMusicData(guildId);
  if (!player) return { connected: false, current: null, queue: [], paused: false, volume: data.volume, loop: data.loop };
  const rawQueue = player.queue;
  const queuedTracks = Array.isArray(rawQueue) ? rawQueue :
    Array.isArray(rawQueue?.tracks) ? rawQueue.tracks :
    Array.isArray(rawQueue?.items) ? rawQueue.items :
    typeof rawQueue?.toArray === 'function' ? rawQueue.toArray() :
    typeof rawQueue?.[Symbol.iterator] === 'function' ? [...rawQueue] : [];
  const info = track => track ? ({
    title: track.info?.title || 'Unknown track',
    artist: track.info?.author || 'Unknown artist',
    uri: track.info?.uri || null,
    artwork: track.info?.artworkUrl || track.info?.artwork || null,
    duration: Number(track.info?.length || 0),
  }) : null;
  return {
    connected: Boolean(player.connected),
    voiceChannelId: player.voiceChannel || null,
    current: info(player.current),
    queue: queuedTracks.map(info),
    paused: Boolean(player.paused),
    playing: Boolean(player.playing),
    position: Number(player.position || 0),
    volume: data.volume,
    loop: data.loop,
  };
}
export function registerMusicControlRoutes(app, client) {
  app.get('/internal/music/channels', async (req, res) => {
    if (!authorized(req)) return res.sendStatus(401);
    const guildId = String(req.query.guildId || '');
    if (!/^\d{17,20}$/.test(guildId)) return res.status(400).json({ error: 'Invalid server ID.' });
    try {
      const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId);
      const channels = await guild.channels.fetch();
      return res.json([...channels.values()].filter(channel => channel && channel.isVoiceBased?.()).map(channel => ({ id: channel.id, name: channel.name, type: channel.type })));
    } catch { return res.status(404).json({ error: 'This bot is not available in that Discord server.' }); }
  });
  app.get('/internal/music/state', (req, res) => {
    if (!authorized(req)) return res.sendStatus(401);
    const guildId = String(req.query.guildId || '');
    if (!/^\d{17,20}$/.test(guildId)) return res.status(400).json({ error: 'Invalid server ID.' });
    return res.json(playerState(client, guildId));
  });
  app.post('/internal/music/control', async (req, res) => {
    if (!authorized(req)) return res.sendStatus(401);
    const guildId = String(req.body?.guildId || '');
    const userId = String(req.body?.userId || '');
    const action = String(req.body?.action || '');
    if (!/^\d{17,20}$/.test(guildId) || !/^\d{17,20}$/.test(userId)) return res.status(400).json({ error: 'Invalid server or user ID.' });
    try {
      const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId);
      const member = await guild.members.fetch(userId);
      const voiceChannelId = member.voice?.channelId;
      if (!voiceChannelId) return res.status(403).json({ error: 'Join a Discord voice channel first.' });
      const voiceChannel = member.voice.channel || await guild.channels.fetch(voiceChannelId);
      // Post the player in the voice channel the user is currently in.
      // Fall back to a configured or accessible text channel only if needed.
      const textChannel = voiceChannel ||
        guild.channels.cache.get(String(req.body?.textChannelId || '')) ||
        guild.systemChannel ||
        guild.channels.cache.find(channel => channel.isTextBased?.() && channel.viewable);
      const interaction = { guild, guildId, member, user: member.user, channel: textChannel };
      const player = getPlayer(client, guildId);
      if (action !== 'play' && player?.voiceChannel && player.voiceChannel !== voiceChannelId) {
        return res.status(403).json({ error: 'Join the voice channel currently playing music to control this session.' });
      }
      switch (action) {
        case 'play':
        case 'queue':
          if (req.body?.voiceChannelId && String(req.body.voiceChannelId) !== voiceChannelId) return res.status(403).json({ error: 'You must be in the selected voice channel.' });
          await playQuery(client, interaction, String(req.body?.query || '').trim());
          break;
        case 'playNow':
          if (req.body?.voiceChannelId && String(req.body.voiceChannelId) !== voiceChannelId) return res.status(403).json({ error: 'You must be in the selected voice channel.' });
          await playNowQuery(client, interaction, String(req.body?.query || '').trim());
          break;
        case 'remove': await removeFromQueue(client, interaction, Number(req.body?.index)); break;
        case 'pause': await pausePlayback(client, interaction); break;
        case 'resume': await resumePlayback(client, interaction); break;
        case 'skip': await skipTrack(client, interaction); break;
        case 'shuffle': await shuffleQueue(client, interaction); break;
        case 'loop': await setLoopMode(client, interaction, ['none','track','queue'].includes(req.body?.mode) ? req.body.mode : 'none'); break;
        case 'volume': await setVolume(client, interaction, Math.max(0, Math.min(100, Number(req.body?.volume) || 0))); break;
        case 'clear': await clearQueue(client, interaction); break;
        case 'leave': await leaveVoiceChannel(client, interaction); break;
        default: return res.status(400).json({ error: 'Unsupported music action.' });
      }
      return res.json({ ok: true, state: playerState(client, guildId) });
    } catch (error) {
      return res.status(400).json({ error: error.message || 'Music action failed.' });
    }
  });
}
