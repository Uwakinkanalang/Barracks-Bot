// Rolls and pays out every bCash bet made outside Discord: on B-Games and on the arcade machines in Barracks: Grand City.
// Both use this one handler, so the odds, the limits, the mine rounds and the history are the same everywhere.
import { randomInt as cryptoRandomInt } from 'node:crypto';

/** Kept by request and by round, so asking twice never bets twice. */
export const WAGER_TABLES = [
  `CREATE TABLE IF NOT EXISTS bgames_wager_transactions (request_id VARCHAR(128) PRIMARY KEY, user_id VARCHAR(20) NOT NULL, game VARCHAR(20) NOT NULL, response JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS bgames_mine_rounds (id VARCHAR(64) PRIMARY KEY, user_id VARCHAR(20) NOT NULL, bet BIGINT NOT NULL CHECK (bet > 0), mines JSONB NOT NULL, revealed JSONB NOT NULL DEFAULT '[]'::jsonb, status VARCHAR(16) NOT NULL DEFAULT 'active', payout BIGINT NOT NULL DEFAULT 0, expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
  `CREATE INDEX IF NOT EXISTS idx_bgames_mine_rounds_user_status ON bgames_mine_rounds (user_id, status, created_at DESC)`,
];

/**
 * Whoever calls the returned handler has to check first that the request comes from one of our own servers.
 * @param {object} bot
 * @param {object} bot.discord             The Discord client.
 * @param {() => object} bot.database      The bot's PostgreSQL pool.
 * @param {() => string} bot.guild         The Barracks server, or null while it is not available.
 * @param {(guildId: string, userId: string) => Promise<object>} bot.account  Loads a member's economy account.
 * @param {Promise<boolean>} bot.ready     Whether the tables are there.
 * @param {{ error: Function }} bot.logger
 */
export function createWagerHandler({ discord, database, guild, account: load, ready, logger }) {
  return async (req, res) => {
    if (!await ready) return res.status(503).json({ error: 'Barracks wager database unavailable' });
    const guildId = guild();
    const userId = String(req.body?.userId || '');
    const game = String(req.body?.game || '');
    const action = String(req.body?.action || 'play');
    const requestId = String(req.body?.requestId || '');
    const bet = Number(req.body?.bet);
    const choice = String(req.body?.choice || '');
    const tile = Number(req.body?.tile);
    const firstTile = Number(req.body?.firstTile);
    const roundId = String(req.body?.roundId || '');
    if (!guildId) return res.status(503).json({ error: 'Barracks guild is not configured' });
    if (!/^\d{17,20}$/.test(userId)) return res.status(400).json({ error: 'Invalid Discord user ID' });
    if (!/^[A-Za-z0-9:_-]{8,128}$/.test(requestId)) return res.status(400).json({ error: 'Invalid request ID' });
    if (!['bmine','bslot','bcoinflip','broulette','btalpak'].includes(game)) return res.status(400).json({ error: 'Unknown cash game' });
    if (!['play','start','pick','cashout','status'].includes(action)) return res.status(400).json({ error: 'Invalid game action' });
    if (['play','start'].includes(action) && (!Number.isSafeInteger(bet) || bet < (game === 'broulette' ? 1000 : 100) || bet > 250000)) return res.status(400).json({ error: 'Bet is outside the allowed range.' });
    if (game === 'bcoinflip' && action === 'play' && !['heads','tails'].includes(choice)) return res.status(400).json({ error: 'Choose heads or tails.' });
    if (game === 'btalpak' && action === 'play' && !['Meron','Wala'].includes(choice)) return res.status(400).json({ error: 'Choose Meron or Wala.' });
    if (game === 'broulette' && action === 'play') {
      const type = String(req.body?.betType || '');
      if (!['red','black','even','odd','number'].includes(type)) return res.status(400).json({ error: 'Invalid roulette bet.' });
      if (type === 'number' && (!Number.isInteger(Number(req.body?.number)) || Number(req.body.number) < 0 || Number(req.body.number) > 36)) return res.status(400).json({ error: 'Choose a number from 0 to 36.' });
    }
    if (game === 'bmine' && action === 'pick' && (!Number.isInteger(tile) || tile < 0 || tile > 8 || !roundId)) return res.status(400).json({ error: 'Invalid mine tile.' });
    if (game === 'bmine' && action === 'start' && req.body?.firstTile !== undefined && (!Number.isInteger(firstTile) || firstTile < 0 || firstTile > 8)) return res.status(400).json({ error: 'Invalid first mine tile.' });
    if (game === 'bmine' && ['pick','cashout','status'].includes(action) && !roundId) return res.status(400).json({ error: 'Missing mine round.' });

    // An active B-Mine round was already membership-checked when it started.
    // Keep each tile action on the database path; do not call Discord REST or
    // reload the economy cache for every click.
    const continuingMine = game === 'bmine' && ['pick','cashout','status'].includes(action);
    let account = {};
    if (!continuingMine) {
      const guild = discord.guilds.cache.get(guildId);
      if (!guild) return res.status(503).json({ error: 'Barracks guild is unavailable' });
      let member = guild.members.cache.get(userId);
      if (!member) {
        try { member = await guild.members.fetch(userId); }
        catch { return res.status(403).json({ error: 'Barracks members only' }); }
      }
      if (!member || member.user.bot) return res.status(403).json({ error: 'Barracks members only' });
      account = await load(guildId, userId);
      if (!Number.isSafeInteger(Number(account?.wallet)) || Number(account.wallet) < 0) return res.status(503).json({ error: 'Could not load your Barracks wallet.' });
    }

    const pool = database();
    const mineMultiplier = (count) => {
      let chance = 1;
      for (let i = 0; i < count; i++) chance *= (6 - i) / (9 - i);
      return 0.97 / chance;
    };

    // Fast path for ordinary B-Mine tile checks: safe picks and mine hits do
    // not change bCash, so avoid locking/reading economy and temp_data rows.
    // Cashouts, expiry refunds, and the final safe tile use the full settlement path.
    if (game === 'bmine' && action === 'pick') {
      const fastClient = await pool.connect();
      let continueWithSettlement = false;
      try {
        await fastClient.query('BEGIN');
        const priorPick = await fastClient.query(
          'SELECT user_id,game,response FROM bgames_wager_transactions WHERE request_id=$1',
          [requestId]
        );
        if (priorPick.rows.length) {
          const saved = priorPick.rows[0];
          if (saved.user_id !== userId || saved.game !== game) {
            await fastClient.query('ROLLBACK');
            return res.status(409).json({ error: 'Request ID already used.' });
          }
          await fastClient.query('COMMIT');
          return res.json({ ...saved.response, duplicate: true });
        }
        const foundPick = await fastClient.query(
          'SELECT id,bet,mines,revealed,status,payout,expires_at FROM bgames_mine_rounds WHERE id=$1 AND user_id=$2 FOR UPDATE',
          [roundId, userId]
        );
        if (!foundPick.rows.length) {
          await fastClient.query('ROLLBACK');
          return res.status(404).json({ error: 'Mine round not found.' });
        }
        const pickRound = foundPick.rows[0];
        const revealed = Array.isArray(pickRound.revealed) ? pickRound.revealed : [];
        if (pickRound.status !== 'active') {
          await fastClient.query('ROLLBACK');
          return res.status(409).json({ error: 'This B-Mine round has already ended.' });
        }
        if (new Date(pickRound.expires_at).getTime() <= Date.now() || (!Array.isArray(pickRound.mines) ? [] : pickRound.mines).includes(tile) === false && revealed.length >= 5) {
          await fastClient.query('ROLLBACK');
          continueWithSettlement = true;
        } else if (revealed.includes(tile)) {
          await fastClient.query('ROLLBACK');
          return res.status(409).json({ error: 'That tile was already opened.' });
        } else {
          const mines = Array.isArray(pickRound.mines) ? pickRound.mines : [];
          const hitMine = mines.includes(tile);
          const nextRevealed = hitMine ? revealed : [...revealed, tile];
          const nextStatus = hitMine ? 'lost' : 'active';
          const outcome = hitMine ? 'mine' : 'safe';
          await fastClient.query(
            'UPDATE bgames_mine_rounds SET revealed=$2::jsonb,status=$3,payout=0,updated_at=NOW() WHERE id=$1',
            [roundId, JSON.stringify(nextRevealed), nextStatus]
          );
          const fastResponse = {
            success: true, game, action,
            round: {
              id: roundId, bet: Number(pickRound.bet), revealed: nextRevealed,
              status: nextStatus, payout: 0,
              multiplier: nextRevealed.length ? mineMultiplier(nextRevealed.length) : 0,
              outcome, mines: hitMine ? mines : undefined
            }
          };
          await fastClient.query(
            'INSERT INTO bgames_wager_transactions (request_id,user_id,game,response) VALUES ($1,$2,$3,$4::jsonb)',
            [requestId, userId, game, JSON.stringify(fastResponse)]
          );
          await fastClient.query('COMMIT');
          return res.json(fastResponse);
        }
      } catch (fastError) {
        await fastClient.query('ROLLBACK').catch(() => {});
        logger.error('[BGAMES] Fast B-Mine tile check failed:', fastError.message);
        return res.status(500).json({ error: 'Tile check failed. Please try again.' });
      } finally {
        fastClient.release();
      }
      if (!continueWithSettlement) return;
    }

    // Acquire the settlement connection only after the B-Mine fast path.
    // Ordinary tile checks now use exactly one pooled connection instead of
    // reserving an unused connection while acquiring the fast-path client.
    const client = await pool.connect();

    const slots = () => {
      const roll = cryptoRandomInt(10000);
      const wins = [
        { cutoff:2000, symbols:['🍆','🍆','🍆'], multiplier:1, name:'Eggplant Triple' },
        { cutoff:4000, symbols:['❤️','❤️','❤️'], multiplier:2, name:'Heart Triple' },
        { cutoff:4500, symbols:['🍒','🍒','🍒'], multiplier:3, name:'Cherry Triple' },
        { cutoff:4750, symbols:['💵','💵','💵'], multiplier:4, name:'Barracks Cash Triple' },
        { cutoff:4850, symbols:['🪖','🪖','🪖'], multiplier:10, name:'Soldier Jackpot' }
      ];
      const win = wins.find(item => roll < item.cutoff);
      if (win) return { ...win, win:true };
      const poolSymbols = ['🍆','❤️','🍒','💵','🪖'];
      let symbols;
      do { symbols = Array.from({length:3}, () => poolSymbols[cryptoRandomInt(poolSymbols.length)]); }
      while (symbols[0] === symbols[1] && symbols[1] === symbols[2]);
      return { symbols, multiplier:0, name:'No match', win:false };
    };

    try {
      await client.query('BEGIN');
      if (!continuingMine) {
        await client.query('INSERT INTO guilds (id, created_at) VALUES ($1, NOW()) ON CONFLICT (id) DO NOTHING', [guildId]);
        await client.query('INSERT INTO users (id, created_at) VALUES ($1, NOW()) ON CONFLICT (id) DO NOTHING', [userId]);
        await client.query(
          'INSERT INTO economy (guild_id,user_id,balance,bank,data,updated_at) VALUES ($1,$2,$3,$4,$5::jsonb,NOW()) ON CONFLICT (guild_id,user_id) DO NOTHING',
          [guildId,userId,Number(account.wallet),Math.floor(Number(account.bank)||0),JSON.stringify(account)]
        );
      }
      const economyRow = await client.query('SELECT data,balance FROM economy WHERE guild_id=$1 AND user_id=$2 FOR UPDATE',[guildId,userId]);
      const key = 'global:economy:' + userId;
      if (!continuingMine) {
        await client.query('INSERT INTO temp_data (key,value,expires_at) VALUES ($1,$2::jsonb,NULL) ON CONFLICT (key) DO NOTHING',[key,JSON.stringify(account)]);
      }
      const storedRow = await client.query('SELECT value FROM temp_data WHERE key=$1 FOR UPDATE',[key]);
      const stored = storedRow.rows[0]?.value || economyRow.rows[0]?.data || account;
      const wallet = Number(stored?.wallet ?? economyRow.rows[0]?.balance);
      if (!Number.isSafeInteger(wallet) || wallet < 0) throw new Error('Invalid wallet balance');

      if (action === 'status') {
        const found = await client.query('SELECT id,bet,revealed,status,payout,expires_at FROM bgames_mine_rounds WHERE id=$1 AND user_id=$2 FOR UPDATE',[roundId,userId]);
        if (!found.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({error:'Mine round not found.'}); }
        const row = found.rows[0];
        await client.query('COMMIT');
        return res.json({success:true,wallet,round:{id:row.id,bet:Number(row.bet),revealed:row.revealed,status:row.status,payout:Number(row.payout),expiresAt:row.expires_at}});
      }

      const prior = await client.query('SELECT user_id,game,response FROM bgames_wager_transactions WHERE request_id=$1',[requestId]);
      if (prior.rows.length) {
        const row = prior.rows[0];
        if (row.user_id !== userId || row.game !== game) { await client.query('ROLLBACK'); return res.status(409).json({error:'Request ID already used.'}); }
        await client.query('COMMIT');
        return res.json({...row.response,duplicate:true});
      }

      let walletAfter = wallet;
      let response;
      if (game === 'bmine' && action === 'start') {
        const expiredRounds = await client.query("SELECT id,bet,revealed FROM bgames_mine_rounds WHERE user_id=$1 AND status='active' AND expires_at<=NOW() FOR UPDATE",[userId]);
        for (const expired of expiredRounds.rows) {
          const safeCount = Array.isArray(expired.revealed) ? expired.revealed.length : 0;
          const expiredPayout = safeCount ? Math.floor(Number(expired.bet) * mineMultiplier(safeCount)) : Number(expired.bet);
          walletAfter += expiredPayout;
          await client.query("UPDATE bgames_mine_rounds SET status='expired',payout=$2,updated_at=NOW() WHERE id=$1",[expired.id,expiredPayout]);
        }
        if (bet > walletAfter) { await client.query('ROLLBACK'); return res.status(409).json({error:'Insufficient bCash.',wallet:walletAfter}); }
        const active = await client.query("SELECT id,bet,revealed,expires_at FROM bgames_mine_rounds WHERE user_id=$1 AND status='active' AND expires_at>NOW() ORDER BY created_at DESC LIMIT 1 FOR UPDATE",[userId]);
        if (active.rows.length) {
          const savedRound = active.rows[0];
          const savedRevealed = Array.isArray(savedRound.revealed) ? savedRound.revealed : [];
          await client.query('COMMIT');
          return res.json({success:true,game,action,wallet:walletAfter,requiresPick:true,round:{id:savedRound.id,bet:Number(savedRound.bet),revealed:savedRevealed,status:'active',payout:0,multiplier:savedRevealed.length?mineMultiplier(savedRevealed.length):0.97,expiresAt:savedRound.expires_at}});
        }
        const mines = new Set();
        while (mines.size < 3) mines.add(cryptoRandomInt(9));
        const id = cryptoRandomInt(1000000000).toString(36) + Date.now().toString(36) + cryptoRandomInt(1000000).toString(36);
        walletAfter -= bet;
        await client.query("INSERT INTO bgames_mine_rounds (id,user_id,bet,mines,revealed,status,expires_at) VALUES ($1,$2,$3,$4::jsonb,'[]'::jsonb,'active',NOW()+INTERVAL '2 minutes')",[id,userId,bet,JSON.stringify([...mines])]);
        let firstOutcome = null;
        let firstRevealed = [];
        let firstStatus = 'active';
        if (req.body?.firstTile !== undefined) {
          if (mines.has(firstTile)) { firstStatus = 'lost'; firstOutcome = 'mine'; }
          else { firstRevealed = [firstTile]; firstOutcome = 'safe'; }
          await client.query('UPDATE bgames_mine_rounds SET revealed=$2::jsonb,status=$3,updated_at=NOW() WHERE id=$1',[id,JSON.stringify(firstRevealed),firstStatus]);
        }
        response = {success:true,game,action,wallet:walletAfter,round:{id,bet,revealed:firstRevealed,status:firstStatus,payout:0,multiplier:firstRevealed.length?mineMultiplier(firstRevealed.length):0.97,expiresAt:new Date(Date.now()+120000).toISOString(),outcome:firstOutcome,mines:firstStatus==='active'?undefined:[...mines]}};
      } else if (game === 'bmine') {
        const found = await client.query('SELECT id,bet,mines,revealed,status,payout,expires_at FROM bgames_mine_rounds WHERE id=$1 AND user_id=$2 FOR UPDATE',[roundId,userId]);
        if (!found.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({error:'Mine round not found.'}); }
        const round = found.rows[0];
        let revealed = Array.isArray(round.revealed) ? round.revealed : [];
        let status = round.status;
        let payout = Number(round.payout)||0;
        let outcome = null;
        if (status === 'active' && new Date(round.expires_at).getTime() <= Date.now()) {
          payout = revealed.length ? Math.floor(Number(round.bet)*mineMultiplier(revealed.length)) : Number(round.bet);
          status = 'expired'; walletAfter += payout; outcome = 'expired';
        } else if (status !== 'active') {
          await client.query('ROLLBACK'); return res.status(409).json({error:'This B-Mine round has already ended.'});
        } else if (action === 'pick') {
          if (revealed.includes(tile)) { await client.query('ROLLBACK'); return res.status(409).json({error:'That tile was already opened.'}); }
          const mines = Array.isArray(round.mines) ? round.mines : [];
          if (mines.includes(tile)) { status='lost'; outcome='mine'; payout=0; }
          else {
            revealed = [...revealed,tile]; outcome='safe';
            if (revealed.length === 6) { status='won'; payout=Math.floor(Number(round.bet)*mineMultiplier(6)); walletAfter += payout; outcome='cleared'; }
          }
        } else if (action === 'cashout') {
          if (!revealed.length) { await client.query('ROLLBACK'); return res.status(409).json({error:'Open a safe tile before cashing out.'}); }
          status='cashed_out'; payout=Math.floor(Number(round.bet)*mineMultiplier(revealed.length)); walletAfter += payout; outcome='cashout';
        }
        await client.query('UPDATE bgames_mine_rounds SET revealed=$2::jsonb,status=$3,payout=$4,updated_at=NOW() WHERE id=$1',[roundId,JSON.stringify(revealed),status,payout]);
        response = {success:true,game,action,wallet:walletAfter,round:{id:roundId,bet:Number(round.bet),revealed,status,payout,multiplier:revealed.length?mineMultiplier(revealed.length):0,outcome,mines:status==='active'?undefined:round.mines}};
      } else if (action === 'play') {
        if (bet > wallet) { await client.query('ROLLBACK'); return res.status(409).json({error:'Insufficient bCash.',wallet}); }
        walletAfter -= bet;
        let result;
        let payout = 0;
        if (game === 'bslot') { result=slots(); payout=bet*result.multiplier; }
        else if (game === 'bcoinflip') { result={outcome:cryptoRandomInt(2)?'heads':'tails'}; result.won=result.outcome===choice; payout=result.won?bet*2:0; }
        else if (game === 'btalpak') { result={outcome:cryptoRandomInt(2)?'Meron':'Wala'}; result.won=result.outcome===choice; payout=result.won?bet*2:0; }
        else if (game === 'broulette') {
          const number=cryptoRandomInt(37);
          const reds=new Set([1,3,5,7,9,12,14,16,18,19,21,23,25,27,30,32,34,36]);
          const color=number===0?'green':reds.has(number)?'red':'black';
          const type=String(req.body.betType);
          const picked=Number(req.body.number);
          const won=type==='number'?picked===number:(type==='red'||type==='black')?type===color:type==='even'?number!==0&&number%2===0:number!==0&&number%2===1;
          payout=won?bet*(type==='number'?36:2):0;
          result={number,color,betType:type,pickedNumber:type==='number'?picked:undefined,won,multiplier:won?(type==='number'?36:2):0};
        }
        if (!Number.isSafeInteger(payout)||payout<0||!Number.isSafeInteger(walletAfter+payout)) throw new Error('Invalid payout');
        walletAfter += payout;
        response={success:true,game,action,wallet:walletAfter,bet,payout,net:payout-bet,result};
      } else {
        await client.query('ROLLBACK'); return res.status(400).json({error:'Unsupported game action.'});
      }

      if (!Number.isSafeInteger(walletAfter)||walletAfter<0) throw new Error('Invalid resulting wallet');
      // Safe picks and mine hits do not change the wallet. Avoid two writes
      // on every tile click; only persist economy when a payout is credited.
      if (walletAfter !== wallet) {
        await client.query("UPDATE economy SET balance=$3,data=jsonb_set(COALESCE(data,'{}'::jsonb),'{wallet}',to_jsonb($3::bigint),true),updated_at=NOW() WHERE guild_id=$1 AND user_id=$2",[guildId,userId,walletAfter]);
        await client.query("INSERT INTO temp_data (key,value,expires_at) VALUES ($1,jsonb_set($2::jsonb,'{wallet}',to_jsonb($3::bigint),true),NULL) ON CONFLICT (key) DO UPDATE SET value=jsonb_set(temp_data.value,'{wallet}',to_jsonb($3::bigint),true),expires_at=NULL",[key,JSON.stringify(stored),walletAfter]);
      }
      await client.query('INSERT INTO bgames_wager_transactions (request_id,user_id,game,response) VALUES ($1,$2,$3,$4::jsonb)',[requestId,userId,game,JSON.stringify(response)]);
      await client.query('COMMIT');
      res.setHeader('Cache-Control','no-store');
      return res.json(response);
    } catch (error) {
      await client.query('ROLLBACK').catch(()=>{});
      logger.error('[BGAMES_WAGER] Settlement failed:',error.message);
      return res.status(500).json({error:'Could not settle this Barracks wager safely.'});
    } finally { client.release(); }
  };
}
