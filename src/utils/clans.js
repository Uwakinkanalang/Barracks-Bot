// Loads and saves the clans of a server. All of them are stored in one list, which many commands, buttons and the web
// dashboard change. So only what changed since the list was loaded is saved, to the list as it is at that moment.
import { isDeepStrictEqual } from 'node:util';
import { createError, ErrorTypes } from './errorHandler.js';
import { logger } from './logger.js';

export const clansKey = (guildId) => `guild:${guildId}:clans`;
export const MAX_CLAN_CAPACITY = 200;
/** How many people fit in a clan, its leaders included. */
export const clanCapacity = (clan) => Math.min(MAX_CLAN_CAPACITY, Math.max(10, Number(clan?.maxMembers) || 10));

/** Every loaded list as it was at that moment. */
const loadedLists = new WeakMap();
const idOf = (clan) => String(clan?.id || clan?.roleId || clan?.name || '');
const listOf = (value) => (Array.isArray(value) ? value : []);
const byId = (list) => new Map(list.map((clan) => [idOf(clan), clan]));

/** Who leads a clan and whether it is approved. If two actions decide about this differently, the second has to look again. */
const DECISIONS = new Set(['leaderId', 'viceLeaderId', 'status']);

class ClanConflict extends Error {
    constructor(userMessage) {
        super(userMessage);
        this.name = 'ClanConflict';
    }
}
const changedMeanwhile = () => new ClanConflict('This clan was changed by someone else at the same moment, so nothing was saved. Please try again.');

/** Records with an ID of their own, such as applications, and the history of the clan bank. */
function mergeRecords(before, after, now, idKey) {
    const idOfRecord = (record) => (idKey && record?.[idKey] !== undefined ? String(record[idKey]) : JSON.stringify(record));
    const [was, is] = [before, after].map((list) => new Map(list.map((record) => [idOfRecord(record), record])));
    const kept = now.filter((record) => is.has(idOfRecord(record)) || !was.has(idOfRecord(record))).map((record) => {
        const id = idOfRecord(record);
        if (!is.has(id) || !was.has(id) || isDeepStrictEqual(is.get(id), was.get(id))) return record;
        if (!isDeepStrictEqual(was.get(id), record)) throw changedMeanwhile(); // for example accepted here and declined there
        return is.get(id);
    });
    const known = new Set(now.map(idOfRecord));
    return [...kept, ...after.filter((record) => !was.has(idOfRecord(record)) && !known.has(idOfRecord(record)))];
}

function mergeClan(before, after, now) {
    const merged = { ...now };
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        const [was, is, current] = [before[key], after[key], now[key]];
        if (isDeepStrictEqual(was, is)) continue;

        if (key === 'bankBalance') {
            const balance = [was, is, current].map((value) => Math.max(0, Number(value) || 0));
            merged[key] = balance[2] + balance[1] - balance[0];
            if (merged[key] < 0) throw changedMeanwhile();
        } else if (key === 'maxMembers') {
            merged[key] = Math.min(MAX_CLAN_CAPACITY, clanCapacity(now) + clanCapacity(after) - clanCapacity(before));
            if (clanCapacity(after) > clanCapacity(before) && merged[key] === clanCapacity(now)) throw new ClanConflict(`This clan already has room for ${MAX_CLAN_CAPACITY} members, the most a clan can have.`);
        } else if (key === 'memberIds') {
            const [had, has] = [was, is].map((ids) => new Set(listOf(ids).map(String)));
            merged[key] = [...new Set([...listOf(current).map(String).filter((id) => has.has(id) || !had.has(id)), ...[...has].filter((id) => !had.has(id))])];
        } else if (key === 'joinRequests' || key === 'bankTransactions') {
            merged[key] = mergeRecords(listOf(was), listOf(is), listOf(current), key === 'joinRequests' ? 'requestId' : null);
        } else {
            if (DECISIONS.has(key) && !isDeepStrictEqual(was, current) && !isDeepStrictEqual(is, current)) throw changedMeanwhile();
            if (is === undefined) delete merged[key]; else merged[key] = is;
        }
    }
    return merged;
}

/** Two people can pass the checks of a command at the same moment. This is where it is certain who was first. */
function checkNewMembers(clan, had, others) {
    const added = listOf(clan.memberIds).map(String).filter((id) => !had.has(id));
    if (!added.length) return;
    if (listOf(clan.memberIds).length + 2 > clanCapacity(clan)) throw new ClanConflict('The last place in this clan was just taken. Nothing was changed.');
    const taken = others.some((other) => other.status === 'approved' && [other.leaderId, other.viceLeaderId, ...listOf(other.memberIds)].map(String).some((id) => added.includes(id)));
    if (taken) throw new ClanConflict('This member just joined another clan. Nothing was changed.');
}

/** What the list becomes when the changes between `before` and `after` are applied to it as it is `now`. */
export function mergeClans(before, after, now) {
    const [was, is] = [byId(before), byId(after)], merged = [];
    for (const clan of now) {
        const id = idOf(clan);
        if (!is.has(id)) {
            if (!was.has(id)) merged.push(clan); // new since this list was loaded; otherwise it was removed here
        } else {
            merged.push(was.has(id) ? mergeClan(was.get(id), is.get(id), clan) : clan);
        }
    }
    const stored = byId(now);
    for (const [id, clan] of is) {
        if (stored.has(id)) continue;
        if (!was.has(id)) merged.push(clan);
        else if (!isDeepStrictEqual(was.get(id), clan)) throw new ClanConflict('This clan no longer exists. Nothing was changed.');
    }
    for (const clan of merged) {
        const had = new Set([stored.get(idOf(clan)), was.get(idOf(clan))].flatMap((old) => (old ? [old.leaderId, old.viceLeaderId, ...listOf(old.memberIds)] : [])).map(String));
        if (stored.has(idOf(clan))) checkNewMembers(clan, had, merged.filter((other) => other !== clan));
    }
    return merged;
}

/** Remember how a list was loaded. Only needed when the list to save is not the one from loadClans. */
export function trackClans(list, loadedAs = list) {
    loadedLists.set(list, structuredClone(loadedAs));
    return list;
}

/** The clans of a server. Change the list or the clans in it, then give the same list to saveClans. */
export async function loadClans(client, guildId) {
    return trackClans(listOf(await client.db.get(clansKey(guildId), [])));
}

/**
 * Save what changed in a list from loadClans. Changes that others made in between are kept, and the clans in `list` then
 * show what is stored. Throws, with a message for the member, when nothing was saved.
 */
export async function saveClans(client, guildId, list) {
    const before = loadedLists.get(list);
    if (!before) throw new Error('saveClans needs the list that loadClans returned');
    if (isDeepStrictEqual(before, list)) return;

    let saved;
    try {
        saved = await client.db.update(clansKey(guildId), (now) => mergeClans(before, list, listOf(now)));
    } catch (error) {
        const known = error instanceof ClanConflict;
        logger[known ? 'warn' : 'error'](`Clans of ${guildId} were not saved: ${error.message}`);
        throw createError(`Clans not saved: ${error.message}`, known ? ErrorTypes.VALIDATION : ErrorTypes.DATABASE, known ? error.message : 'The clan could not be saved, so nothing was changed. Please try again in a moment.', { guildId });
    }

    const stored = byId(saved);
    for (const clan of list) {
        const now = stored.get(idOf(clan));
        if (!now) continue;
        for (const key of Object.keys(clan)) if (!(key in now)) delete clan[key];
        Object.assign(clan, structuredClone(now));
    }
    trackClans(list);
}
