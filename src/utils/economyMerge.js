// Works out what a command changed in an account, and applies only that to the account as it is now.
//
// A command loads an account, changes it and saves it. In between, another command or a game may have changed the
// stored account. Saving the whole loaded copy would undo that, so only the difference is saved.
import { isDeepStrictEqual } from 'node:util';

/** Amounts: changes from both sides count. Item counts in the inventory work the same way. */
const AMOUNTS = new Set(['wallet', 'bank', 'xp', 'bankUpgradeCapacity']);
/** Copied from the leveling system each time an account is loaded, so the newest copy is always right. */
const COPIES = new Set(['level']);

export class AccountConflict extends Error {
    /** @param {'short' | 'changed'} reason `short`: there is not enough left. `changed`: something else did the same thing first. */
    constructor(reason, field) {
        super(`${field}: ${reason}`);
        this.name = 'AccountConflict';
        this.reason = reason;
        this.field = field;
    }
}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isAmountOrNothing = (value) => value === undefined || value === null || Number.isFinite(value);

function mergeAmount(before, after, now, field, takeWhatIsLeft) {
    const next = (now || 0) + ((after || 0) - (before || 0));
    if (next < 0) {
        if (takeWhatIsLeft) return 0;
        throw new AccountConflict('short', field);
    }
    if (!Number.isSafeInteger(Math.trunc(next))) throw new AccountConflict('changed', field);
    return next;
}

/**
 * @param {object} before  The account as the command loaded it.
 * @param {object} after   The same account after the command changed it.
 * @param {object} now     The account as it is stored at this moment.
 * @param {object} [options]
 * @param {boolean} [options.takeWhatIsLeft]  For fines: take the wallet to zero instead of refusing.
 * @returns {object} The account to store.
 * @throws {AccountConflict} When the change no longer fits. Nothing may be stored then.
 */
export function mergeAccount(before, after, now, { takeWhatIsLeft = false } = {}, path = '') {
    const merged = { ...now };
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        const [was, is, current] = [before[key], after[key], now[key]], field = path + key;
        if (isDeepStrictEqual(was, is)) continue;

        if (path === '' && COPIES.has(key)) { merged[key] = is; continue; }

        const counts = path === '' ? AMOUNTS.has(key) : path === 'inventory.';
        if (counts && [was, is, current].every(isAmountOrNothing)) {
            merged[key] = mergeAmount(was, is, current, field, takeWhatIsLeft && path === '');
            if (is === undefined && merged[key] === 0) delete merged[key];
            continue;
        }

        if (isObject(is) && [was, current].every((value) => value === undefined || value === null || isObject(value))) {
            merged[key] = mergeAccount(was || {}, is, current || {}, {}, `${field}.`);
            continue;
        }

        // A time, a claim or a setting. If it changed on both sides, the same thing ran twice, and once is enough.
        if (!isDeepStrictEqual(was, current)) throw new AccountConflict('changed', field);
        if (is === undefined) delete merged[key]; else merged[key] = is;
    }
    return merged;
}
