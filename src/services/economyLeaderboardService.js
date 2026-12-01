import { getEconomyPrefix } from '../utils/database.js';

const CACHE_TTL_MS = 30000;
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

  cache.set(guildId, { createdAt: Date.now(), promise });
  try {
    return await promise;
  } catch (error) {
    if (cache.get(guildId)?.promise === promise) cache.delete(guildId);
    throw error;
  }
}

export async function getEconomyRank(client, guildId, userId) {
  const rows = await getEconomyLeaderboard(client, guildId);
  const index = rows.findIndex(row => String(row.userId) === String(userId));
  return index >= 0 ? index + 1 : 0;
}

export default getEconomyLeaderboard;
