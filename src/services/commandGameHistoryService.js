export async function recordCommandGame(client, interaction, game, bet, payout, result = {}) {
    try {
        const pool = client?.db?.db?.pool;
        if (!pool || !interaction?.user?.id || !interaction?.id) return false;
        const wager = Math.max(0, Math.trunc(Number(bet) || 0));
        const returned = Math.max(0, Math.trunc(Number(payout) || 0));
        const net = returned - wager;
        await pool.query(
            \`INSERT INTO bgames_command_game_history
                (id, user_id, guild_id, game, bet, payout, net, result, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,NOW())
             ON CONFLICT (id) DO NOTHING\`,
            [String(interaction.id), String(interaction.user.id), String(interaction.guildId || ''), String(game), wager, returned, net,
                JSON.stringify({ ...result, won: net > 0, outcome: net > 0 ? 'win' : net < 0 ? 'loss' : 'draw' })]
        );
        return true;
    } catch (error) {
        console.warn('[GAME_HISTORY] Could not save Discord command game:', game, error.message);
        return false;
    }
}
