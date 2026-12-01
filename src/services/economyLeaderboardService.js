import { getEconomyPrefix } from '../utils/database.js';

const CACHE_TTL_MS = 300000;
const cache = new Map();

async function getEconomyLeaderboard(client, guildId) {
  const cached = cache.get(guildId);
  if (cached && Date.now() - cached.createdAt < CACHE_TTL_MS) return cached.promise;

  const promise = (async () => {
    const prefix = getEconomyPrefix(guildId);
    const keys = await client.db.list(prefix);
    const userIds = [...new Set((Array.isArray(keys) ? keys : [])
      .map(key => String(key).startsWith(prefix) ? String(key).slice(prefix.length) : '')
      .filter(Boolean))];
    const rows = [];
    const batchSize = 50;

    for (let offset = 0; offset < userIds.length; offset += batchSize) {
      const batch = userIds.slice(offset, offset + batchSize);
      const batchRows = await Promise.all(batch.map(async userId => {
        const data = await client.db.get(prefix + userId);
        if (!data) return null;
        return {
          userId,
          net_worth: (Number(data.wallet) || 0) + (Number(data.bank) || 0),
        };
      }));
      rows.push(...batchRows.filter(Boolean));
    }

    rows.sort((a, b) => b.net_worth - a.net_worth);
    return rows;
  })();

  const cacheEntry = { createdAt: Date.now(), promise, rows: null };
  cache.set(guildId, cacheEntry);
  promise.then(rows => {
    if (cache.get(guildId)?.promise === promise) cacheEntry.rows = rows;
  }).catch(() => {});
  try {
    return await promise;
  } catch (error) {
    if (cache.get(guildId)?.promise === promise) cache.delete(guildId);
    throw error;
  }
}

export function getEconomyRank(client, guildId, userId) {
  const cached = cache.get(guildId);
  const now = Date.now();
  if (!cached || now - cached.createdAt >= CACHE_TTL_MS || !cached.rows) {
    getEconomyLeaderboard(client, guildId).catch(error => {
      console.warn('[ECONOMY] Background leaderboard refresh failed:', error?.message);
    });
  }
  const rows = cached?.rows;
  if (!Array.isArray(rows)) return 0;
  const index = rows.findIndex(row => String(row.userId) === String(userId));
  return index >= 0 ? index + 1 : 0;
}

export default getEconomyLeaderboard;
