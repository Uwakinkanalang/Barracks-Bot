// economy.js

import { getColor, getEconomyKey as getEconomyStorageKey } from './database.js';
import { BotConfig } from '../config/bot.js';
import { normalizeEconomyData } from './schemas.js';
import { logger } from './logger.js';
import { validateDiscordId, validateNumber } from './validation.js';
import { DEFAULT_ECONOMY_DATA } from './constants.js';
import { createError, ErrorTypes, wrapServiceBoundary } from './errorHandler.js';
import { getUserLevelKey } from './database/keys.js';
import { AccountConflict, mergeAccount } from './economyMerge.js';

/** Every loaded account as it was at that moment, so that saving it can tell what a command changed. */
const loadedAccounts = new WeakMap();
const remember = (account, isNew = false) => {
    loadedAccounts.set(account, { before: structuredClone(account), isNew });
    return account;
};

const ECONOMY_CONFIG = BotConfig.economy || {};
const BASE_BANK_CAPACITY = ECONOMY_CONFIG.baseBankCapacity || 10000;
const BANK_CAPACITY_PER_LEVEL = ECONOMY_CONFIG.bankCapacityPerLevel || 5000;
const DAILY_AMOUNT = ECONOMY_CONFIG.dailyAmount || 100;
const WORK_MIN = ECONOMY_CONFIG.workMin || 10;
const WORK_MAX = ECONOMY_CONFIG.workMax || 100;
const COOLDOWNS = ECONOMY_CONFIG.cooldowns || {
daily: 24 * 60 * 60 * 1000,
work: 60 * 60 * 1000,
crime: 2 * 60 * 60 * 1000,
rob: 4 * 60 * 60 * 1000,
};

export function getEconomyKey(guildId, userId) {
    const validGuildId = validateDiscordId(guildId, 'guildId');
    const validUserId = validateDiscordId(userId, 'userId');
    
    if (!validGuildId || !validUserId) {
        throw new Error('Invalid guild ID or user ID');
    }
    
    return getEconomyStorageKey(validGuildId, validUserId);
}

export function getMaxBankCapacity(userData) {
    if (!userData) return BASE_BANK_CAPACITY;

    // Barracks rank capacity is based on the member's current leveling rank.
    // The leveling system awards the matching role at these same thresholds.
    const rankBankCapacities = ECONOMY_CONFIG.rankBankCapacities || {};
    const memberLevel = Math.max(0, Number(userData.level) || 0);
    const eligibleRanks = Object.keys(rankBankCapacities)
        .map(Number)
        .filter((level) => Number.isFinite(level) && level <= memberLevel)
        .sort((a, b) => b - a);
    const rankCapacity = eligibleRanks.length > 0
        ? Number(rankBankCapacities[eligibleRanks[0]])
        : BASE_BANK_CAPACITY;

    const bankLevel = userData.bankLevel || 0;
    const purchasedCapacity = Math.max(0, Number(userData.bankUpgradeCapacity) || 0);
    let capacity = Number.isFinite(rankCapacity) && rankCapacity > 0
        ? rankCapacity + (bankLevel * BANK_CAPACITY_PER_LEVEL) + purchasedCapacity
        : BASE_BANK_CAPACITY + (bankLevel * BANK_CAPACITY_PER_LEVEL) + purchasedCapacity;

    const upgrades = userData.upgrades || {};
    const inventory = userData.inventory || {};

    if (upgrades['bank_upgrade_1']) {
        capacity = Math.floor(capacity * 1.5);
    }

    const bankNotes = inventory['bank_note'] || 0;
    capacity += (bankNotes * 10000);

    const configuredMax = Number(ECONOMY_CONFIG.maxBankCapacity);
    if (Number.isFinite(configuredMax) && configuredMax > 0) {
        capacity = Math.min(capacity, configuredMax);
    }
    
    return capacity;
}

export function formatCurrency(amount) {
    const currencyName = ECONOMY_CONFIG.currency?.name || 'coins';
    return `${amount.toLocaleString()} ${currencyName}`;
}

export async function getEconomyData(client, guildId, userId) {
    try {
        if (!client.db || typeof client.db.get !== 'function') {
            throw new Error('Database not available');
        }

        const key = getEconomyKey(guildId, userId);
        const levelKey = getUserLevelKey(guildId, userId);
        // These reads are independent; fetch them together to avoid adding a
        // second database round-trip to every wallet operation.
        let [data, levelingData] = await Promise.all([
            client.db.get(key, null),
            client.db.get(levelKey, null),
        ]);

        // Migrate and combine this user's old guild-scoped accounts on first access.
        if (!data && typeof client.db.list === 'function') {
            const keys = await client.db.list('guild:');
            const legacyKeys = (Array.isArray(keys) ? keys : Object.keys(keys || {}))
                .filter((legacyKey) => /^guild:[^:]+:economy:\d+$/.test(legacyKey) &&
                    legacyKey.endsWith(`:${userId}`));

            if (legacyKeys.length > 0) {
                const legacyAccounts = await Promise.all(
                    legacyKeys.map(async (legacyKey) => client.db.get(legacyKey, null)),
                );
                const validAccounts = legacyAccounts.filter(
                    (account) => account && typeof account === 'object' && !Array.isArray(account),
                );

                if (validAccounts.length > 0) {
                    const merged = { ...DEFAULT_ECONOMY_DATA, ...validAccounts[0] };
                    merged.wallet = validAccounts.reduce((sum, account) => sum + (Number(account.wallet) || 0), 0);
                    merged.bank = validAccounts.reduce((sum, account) => sum + (Number(account.bank) || 0), 0);
                    merged.level = Math.max(...validAccounts.map((account) => Number(account.level) || 1));
                    merged.bankLevel = Math.max(...validAccounts.map((account) => Number(account.bankLevel) || 0));
                    merged.xp = Math.max(...validAccounts.map((account) => Number(account.xp) || 0));
                    merged.inventory = {};
                    merged.cooldowns = {};

                    for (const account of validAccounts) {
                        for (const [item, value] of Object.entries(account.inventory || {})) {
                            if (item === 'roleRewardClaims' && value && typeof value === 'object') {
                                merged.inventory.roleRewardClaims = {
                                    ...(merged.inventory.roleRewardClaims || {}),
                                    ...value,
                                };
                            } else if (typeof value === 'number') {
                                merged.inventory[item] = (merged.inventory[item] || 0) + value;
                            } else if (merged.inventory[item] === undefined) {
                                merged.inventory[item] = value;
                            }
                        }
                        for (const [cooldown, timestamp] of Object.entries(account.cooldowns || {})) {
                            merged.cooldowns[cooldown] = Math.max(merged.cooldowns[cooldown] || 0, Number(timestamp) || 0);
                        }
                        for (const field of ['lastDaily', 'lastWeekly', 'lastWork', 'lastCrime', 'lastRob', 'lastDeposit', 'lastWithdraw']) {
                            merged[field] = Math.max(Number(merged[field]) || 0, Number(account[field]) || 0);
                        }
                    }

                    data = normalizeEconomyData(merged, DEFAULT_ECONOMY_DATA);
                    // Never over an account that is there after all, for example because reading it just failed.
                    data = await client.db.update(key, (current) => current ?? data);
                    logger.info(`[ECONOMY_GLOBAL] Migrated ${legacyKeys.length} guild account(s) for user ${userId} into the shared account.`);
                }
            }
        }

        const defaults = {
            ...DEFAULT_ECONOMY_DATA,
            wallet: ECONOMY_CONFIG.startingBalance ?? DEFAULT_ECONOMY_DATA.wallet,
        };

        const normalized = remember(normalizeEconomyData(data || {}, defaults), !data);

        // Leveling data is stored separately from economy data. Use the
        // leveling system's authoritative level so rank-based bank limits
        // match the member's actual Barracks level roles.
        if (levelingData && Number.isFinite(Number(levelingData.level))) {
            normalized.level = Math.max(0, Number(levelingData.level));
        }

        return normalized;
    } catch (error) {
        logger.error(`Error getting economy data for user ${userId}`, error);
        return remember(normalizeEconomyData({}, DEFAULT_ECONOMY_DATA), true);
    }
}

/**
 * Save what changed in an account since getEconomyData loaded it. Changes that others made in between are kept.
 * Afterwards `data` holds the account as it is stored, so it shows the real balance.
 */
async function saveChanges(client, guildId, userId, data, options) {
    if (!client.db || typeof client.db.update !== 'function') {
        throw new Error('Database not available');
    }

    const loaded = loadedAccounts.get(data);
    const saved = await client.db.update(getEconomyKey(guildId, userId), (stored) => {
        if (!loaded) return normalizeEconomyData(data, DEFAULT_ECONOMY_DATA); // not from getEconomyData: store it as it is
        // Without a stored account, a new member starts from the starting balance and a wiped one from nothing.
        const now = stored ? normalizeEconomyData(stored, DEFAULT_ECONOMY_DATA) : loaded.isNew ? loaded.before : normalizeEconomyData({}, DEFAULT_ECONOMY_DATA);
        return normalizeEconomyData(mergeAccount(loaded.before, data, now, options), DEFAULT_ECONOMY_DATA);
    });

    for (const key of Object.keys(data)) delete data[key];
    Object.assign(data, structuredClone(saved));
    remember(data);
}

/**
 * Save an account.
 *
 * @param {object} data  The account that getEconomyData returned, with the changes made to it.
 * @param {object} [options]
 * @param {boolean} [options.takeWhatIsLeft]  For fines: take the wallet to zero when there is not enough left.
 * @returns {Promise<boolean>} False when nothing was saved. Check it, or use saveEconomyData, before giving anything away.
 */
export async function setEconomyData(client, guildId, userId, data, options) {
    try {
        await saveChanges(client, guildId, userId, data, options);
        return true;
    } catch (error) {
        if (error instanceof AccountConflict) logger.warn(`[ECONOMY] Did not save the account of ${userId} (${error.message})`);
        else logger.error(`Error saving economy data for user ${userId}`, error);
        return false;
    }
}

const NOT_SAVED = {
    short: 'Your balance changed at the same moment and there is not enough left. Nothing was charged.',
    changed: 'Your account was changed by something else at the same moment, so nothing was saved. Please check your balance and try again.',
    failed: 'Your account could not be saved, so nothing was changed. Please try again in a moment.',
};

/** Save an account, or stop the command and tell the member why it could not be saved. Takes the same as setEconomyData. */
export async function saveEconomyData(client, guildId, userId, data, options) {
    try {
        await saveChanges(client, guildId, userId, data, options);
    } catch (error) {
        const reason = error instanceof AccountConflict ? error.reason : 'failed';
        if (reason === 'failed') logger.error(`Error saving economy data for user ${userId}`, error);
        throw createError(
            `Economy account not saved: ${error.message}`,
            reason === 'failed' ? ErrorTypes.DATABASE : ErrorTypes.VALIDATION,
            NOT_SAVED[reason],
            { userId, guildId },
        );
    }
}

export async function updateBalance(client, guildId, userId, options = {}) {
    const data = await getEconomyData(client, guildId, userId);
    
    if (options.wallet !== undefined) {
        data.wallet = Math.max(0, (data.wallet || 0) + options.wallet);
    }
    
    if (options.bank !== undefined) {
        const maxBank = getMaxBankCapacity(data);
        data.bank = Math.min(Math.max(0, (data.bank || 0) + options.bank), maxBank);
    }
    
    if (options.xp !== undefined) {
        data.xp = Math.max(0, (data.xp || 0) + options.xp);
        
        const xpNeeded = Math.floor(5 * Math.pow(data.level || 1, 2) + 50 * (data.level || 1) + 100);
        if (data.xp >= xpNeeded) {
            data.xp -= xpNeeded;
            data.level = (data.level || 1) + 1;
            data.leveledUp = true;
        }
    }
    
    // The balances above already stop at zero, so this may too.
    await saveEconomyData(client, guildId, userId, data, { takeWhatIsLeft: true });
    return data;
}

export function checkCooldown(userData, action) {
    const cooldownTime = COOLDOWNS[action] || 0;
    const lastUsed = userData[`last${action.charAt(0).toUpperCase() + action.slice(1)}`] || 0;
    const now = Date.now();
    const remaining = Math.max(0, (lastUsed + cooldownTime) - now);
    
    return {
        onCooldown: remaining > 0,
        remaining,
        formatted: formatCooldown(remaining)
    };
}

function formatCooldown(ms) {
    if (ms < 1000) return 'now';
    
    const seconds = Math.floor(ms / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);
    
    if (days > 0) return `${days}d ${hours % 24}h`;
    if (hours > 0) return `${hours}h ${minutes % 60}m`;
    if (minutes > 0) return `${minutes}m ${seconds % 60}s`;
    return `${seconds}s`;
}

export function getWorkReward() {
    const amount = Math.floor(Math.random() * (WORK_MAX - WORK_MIN + 1)) + WORK_MIN;
    const jobs = [
        'worked at a fast food restaurant',
        'worked as a programmer',
        'worked as a construction worker',
        'worked as a doctor',
        'worked as a streamer',
        'worked as a YouTuber',
        'worked as a teacher',
        'worked as a cashier',
        'worked as a delivery driver',
        'worked as a freelancer'
    ];
    
    const job = jobs[Math.floor(Math.random() * jobs.length)];
    
    return {
        amount,
        job,
        message: `You ${job} and earned ${formatCurrency(amount)}!`
    };
}

export function getCrimeOutcome() {
    const outcomes = [
        {
            success: true,
            amount: Math.floor(Math.random() * 200) + 50,
            message: 'You successfully robbed a bank and got away with {amount}!' 
        },
        {
            success: true,
            amount: Math.floor(Math.random() * 100) + 20,
            message: 'You pickpocketed someone and stole {amount}!' 
        },
        {
            success: true,
            amount: Math.floor(Math.random() * 150) + 30,
            message: 'You hacked into a bank account and transferred {amount} to yourself!' 
        },
        {
            success: false,
            fine: Math.floor(Math.random() * 100) + 50,
            message: 'You got caught and had to pay a fine of {fine}!' 
        },
        {
            success: false,
            fine: Math.floor(Math.random() * 150) + 50,
            message: 'The police caught you! You paid {fine} to get out of jail.' 
        },
        {
            success: false,
            fine: 0,
            message: 'Your attempt failed, but you managed to escape!' 
        }
    ];
    
    return outcomes[Math.floor(Math.random() * outcomes.length)];
}

export function getRobOutcome(targetBalance) {
    if (targetBalance <= 0) {
        return {
            success: false,
            amount: 0,
            message: 'The target has no money to steal!'
        };
    }
    
const success = Math.random() > 0.4;
    
    if (success) {
        const amount = Math.min(
Math.floor(Math.random() * (targetBalance * 0.3)) + 1,
            targetBalance
        );
        
        return {
            success: true,
            amount,
            message: `You successfully robbed them and got away with {amount}!`
        };
    } else {
        const fine = Math.floor(Math.random() * 200) + 100;
        
        return {
            success: false,
            amount: 0,
            fine,
            message: `You got caught! You had to pay a fine of {fine}.`
        };
    }
}

export function formatShopItem(item, index) {
    return `**${index + 1}.** ${item.emoji} **${item.name}** - ${formatCurrency(item.price)}\n${item.description}\n`;
}

export const addMoney = wrapServiceBoundary(async function addMoney(client, guildId, userId, amount, type = 'wallet') {
    const validAmount = validateNumber(amount, 'amount');
    if (validAmount === null || validAmount <= 0) {
        throw createError(
            'Invalid amount',
            ErrorTypes.VALIDATION,
            'Amount must be a positive number.',
            { guildId, userId, amount, operation: 'addMoney' }
        );
    }

    if (type !== 'wallet' && type !== 'bank') {
        throw createError(
            'Invalid money type',
            ErrorTypes.VALIDATION,
            'Type must be "wallet" or "bank".',
            { guildId, userId, type, operation: 'addMoney' }
        );
    }

    const userData = await getEconomyData(client, guildId, userId);

    if (type === 'bank') {
        const maxBank = getMaxBankCapacity(userData);
        if ((userData.bank || 0) + validAmount > maxBank) {
            throw createError(
                'Bank capacity exceeded',
                ErrorTypes.VALIDATION,
                `Bank capacity exceeded. Current: ${userData.bank || 0}, Max: ${maxBank}.`,
                { guildId, userId, current: userData.bank || 0, max: maxBank, operation: 'addMoney' }
            );
        }
        userData.bank = (userData.bank || 0) + validAmount;
    } else {
        userData.wallet = (userData.wallet || 0) + validAmount;
    }

    await saveEconomyData(client, guildId, userId, userData);

    return {
        newBalance: type === 'bank' ? userData.bank : userData.wallet,
        ...(type === 'bank' ? { maxBank: getMaxBankCapacity(userData) } : {}),
    };
}, {
    service: 'economy',
    operation: 'addMoney',
    userMessage: 'Failed to add money. Please try again.',
});

export const removeMoney = wrapServiceBoundary(async function removeMoney(client, guildId, userId, amount, type = 'wallet') {
    const validAmount = validateNumber(amount, 'amount');
    if (validAmount === null || validAmount <= 0) {
        throw createError(
            'Invalid amount',
            ErrorTypes.VALIDATION,
            'Amount must be a positive number.',
            { guildId, userId, amount, operation: 'removeMoney' }
        );
    }

    if (type !== 'wallet' && type !== 'bank') {
        throw createError(
            'Invalid money type',
            ErrorTypes.VALIDATION,
            'Type must be "wallet" or "bank".',
            { guildId, userId, type, operation: 'removeMoney' }
        );
    }

    const userData = await getEconomyData(client, guildId, userId);

    if (type === 'bank') {
        if ((userData.bank || 0) < validAmount) {
            throw createError(
                'Insufficient bank funds',
                ErrorTypes.VALIDATION,
                `Insufficient funds in bank. You have ${userData.bank || 0}, need ${validAmount}.`,
                { guildId, userId, current: userData.bank || 0, required: validAmount, operation: 'removeMoney' }
            );
        }
        userData.bank = (userData.bank || 0) - validAmount;
    } else {
        if ((userData.wallet || 0) < validAmount) {
            throw createError(
                'Insufficient wallet funds',
                ErrorTypes.VALIDATION,
                `Insufficient funds in wallet. You have ${userData.wallet || 0}, need ${validAmount}.`,
                { guildId, userId, current: userData.wallet || 0, required: validAmount, operation: 'removeMoney' }
            );
        }
        userData.wallet = (userData.wallet || 0) - validAmount;
    }

    await saveEconomyData(client, guildId, userId, userData);

    return {
        newBalance: type === 'bank' ? userData.bank : userData.wallet,
    };
}, {
    service: 'economy',
    operation: 'removeMoney',
    userMessage: 'Failed to remove money. Please try again.',
});

export function getShopInventory() {
    return [
        {
            id: 'fishing_rod',
            name: 'Fishing Rod',
            emoji: '🎣',
            price: 500,
            description: 'Catch fish to sell for profit!',
            type: 'tool'
        },
        {
            id: 'hunting_rifle',
            name: 'Hunting Rifle',
            emoji: '🔫',
            price: 1000,
            description: 'Hunt animals for meat and fur!',
            type: 'tool'
        },
        {
            id: 'laptop',
            name: 'Laptop',
            emoji: '💻',
            price: 2000,
            description: 'Work as a programmer for higher pay!',
            type: 'tool',
            workMultiplier: 1.5
        },
        {
            id: 'bank_loan',
            name: 'Bank Loan',
            emoji: '🏦',
            price: 5000,
            description: 'Increases your bank capacity by 50,000!',
            type: 'upgrade',
            effect: 'bank_capacity',
            value: 50000
        },
        {
            id: 'lottery_ticket',
            name: 'Lottery Ticket',
            emoji: '🎫',
            price: 100,
            description: 'A chance to win big!',
            type: 'consumable',
            use: 'gamble'
        }
    ];
}