// Buttons and forms that move bCash. A double click, or two staff members pressing at once, may only count once.
import { MessageFlags } from 'discord.js';

const PURCHASES = ['roleShop:buy:', 'roleShopColor:buy:', 'roleShopBoosterColor:buy:', 'clanShop:buy:', 'bankUpgrade:buy:', 'clan:create:step1', 'barracks_nickname_modal'];
const REVIEW = 'clan:review:';
const running = new Set();

/** What may only happen once at a time: a member's purchases, or the decision about one clan. */
function lockFor({ customId, user }) {
    if (typeof customId !== 'string') return null;
    if (customId.startsWith(REVIEW)) return customId.slice(customId.indexOf(':', REVIEW.length)); // the same for approve and reject
    return PURCHASES.some((prefix) => customId.startsWith(prefix)) ? `purchase:${user?.id}` : null;
}

/** Run `handle`, unless the same thing is already being handled. Everything that moves no bCash always runs. */
export async function oneAtATime(interaction, handle) {
    const lock = lockFor(interaction);
    if (!lock) return handle();
    if (running.has(lock)) {
        await interaction.reply({ content: '⏳ This is already being processed. Please wait a moment.', flags: MessageFlags.Ephemeral }).catch(() => {});
        return undefined;
    }
    running.add(lock);
    try { return await handle(); } finally { running.delete(lock); }
}
