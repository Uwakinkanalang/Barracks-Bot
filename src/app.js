import 'dotenv/config';
import { Client, Collection, GatewayIntentBits, Partials, ChannelType, PermissionFlagsBits, ContainerBuilder, TextDisplayBuilder, SectionBuilder, ThumbnailBuilder, SeparatorBuilder, SeparatorSpacingSize, MessageFlags } from 'discord.js';
import { REST } from '@discordjs/rest';
import express from 'express';
import cron from 'node-cron';
import { timingSafeEqual, randomInt as cryptoRandomInt } from 'node:crypto';

import config from './config/application.js';
import { initializeDatabase } from './utils/database.js';
import { getEconomyData } from './utils/economy.js';
import { getGuildConfig } from './services/config/guildConfig.js';
import { getServerCounters, saveServerCounters, updateCounter } from './services/serverstatsService.js';
import { logger, startupLog, shutdownLog } from './utils/logger.js';
import { checkGiveaways } from './services/giveawayService.js';
import { runLottoDraws } from './services/barracksLottoService.js';
import { checkBirthdays } from './services/birthdayService.js';
import { processCalendarReminders, refreshCalendars } from './services/calendarService.js';
import { checkDonationExpirations } from './services/donationExpiryService.js';
import { loadCommands, registerCommands as registerSlashCommands } from './handlers/loaders/commandLoader.js';
import { runSafeTask, handleTaskError, ErrorCodes } from './utils/errorHandler.js';
import { initializeMusic } from './services/music/riffySetup.js';
import { shutdownMusic } from './services/music/playerHandler.js';
import { registerMusicControlRoutes } from './services/music/webControl.js';
import pkg from '../package.json' with { type: 'json' };
import { EXPECTED_SCHEMA_VERSION, EXPECTED_SCHEMA_LABEL } from './config/database/schemaVersion.js';
import { registerDashboardRoutes } from './web/dashboard.js';
import { registerGrandCityRoutes } from './services/grandCityWallet.js';

class TitanBot extends Client {
  constructor() {
    super({
      partials: [Partials.Channel, Partials.Message, Partials.Reaction],
      intents: [
        
        GatewayIntentBits.Guilds,                        
        GatewayIntentBits.GuildMembers,                 
        GatewayIntentBits.GuildInvites,                 

        GatewayIntentBits.GuildMessages,                
        GatewayIntentBits.GuildMessageReactions,        
        GatewayIntentBits.MessageContent,               
        GatewayIntentBits.DirectMessages,

        GatewayIntentBits.GuildVoiceStates,             

        GatewayIntentBits.GuildBans,
        GatewayIntentBits.GuildModeration,                    
      ],
    });

    this.config = config;
    this.commands = new Collection();
    this.events = new Collection();
    this.buttons = new Collection();
    this.selectMenus = new Collection();
    this.modals = new Collection();
    this.cooldowns = new Collection();
    this.db = null;
    this.rest = new REST({ version: '10' }).setToken(config.bot.token);
  }

  async start() {
    try {
      startupLog('Starting TitanBot...');
      await new Promise(resolve => setTimeout(resolve, 1000));
      
      startupLog('Initializing database...');
      const dbInstance = await initializeDatabase();
      this.db = dbInstance.db;

      // Check database status and report
      const dbStatus = this.db.getStatus();
      if (dbStatus.isDegraded) {
        logger.warn('');
        logger.warn('╔═══════════════════════════════════════════════════════╗');
        logger.warn('║ ⚠️  DATABASE RUNNING IN DEGRADED MODE                 ║');
        logger.warn('║                                                       ║');
        logger.warn('║ Connection: In-Memory Storage (PostgreSQL unavailable)║');
        logger.warn('║ Data Persistence: DISABLED - data lost on restart    ║');
        logger.warn('║ Action Required: Fix PostgreSQL and restart bot      ║');
        logger.warn('╚═══════════════════════════════════════════════════════╝');
        logger.warn('');
      } else {
        startupLog(`✅ Database Status: ${dbStatus.connectionType} (fully operational)`);
      }
      
      startupLog('Starting web server...');
      this.startWebServer();
      
      startupLog('Loading commands...');
      await loadCommands(this);
      startupLog(`Commands loaded: ${this.commands.size}`);
      
      startupLog('Loading handlers...');
      await this.loadHandlers();
      startupLog('Handlers loaded');

      initializeMusic(this);
      
      startupLog('Logging into Discord...');
      await this.login(this.config.bot.token);
      startupLog('Discord login successful');
      
      startupLog('Registering slash commands globally...');
      await this.registerCommands();
      startupLog('Slash commands registration complete');
      
      const databaseMode = dbStatus.isDegraded
        ? 'Optional in-memory mode (data resets after restart)'
        : 'Connected (persistent data enabled)';
      const handlerSummary = `${this.buttons.size} buttons, ${this.selectMenus.size} menus, ${this.modals.size} modals`;
      startupLog(
        `ONLINE ✅ | ${this.commands.size} commands loaded | ${handlerSummary} | Database: ${databaseMode}`
      );
      
      this.setupCronJobs();
      runSafeTask('birthday_role_sync_startup', () => checkBirthdays(this))();
    } catch (error) {
      logger.error('Failed to start bot:', error);
      process.exit(1);
    }
  }

  startWebServer() {
    const app = express();
    const configuredPort = Number(this.config.api?.port || process.env.PORT || 3000);
    const maxPortRetryAttempts = Number(process.env.PORT_RETRY_ATTEMPTS || 5);
    const host = process.env.WEB_HOST || '0.0.0.0';
    const allowedOrigins = new Set([
      'https://uwakinkanalang.github.io',
      ...(process.env.CORS_ORIGIN || '')
        .split(',')
        .map(origin => origin.trim())
        .filter(Boolean),
    ]);

    app.use((req, res, next) => {
      const origin = req.headers.origin;
      if (origin && allowedOrigins.has(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        res.setHeader('Access-Control-Max-Age', '600');
      }

      if (req.method === 'OPTIONS') {
        if (!origin || !allowedOrigins.has(origin)) {
          return res.sendStatus(403);
        }
        return res.sendStatus(204);
      }
      next();
    });

    // Private wallet bridge for the Barracks: Grand City game server. Off until GRANDCITY_API_SECRET is set.
    // It comes before the request limit below, because all players reach the bot through one game server.
    registerGrandCityRoutes(app, {
      client: this,
      pool: this.db?.db?.pool,
      guildId: () => resolveMarketplaceGuild(),
      account: (guildId, discordId) => getEconomyData(this, guildId, discordId),
      logger
    });

    const requestCounts = new Map();
    const windowMs = this.config.api?.rateLimit?.windowMs || 60000;
    const maxRequests = this.config.api?.rateLimit?.max || 100;
    
    app.use((req, res, next) => {
      const ip = req.ip;
      const now = Date.now();
      const windowStart = now - windowMs;
      
      if (!requestCounts.has(ip)) {
        requestCounts.set(ip, []);
      }
      
      const times = requestCounts.get(ip).filter(t => t > windowStart);
      
      if (times.length >= maxRequests) {
        return res.status(429).json({ error: 'Too many requests' });
      }
      
      times.push(now);
      requestCounts.set(ip, times);
      next();
    });

    app.use(express.json({ limit: '10kb' }));
    registerMusicControlRoutes(app, this);
    app.use(express.urlencoded({ extended: false, limit: '10kb' }));
    registerDashboardRoutes(app, this);

    // Private service-to-service API for Barracks Friends Market.
    // It never accepts browser requests or client-supplied balances.
    const marketplaceSecret = process.env.MARKETPLACE_API_SECRET || '';
    const marketplaceTableReady = this.db?.db?.pool
      ? this.db.db.pool.query(`
          CREATE TABLE IF NOT EXISTS marketplace_transfers (
            idempotency_key VARCHAR(128) PRIMARY KEY,
            guild_id VARCHAR(20) NOT NULL,
            buyer_id VARCHAR(20) NOT NULL,
            seller_id VARCHAR(20) NOT NULL,
            amount BIGINT NOT NULL CHECK (amount > 0),
            buyer_wallet_after BIGINT NOT NULL,
            seller_wallet_after BIGINT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          )
        `).then(async () => {
          await this.db.db.pool.query(
            `ALTER TABLE marketplace_transfers ADD COLUMN IF NOT EXISTS platform_fee_bcash BIGINT NOT NULL DEFAULT 0`
          );
          await this.db.db.pool.query(`CREATE TABLE IF NOT EXISTS marketplace_announcements (idempotency_key VARCHAR(128) PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
          await this.db.db.pool.query(`CREATE TABLE IF NOT EXISTS bhome_wallet_transactions (request_id VARCHAR(128) PRIMARY KEY, guild_id VARCHAR(20) NOT NULL, discord_id VARCHAR(20) NOT NULL, delta BIGINT NOT NULL, reason VARCHAR(40) NOT NULL, wallet_after BIGINT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
          await this.db.db.pool.query(`CREATE INDEX IF NOT EXISTS idx_bhome_wallet_transactions_discord_date ON bhome_wallet_transactions(discord_id,created_at DESC)`);
          await this.db.db.pool.query(`CREATE TABLE IF NOT EXISTS bgames_wager_transactions (request_id VARCHAR(128) PRIMARY KEY, user_id VARCHAR(20) NOT NULL, game VARCHAR(20) NOT NULL, response JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
          await this.db.db.pool.query(`CREATE TABLE IF NOT EXISTS bgames_command_game_history (id VARCHAR(64) PRIMARY KEY, user_id VARCHAR(20) NOT NULL, guild_id VARCHAR(20) NOT NULL DEFAULT '', game VARCHAR(24) NOT NULL, bet BIGINT NOT NULL DEFAULT 0, payout BIGINT NOT NULL DEFAULT 0, net BIGINT NOT NULL DEFAULT 0, result JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
          await this.db.db.pool.query(`CREATE INDEX IF NOT EXISTS idx_bgames_command_history_user_date ON bgames_command_game_history(user_id, created_at DESC)`);
          await this.db.db.pool.query(`CREATE TABLE IF NOT EXISTS bgames_robbery_history (id VARCHAR(64) PRIMARY KEY, guild_id VARCHAR(20) NOT NULL, robber_id VARCHAR(20) NOT NULL, robber_name VARCHAR(80) NOT NULL, victim_id VARCHAR(20) NOT NULL, victim_name VARCHAR(80) NOT NULL, outcome VARCHAR(16) NOT NULL, amount_stolen BIGINT NOT NULL DEFAULT 0, fine_amount BIGINT NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
          await this.db.db.pool.query(`CREATE INDEX IF NOT EXISTS idx_bgames_robbery_victim_date ON bgames_robbery_history(victim_id, created_at DESC)`);
          await this.db.db.pool.query(`CREATE INDEX IF NOT EXISTS idx_bgames_robbery_robber_date ON bgames_robbery_history(robber_id, created_at DESC)`);
          await this.db.db.pool.query(`CREATE TABLE IF NOT EXISTS bgames_notifications (id VARCHAR(96) PRIMARY KEY, user_id VARCHAR(20) NOT NULL, type VARCHAR(32) NOT NULL, title VARCHAR(160) NOT NULL, message TEXT NOT NULL, data JSONB NOT NULL DEFAULT '{}'::jsonb, read_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
          await this.db.db.pool.query(`CREATE INDEX IF NOT EXISTS idx_bgames_notifications_user_date ON bgames_notifications(user_id, created_at DESC)`);
          await this.db.db.pool.query(`CREATE TABLE IF NOT EXISTS bgames_mine_rounds (id VARCHAR(64) PRIMARY KEY, user_id VARCHAR(20) NOT NULL, bet BIGINT NOT NULL CHECK (bet > 0), mines JSONB NOT NULL, revealed JSONB NOT NULL DEFAULT '[]'::jsonb, status VARCHAR(16) NOT NULL DEFAULT 'active', payout BIGINT NOT NULL DEFAULT 0, expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
          await this.db.db.pool.query(`CREATE INDEX IF NOT EXISTS idx_bgames_mine_rounds_user_status ON bgames_mine_rounds (user_id, status, created_at DESC)`);
          return true;
        }).catch((error) => {
          logger.error('[MARKETPLACE_API] Could not prepare transfer ledger:', error.message);
          return false;
        })
      : Promise.resolve(false);

    const authenticateMarketplace = (req) => {
      const supplied = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!marketplaceSecret || !supplied) return false;
      const expectedBuffer = Buffer.from(marketplaceSecret);
      const suppliedBuffer = Buffer.from(supplied);
      return expectedBuffer.length === suppliedBuffer.length &&
        timingSafeEqual(expectedBuffer, suppliedBuffer);
    };

    const authenticateBhome = (req) => {
      const secret = process.env.BHOME_API_SECRET || '';
      const supplied = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!secret || !supplied) return false;
      const expectedBuffer = Buffer.from(secret);
      const suppliedBuffer = Buffer.from(supplied);
      return expectedBuffer.length === suppliedBuffer.length && timingSafeEqual(expectedBuffer,suppliedBuffer);
    };

    const resolveMarketplaceGuild = () => {
      const configured = process.env.MARKETPLACE_GUILD_ID;
      if (configured && this.guilds.cache.has(configured)) return configured;
      if (!configured && this.guilds.cache.size === 1) return this.guilds.cache.first().id;
      return null;
    };

    app.get('/internal/marketplace/members', async (req, res) => {
      if (!authenticateMarketplace(req)) return res.sendStatus(401);
      const guildId = resolveMarketplaceGuild();
      if (!guildId) return res.status(503).json({ error: 'Marketplace guild is not configured' });
      const after = String(req.query.after || '');
      if (after && !/^\d{17,20}$/.test(after)) return res.status(400).json({ error: 'Invalid member cursor' });
      try {
        const guild = this.guilds.cache.get(guildId);
        if (!guild) return res.status(503).json({ error: 'Barracks guild is unavailable' });
        const members = await guild.members.list({ limit: 1000, ...(after ? { after } : {}) });
        const users = [...members.values()]
          .filter(member => !member.user.bot)
          .map(member => ({
            discordId: member.user.id,
            username: member.user.username,
            displayName: member.user.globalName || member.user.username,
            avatarUrl: member.user.avatar
              ? 'https://cdn.discordapp.com/avatars/' + member.user.id + '/' + member.user.avatar + '.png?size=128'
              : null
          }));
        const last = [...members.keys()].at(-1) || null;
        return res.json({ members: users, nextAfter: members.size === 1000 ? last : null });
      } catch (error) {
        logger.error('[MARKETPLACE_API] Member sync lookup failed:', error.message);
        return res.status(500).json({ error: 'Could not retrieve Barracks members' });
      }
    });

    app.get('/internal/marketplace/clan/:discordId', async (req, res) => {
      if (!authenticateMarketplace(req)) return res.sendStatus(401);
      const guildId = resolveMarketplaceGuild();
      const userId = String(req.params.discordId || '');
      if (!guildId) return res.status(503).json({ error: 'Marketplace guild is not configured' });
      if (!/^\d{17,20}$/.test(userId)) return res.status(400).json({ error: 'Invalid Discord user ID' });
      try {
        const member = await this.guilds.cache.get(guildId).members.fetch(userId).catch(() => null);
        if (!member || member.user.bot) return res.status(403).json({ error: 'Barracks members only' });
        const stored = await this.db.db.pool.query(
          'SELECT value FROM temp_data WHERE key = $1 LIMIT 1',
          [`guild:${guildId}:clans`]
        );
        let clans = stored.rows[0]?.value ?? [];
        if (typeof clans === 'string') {
          try { clans = JSON.parse(clans); } catch { clans = []; }
        }
        if (!Array.isArray(clans)) clans = [];
        const clan = clans.find(item =>
          item?.status === 'approved' && (
            String(item.leaderId || '') === userId ||
            String(item.viceLeaderId || '') === userId ||
            (Array.isArray(item.memberIds) && item.memberIds.map(String).includes(userId))
          )
        );
        if (!clan) return res.json({ clan: null });
        const role = String(clan.leaderId || '') === userId
          ? 'Leader'
          : String(clan.viceLeaderId || '') === userId ? 'Vice Leader' : 'Member';
        return res.json({
          clan: {
            id: String(clan.id || ''),
            name: String(clan.name || ''),
            tag: String(clan.tag || ''),
            role
          }
        });
      } catch (error) {
        logger.error('[MARKETPLACE_API] Clan lookup failed:', error.message);
        return res.status(500).json({ error: 'Could not load clan membership' });
      }
    });

    app.get('/internal/marketplace/balance/:discordId', async (req, res) => {
      if (!authenticateMarketplace(req)) return res.sendStatus(401);
      if (!await marketplaceTableReady) return res.status(503).json({ error: 'Marketplace database unavailable' });
      const guildId = resolveMarketplaceGuild();
      const userId = String(req.params.discordId || '');
      if (!guildId) return res.status(503).json({ error: 'Marketplace guild is not configured' });
      if (!/^\d{17,20}$/.test(userId)) return res.status(400).json({ error: 'Invalid Discord user ID' });
      let member;
      try {
        member = await this.guilds.cache.get(guildId).members.fetch(userId);
      } catch {
        return res.status(403).json({ error: 'Barracks members only' });
      }
      if (!member || member.user.bot) return res.status(403).json({ error: 'Barracks members only' });
      try {
        const economy = await getEconomyData(this, guildId, userId);
        const wallet = Number(economy?.wallet);
        if (!Number.isSafeInteger(wallet) || wallet < 0) {
          return res.status(500).json({ error: 'Could not read wallet balance' });
        }
        return res.status(200).json({ discordId: userId, wallet });
      } catch (error) {
        logger.error('[MARKETPLACE_API] Balance lookup failed:', error.message);
        return res.status(500).json({ error: 'Could not read wallet balance' });
      }
    });



    // Private B-Home wallet bridge. Only the authenticated B-Home server may
    // request a catalog-priced debit or harvest/product-sale credit.
    app.post('/internal/bhome/wallet/transaction', async (req, res) => {
      if (!authenticateBhome(req)) return res.sendStatus(401);
      if (!await marketplaceTableReady) return res.status(503).json({ error: 'Barracks economy database unavailable' });
      const guildId = resolveMarketplaceGuild();
      const discordId = String(req.body?.discordId || '');
      const requestId = String(req.body?.requestId || '');
      const delta = Number(req.body?.delta);
      const reason = String(req.body?.reason || '');
      const allowedReasons = new Set(['seed_purchase','crop_sale','product_sale','furniture_purchase','outfit_purchase','accessory_purchase']);
      if (!guildId) return res.status(503).json({ error: 'Barracks guild is not configured' });
      if (!/^\d{17,20}$/.test(discordId)) return res.status(400).json({ error: 'Invalid Discord user ID' });
      if (!/^[A-Za-z0-9:_-]{8,128}$/.test(requestId)) return res.status(400).json({ error: 'Invalid transaction ID' });
      if (!Number.isSafeInteger(delta) || delta === 0 || Math.abs(delta) > 100000000) return res.status(400).json({ error: 'Invalid wallet adjustment' });
      if (!allowedReasons.has(reason) || (delta < 0 && !reason.endsWith('_purchase')) || (delta > 0 && !['crop_sale','product_sale'].includes(reason))) {
        return res.status(400).json({ error: 'Invalid B-Home transaction type' });
      }
      const member = await this.guilds.cache.get(guildId)?.members.fetch(discordId).catch(() => null);
      if (!member || member.user.bot) return res.status(403).json({ error: 'Barracks members only' });
      const account = await getEconomyData(this,guildId,discordId);
      if (!Number.isSafeInteger(Number(account?.wallet)) || Number(account.wallet) < 0) return res.status(503).json({ error: 'Could not load Barracks wallet' });
      const pool = this.db.db.pool;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const prior = await client.query(
          'SELECT discord_id,delta,reason,wallet_after FROM bhome_wallet_transactions WHERE request_id=$1 FOR UPDATE',
          [requestId]
        );
        if (prior.rows.length) {
          const saved = prior.rows[0];
          if (saved.discord_id !== discordId || Number(saved.delta) !== delta || saved.reason !== reason) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Transaction ID already used for a different request' });
          }
          await client.query('COMMIT');
          return res.json({ success:true,duplicate:true,wallet:Number(saved.wallet_after) });
        }
        await client.query('INSERT INTO guilds (id,created_at) VALUES ($1,NOW()) ON CONFLICT (id) DO NOTHING',[guildId]);
        await client.query('INSERT INTO users (id,created_at) VALUES ($1,NOW()) ON CONFLICT (id) DO NOTHING',[discordId]);
        await client.query(
          'INSERT INTO economy (guild_id,user_id,balance,bank,data,updated_at) VALUES ($1,$2,$3,$4,$5::jsonb,NOW()) ON CONFLICT (guild_id,user_id) DO NOTHING',
          [guildId,discordId,Number(account.wallet),Number(account.bank)||0,JSON.stringify(account)]
        );
        const economy = await client.query('SELECT data,balance FROM economy WHERE guild_id=$1 AND user_id=$2 FOR UPDATE',[guildId,discordId]);
        const key='global:economy:'+discordId;
        await client.query('INSERT INTO temp_data (key,value,expires_at) VALUES ($1,$2::jsonb,NULL) ON CONFLICT (key) DO NOTHING',[key,JSON.stringify(economy.rows[0]?.data||{})]);
        const temp = await client.query('SELECT value FROM temp_data WHERE key=$1 FOR UPDATE',[key]);
        const stored = temp.rows[0]?.value || economy.rows[0]?.data || {};
        const wallet = Number(stored.wallet ?? economy.rows[0]?.balance);
        const nextWallet = wallet + delta;
        if (!Number.isSafeInteger(wallet) || wallet < 0 || !Number.isSafeInteger(nextWallet) || nextWallet < 0) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: delta < 0 ? 'Insufficient bCash' : 'Wallet balance limit reached' });
        }
        await client.query(
          "UPDATE economy SET balance=$3,data=jsonb_set(COALESCE(data,'{}'::jsonb),'{wallet}',to_jsonb($3::bigint),true),updated_at=NOW() WHERE guild_id=$1 AND user_id=$2",
          [guildId,discordId,nextWallet]
        );
        await client.query(
          "UPDATE temp_data SET value=jsonb_set(COALESCE(value,'{}'::jsonb),'{wallet}',to_jsonb($2::bigint),true),expires_at=NULL WHERE key=$1",
          [key,nextWallet]
        );
        await client.query(
          'INSERT INTO bhome_wallet_transactions (request_id,guild_id,discord_id,delta,reason,wallet_after) VALUES ($1,$2,$3,$4,$5,$6)',
          [requestId,guildId,discordId,delta,reason,nextWallet]
        );
        await client.query('COMMIT');
        return res.json({ success:true,duplicate:false,wallet:nextWallet });
      } catch (error) {
        await client.query('ROLLBACK').catch(()=>{});
        logger.error('[BHOME_WALLET] Transaction failed safely:',error.message);
        return res.status(500).json({ error:'B-Home wallet transaction failed safely' });
      } finally { client.release(); }
    });


    app.get('/internal/bhome/wallet/balance/:discordId', async (req, res) => {
      if (!authenticateBhome(req)) return res.sendStatus(401);
      const guildId = resolveMarketplaceGuild();
      const discordId = String(req.params.discordId || '');
      if (!guildId) return res.status(503).json({ error:'Barracks guild is not configured' });
      if (!/^\d{17,20}$/.test(discordId)) return res.status(400).json({ error:'Invalid Discord user ID' });
      try {
        const member = await this.guilds.cache.get(guildId)?.members.fetch(discordId).catch(() => null);
        if (!member || member.user.bot) return res.status(403).json({ error:'Barracks members only' });
        const account = await getEconomyData(this,guildId,discordId);
        const wallet = Number(account?.wallet);
        if (!Number.isSafeInteger(wallet) || wallet < 0) return res.status(503).json({ error:'Could not read Barracks wallet' });
        return res.json({ discordId,wallet });
      } catch (error) {
        logger.error('[BHOME_WALLET] Balance lookup failed:',error.message);
        return res.status(500).json({ error:'Could not read Barracks wallet' });
      }
    });

    // Private Bistro Block (B-Games) wallet bridge. DEBIT ONLY: players can spend bCash on
    // restaurant items, outfits and coin packs, but the restaurant can never mint bCash.
    // The B-Games server prices every purchase from its catalog; this endpoint just debits
    // atomically, once per requestId, and keeps an auditable ledger.
    // Bistro Block wallet changes. Debits shop purchases and restaurant costs; 'restaurant_earnings' credits
    // customer payments (B-Games rate-limits those before calling). Idempotent per requestId.
    app.post('/internal/bistro/wallet/debit', async (req, res) => {
      if (!authenticateMarketplace(req)) return res.sendStatus(401);
      if (!await marketplaceTableReady) return res.status(503).json({ error: 'Barracks economy database unavailable' });
      const guildId = resolveMarketplaceGuild();
      const discordId = String(req.body?.discordId || '');
      const requestId = String(req.body?.requestId || '');
      const amount = Number(req.body?.amount);
      const reason = String(req.body?.reason || '');
      const sku = String(req.body?.sku || '').slice(0, 64);
      if (!guildId) return res.status(503).json({ error: 'Barracks guild is not configured' });
      if (!/^\d{17,20}$/.test(discordId)) return res.status(400).json({ error: 'Invalid Discord user ID' });
      if (!/^[A-Za-z0-9:_-]{8,128}$/.test(requestId)) return res.status(400).json({ error: 'Invalid transaction ID' });
      if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 1000000) return res.status(400).json({ error: 'Invalid amount' });
      if (!['furniture_purchase', 'outfit_purchase', 'currency_purchase', 'restaurant_costs', 'restaurant_earnings'].includes(reason)) return res.status(400).json({ error: 'Invalid Bistro transaction type' });
      const credit = reason === 'restaurant_earnings'; // customers paid the player's restaurant -> adds bCash
      const member = await this.guilds.cache.get(guildId)?.members.fetch(discordId).catch(() => null);
      if (!member || member.user.bot) return res.status(403).json({ error: 'Barracks members only' });
      const account = await getEconomyData(this, guildId, discordId);
      if (!Number.isSafeInteger(Number(account?.wallet)) || Number(account.wallet) < 0) return res.status(503).json({ error: 'Could not load Barracks wallet' });
      const pool = this.db.db.pool;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`CREATE TABLE IF NOT EXISTS bistro_wallet_transactions (request_id VARCHAR(128) PRIMARY KEY, guild_id VARCHAR(20) NOT NULL, discord_id VARCHAR(20) NOT NULL, amount BIGINT NOT NULL CHECK (amount > 0), reason VARCHAR(40) NOT NULL, sku VARCHAR(64) NOT NULL DEFAULT '', wallet_after BIGINT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
        const prior = await client.query('SELECT discord_id, amount, reason, wallet_after FROM bistro_wallet_transactions WHERE request_id=$1 FOR UPDATE', [requestId]);
        if (prior.rows.length) {
          const saved = prior.rows[0];
          await client.query('COMMIT');
          if (saved.discord_id !== discordId || Number(saved.amount) !== amount || saved.reason !== reason) return res.status(409).json({ error: 'Transaction ID already used for a different request' });
          return res.json({ success: true, duplicate: true, wallet: Number(saved.wallet_after) });
        }
        await client.query('INSERT INTO guilds (id,created_at) VALUES ($1,NOW()) ON CONFLICT (id) DO NOTHING', [guildId]);
        await client.query('INSERT INTO users (id,created_at) VALUES ($1,NOW()) ON CONFLICT (id) DO NOTHING', [discordId]);
        await client.query(
          'INSERT INTO economy (guild_id,user_id,balance,bank,data,updated_at) VALUES ($1,$2,$3,$4,$5::jsonb,NOW()) ON CONFLICT (guild_id,user_id) DO NOTHING',
          [guildId, discordId, Number(account.wallet), Number(account.bank) || 0, JSON.stringify(account)]
        );
        const economy = await client.query('SELECT data,balance FROM economy WHERE guild_id=$1 AND user_id=$2 FOR UPDATE', [guildId, discordId]);
        const key = 'global:economy:' + discordId;
        await client.query('INSERT INTO temp_data (key,value,expires_at) VALUES ($1,$2::jsonb,NULL) ON CONFLICT (key) DO NOTHING', [key, JSON.stringify(economy.rows[0]?.data || {})]);
        const temp = await client.query('SELECT value FROM temp_data WHERE key=$1 FOR UPDATE', [key]);
        const stored = temp.rows[0]?.value || economy.rows[0]?.data || {};
        const wallet = Number(stored.wallet ?? economy.rows[0]?.balance);
        const nextWallet = credit ? wallet + amount : wallet - amount;
        if (!Number.isSafeInteger(wallet) || wallet < 0 || !Number.isSafeInteger(nextWallet) || nextWallet < 0) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: 'Insufficient bCash', wallet: Number.isSafeInteger(wallet) ? wallet : undefined });
        }
        await client.query("UPDATE economy SET balance=$3,data=jsonb_set(COALESCE(data,'{}'::jsonb),'{wallet}',to_jsonb($3::bigint),true),updated_at=NOW() WHERE guild_id=$1 AND user_id=$2", [guildId, discordId, nextWallet]);
        await client.query("UPDATE temp_data SET value=jsonb_set(COALESCE(value,'{}'::jsonb),'{wallet}',to_jsonb($2::bigint),true),expires_at=NULL WHERE key=$1", [key, nextWallet]);
        await client.query('INSERT INTO bistro_wallet_transactions (request_id,guild_id,discord_id,amount,reason,sku,wallet_after) VALUES ($1,$2,$3,$4,$5,$6,$7)', [requestId, guildId, discordId, amount, reason, sku, nextWallet]);
        await client.query('COMMIT');
        return res.json({ success: true, duplicate: false, wallet: nextWallet });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        logger.error('[BISTRO_WALLET] Transaction failed safely:', error.message);
        return res.status(500).json({ error: 'Bistro wallet transaction failed safely' });
      } finally { client.release(); }
    });

    // Bistro Block notifications (hired as staff, gifts, ratings) into the B-Games notification feed.
    app.post('/internal/bistro/notify', async (req, res) => {
      if (!authenticateMarketplace(req)) return res.sendStatus(401);
      if (!await marketplaceTableReady) return res.status(503).json({ error: 'Barracks notification database unavailable' });
      const discordId = String(req.body?.discordId || '');
      if (!/^\d{17,20}$/.test(discordId)) return res.status(400).json({ error: 'Invalid Discord user ID' });
      const title = String(req.body?.title || '').slice(0, 160), message = String(req.body?.message || '').slice(0, 600);
      if (!title || !message) return res.status(400).json({ error: 'Title and message are required' });
      const data = req.body?.data && typeof req.body.data === 'object' ? req.body.data : {};
      try {
        const id = 'bistro-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
        await this.db.db.pool.query('INSERT INTO bgames_notifications (id,user_id,type,title,message,data) VALUES ($1,$2,$3,$4,$5,$6::jsonb)', [id, discordId, 'bistro', title, message, JSON.stringify({ ...data, game: 'bistro' })]);
        return res.json({ success: true, id });
      } catch (error) {
        logger.error('[BISTRO_NOTIFY] Failed:', error.message);
        return res.status(500).json({ error: 'Could not create notification' });
      }
    });

    // Public leaderboard data for the B-Games Rankings page; authenticated by the marketplace secret.
    app.get('/internal/bgames/robbery-rankings', async (req, res) => {
      if (!authenticateMarketplace(req)) return res.sendStatus(401);
      if (!await marketplaceTableReady) return res.status(503).json({ error: 'Barracks wager database unavailable' });
      const guildId = resolveMarketplaceGuild();
      if (!guildId) return res.status(503).json({ error: 'Barracks guild is not configured' });
      try {
        const result = await this.db.db.pool.query(
          "SELECT robber_id, MAX(robber_name) AS robber_name, COUNT(*) FILTER (WHERE outcome='success')::int AS successful_robberies, COALESCE(SUM(amount_stolen) FILTER (WHERE outcome='success'),0)::bigint AS total_stolen, COUNT(DISTINCT victim_id) FILTER (WHERE outcome='success')::int AS unique_victims FROM bgames_robbery_history WHERE guild_id=$1 GROUP BY robber_id HAVING COUNT(*) FILTER (WHERE outcome='success') > 0 ORDER BY total_stolen DESC, successful_robberies DESC, robber_name ASC LIMIT 10",
          [guildId]
        );
        res.setHeader('Cache-Control', 'no-store');
        return res.json({ rankings: result.rows.map((row,index) => ({ rank:index+1, robberId:row.robber_id, robberName:row.robber_name, successfulRobberies:Number(row.successful_robberies||0), totalStolen:Number(row.total_stolen||0), uniqueVictims:Number(row.unique_victims||0) })) });
      } catch (error) {
        logger.error('[BGAMES_ROBBERY_RANKINGS] Could not load leaderboard:', error.message);
        return res.status(500).json({ error: 'Could not load Top Robbers rankings' });
      }
    });


    // Weekly B-Games leaderboards use the Barracks week: Monday 00:00 Asia/Manila.
    app.get('/internal/bgames/weekly-rankings', async (req, res) => {
      if (!authenticateMarketplace(req)) return res.sendStatus(401);
      if (!await marketplaceTableReady) return res.status(503).json({ error: 'Barracks wager database unavailable' });
      const guildId = resolveMarketplaceGuild();
      if (!guildId) return res.status(503).json({ error: 'Barracks guild is not configured' });
      try {
        const weekStart = "(date_trunc('week', NOW() AT TIME ZONE 'Asia/Manila') AT TIME ZONE 'Asia/Manila')";
        const [winnings, robbers, losers, period] = await Promise.all([
          this.db.db.pool.query(
            `WITH game_results AS (
              SELECT user_id, COALESCE((response->>'net')::bigint, (response->>'payout')::bigint - (response->>'bet')::bigint, 0)::bigint AS net, created_at
              FROM bgames_wager_transactions
              WHERE game <> 'bmine' AND response->>'action'='play' AND created_at >= ${weekStart}
              UNION ALL
              SELECT user_id, (payout - bet)::bigint AS net, created_at
              FROM bgames_mine_rounds
              WHERE status <> 'active' AND created_at >= ${weekStart}
              UNION ALL
              SELECT user_id, net, created_at
              FROM bgames_command_game_history
              WHERE created_at >= ${weekStart}
            )
            SELECT user_id,
              COALESCE(SUM(net) FILTER (WHERE net > 0),0)::bigint AS total_winnings,
              COUNT(*) FILTER (WHERE net > 0)::int AS winning_games,
              COALESCE(MAX(net) FILTER (WHERE net > 0),0)::bigint AS biggest_win
            FROM game_results
            GROUP BY user_id
            HAVING COALESCE(SUM(net) FILTER (WHERE net > 0),0) > 0
            ORDER BY total_winnings DESC, biggest_win DESC
            LIMIT 10`
          ),
          this.db.db.pool.query(
            `SELECT robber_id, MAX(robber_name) AS robber_name,
              COUNT(*) FILTER (WHERE outcome='success')::int AS successful_robberies,
              COALESCE(SUM(amount_stolen) FILTER (WHERE outcome='success'),0)::bigint AS total_stolen,
              COUNT(DISTINCT victim_id) FILTER (WHERE outcome='success')::int AS unique_victims
            FROM bgames_robbery_history
            WHERE guild_id=$1 AND created_at >= ${weekStart}
            GROUP BY robber_id
            HAVING COUNT(*) FILTER (WHERE outcome='success') > 0
            ORDER BY total_stolen DESC, successful_robberies DESC
            LIMIT 10`,
            [guildId]
          ),
          this.db.db.pool.query(
            `WITH game_results AS (
              SELECT user_id, COALESCE((response->>'net')::bigint, (response->>'payout')::bigint - (response->>'bet')::bigint, 0)::bigint AS net, created_at
              FROM bgames_wager_transactions
              WHERE game <> 'bmine' AND response->>'action'='play' AND created_at >= ${weekStart}
              UNION ALL
              SELECT user_id, (payout - bet)::bigint AS net, created_at
              FROM bgames_mine_rounds
              WHERE status <> 'active' AND created_at >= ${weekStart}
              UNION ALL
              SELECT user_id, net, created_at
              FROM bgames_command_game_history
              WHERE created_at >= ${weekStart}
            )
            SELECT user_id,
              COALESCE(ABS(SUM(net) FILTER (WHERE net < 0)),0)::bigint AS total_losses,
              COUNT(*) FILTER (WHERE net < 0)::int AS losing_games,
              COALESCE(MIN(net) FILTER (WHERE net < 0),0)::bigint AS biggest_loss
            FROM game_results
            GROUP BY user_id
            HAVING COALESCE(SUM(net) FILTER (WHERE net < 0),0) < 0
            ORDER BY total_losses DESC, losing_games DESC
            LIMIT 10`
          ),
          this.db.db.pool.query(`SELECT ${weekStart} AS week_start`)
        ]);
        const guild = this.guilds.cache.get(guildId);
        const playerIds = [...new Set([
          ...winnings.rows.map(row => String(row.user_id)),
          ...robbers.rows.map(row => String(row.robber_id)),
          ...losers.rows.map(row => String(row.user_id))
        ])];
        const profiles = await Promise.all(playerIds.map(async userId => {
          const member = await guild?.members.fetch(userId).catch(() => null);
          const user = member?.user;
          const fallbackAvatar = `https://cdn.discordapp.com/embed/avatars/${Number(userId) % 6}.png`;
          return [userId, {
            username: member?.displayName || user?.globalName || user?.username || 'Barracks Player',
            avatarUrl: member?.displayAvatarURL({ extension: 'png', size: 64 }) || fallbackAvatar
          }];
        }));
        const profileMap = new Map(profiles);
        res.setHeader('Cache-Control', 'no-store');
        return res.json({
          weekStart: period.rows[0]?.week_start || null,
          timezone: 'Asia/Manila',
          weeklyWinnings: winnings.rows.map((row,index) => ({
            rank:index+1, userId:row.user_id,
            username:profileMap.get(String(row.user_id))?.username || 'Barracks Player',
            avatarUrl:profileMap.get(String(row.user_id))?.avatarUrl || null,
            totalWinnings:Number(row.total_winnings || 0), winningGames:Number(row.winning_games || 0),
            biggestWin:Number(row.biggest_win || 0)
          })),
          weeklyRobbers: robbers.rows.map((row,index) => ({
            rank:index+1, robberId:row.robber_id,
            robberName:profileMap.get(String(row.robber_id))?.username || row.robber_name || 'Barracks Player',
            avatarUrl:profileMap.get(String(row.robber_id))?.avatarUrl || null,
            successfulRobberies:Number(row.successful_robberies || 0), totalStolen:Number(row.total_stolen || 0),
            uniqueVictims:Number(row.unique_victims || 0)
          })),
          weeklyLosers: losers.rows.map((row,index) => ({
            rank:index+1, userId:row.user_id,
            username:profileMap.get(String(row.user_id))?.username || 'Barracks Player',
            avatarUrl:profileMap.get(String(row.user_id))?.avatarUrl || null,
            totalLosses:Number(row.total_losses || 0), losingGames:Number(row.losing_games || 0),
            biggestLoss:Math.abs(Number(row.biggest_loss || 0))
          }))
        });
      } catch (error) {
        logger.error('[BGAMES_WEEKLY_RANKINGS] Could not load weekly leaderboards:', error.message);
        return res.status(500).json({ error: 'Could not load weekly rankings' });
      }
    });

    // Private, read-only game history for the authenticated B-Games account.
    app.get('/internal/bgames/history/:discordId', async (req, res) => {
      if (!authenticateMarketplace(req)) return res.sendStatus(401);
      if (!await marketplaceTableReady) return res.status(503).json({ error: 'Barracks wager database unavailable' });
      const guildId = resolveMarketplaceGuild();
      const userId = String(req.params.discordId || '');
      if (!guildId) return res.status(503).json({ error: 'Barracks guild is not configured' });
      if (!/^\d{17,20}$/.test(userId)) return res.status(400).json({ error: 'Invalid Discord user ID' });
      try {
        const member = await this.guilds.cache.get(guildId)?.members.fetch(userId).catch(() => null);
        if (!member || member.user.bot) return res.status(403).json({ error: 'Barracks members only' });
        const [cash, mines, commandGames, robberies, totals, robberyRankings] = await Promise.all([
          this.db.db.pool.query(
            "SELECT request_id,game,response,created_at FROM bgames_wager_transactions WHERE user_id=$1 AND game<>'bmine' AND response->>'action'='play' ORDER BY created_at DESC LIMIT 250",
            [userId]
          ),
          this.db.db.pool.query(
            "SELECT id,bet,payout,status,created_at,updated_at FROM bgames_mine_rounds WHERE user_id=$1 AND status<>'active' ORDER BY created_at DESC LIMIT 150",
            [userId]
          ),
          this.db.db.pool.query(
            "SELECT id,game,bet,payout,net,result,created_at FROM bgames_command_game_history WHERE user_id=$1 ORDER BY created_at DESC LIMIT 250",
            [userId]
          ),
          this.db.db.pool.query(
            "SELECT id,robber_id,robber_name,victim_id,victim_name,outcome,amount_stolen,fine_amount,created_at FROM bgames_robbery_history WHERE robber_id=$1 OR victim_id=$1 ORDER BY created_at DESC LIMIT 250",
            [userId]
          ),
          this.db.db.pool.query(
            "SELECT robber_id, MAX(robber_name) AS robber_name, COUNT(*) FILTER (WHERE outcome='success')::int AS successful_robberies, COALESCE(SUM(amount_stolen) FILTER (WHERE outcome='success'),0)::bigint AS total_stolen, COUNT(DISTINCT victim_id) FILTER (WHERE outcome='success')::int AS unique_victims FROM bgames_robbery_history WHERE guild_id=$1 GROUP BY robber_id HAVING COUNT(*) FILTER (WHERE outcome='success') > 0 ORDER BY total_stolen DESC, successful_robberies DESC, robber_name ASC LIMIT 10",
            [guildId]
          ),
          this.db.db.pool.query(
            "SELECT (SELECT COUNT(*) FROM bgames_wager_transactions WHERE user_id=$1 AND game<>'bmine' AND response->>'action'='play')::int AS cash_rounds,(SELECT COUNT(*) FROM bgames_mine_rounds WHERE user_id=$1 AND status<>'active')::int AS mine_rounds,((SELECT COALESCE(SUM((response->>'bet')::bigint),0) FROM bgames_wager_transactions WHERE user_id=$1 AND game<>'bmine' AND response->>'action'='play')+(SELECT COALESCE(SUM(bet),0) FROM bgames_mine_rounds WHERE user_id=$1 AND status<>'active'))::bigint AS total_bet,((SELECT COALESCE(SUM((response->>'payout')::bigint),0) FROM bgames_wager_transactions WHERE user_id=$1 AND game<>'bmine' AND response->>'action'='play')+(SELECT COALESCE(SUM(payout),0) FROM bgames_mine_rounds WHERE user_id=$1 AND status<>'active'))::bigint AS total_payout,((SELECT COUNT(*) FROM bgames_wager_transactions WHERE user_id=$1 AND game<>'bmine' AND response->>'action'='play' AND (response->>'net')::bigint>0)+(SELECT COUNT(*) FROM bgames_mine_rounds WHERE user_id=$1 AND status<>'active' AND payout>bet))::int AS wins,((SELECT COUNT(*) FROM bgames_wager_transactions WHERE user_id=$1 AND game<>'bmine' AND response->>'action'='play' AND (response->>'net')::bigint<0)+(SELECT COUNT(*) FROM bgames_mine_rounds WHERE user_id=$1 AND status<>'active' AND payout<bet))::int AS losses,((SELECT COUNT(*) FROM bgames_wager_transactions WHERE user_id=$1 AND game<>'bmine' AND response->>'action'='play' AND (response->>'net')::bigint=0)+(SELECT COUNT(*) FROM bgames_mine_rounds WHERE user_id=$1 AND status<>'active' AND payout=bet))::int AS draws,GREATEST(COALESCE((SELECT MAX((response->>'net')::bigint) FROM bgames_wager_transactions WHERE user_id=$1 AND game<>'bmine' AND response->>'action'='play'),0),COALESCE((SELECT MAX(payout-bet) FROM bgames_mine_rounds WHERE user_id=$1 AND status<>'active'),0))::bigint AS biggest_win",
            [userId]
          )
        ]);
        const cashRecords = cash.rows.map(row => ({
          id: row.request_id,
          game: row.game,
          bet: Number(row.response?.bet || 0),
          payout: Number(row.response?.payout || 0),
          net: Number(row.response?.net ?? (Number(row.response?.payout || 0) - Number(row.response?.bet || 0))),
          result: row.response?.result || null,
          createdAt: row.created_at
        }));
        const commandRecords = commandGames.rows.map(row => ({
          id: row.id,
          game: row.game,
          bet: Number(row.bet || 0),
          payout: Number(row.payout || 0),
          net: Number(row.net || 0),
          result: row.result || {},
          createdAt: row.created_at
        }));
        const combinedCashRecords = [...cashRecords, ...commandRecords].sort((a,b) => new Date(b.createdAt) - new Date(a.createdAt));
        const robberyRecords = robberies.rows.map(row => ({
          id: row.id, robberId: row.robber_id, robberName: row.robber_name,
          victimId: row.victim_id, victimName: row.victim_name, outcome: row.outcome,
          amountStolen: Number(row.amount_stolen || 0), fineAmount: Number(row.fine_amount || 0),
          createdAt: row.created_at, role: String(row.robber_id) === userId ? 'robber' : 'victim'
        }));
        const mineRounds = mines.rows.map(row => ({
          id: row.id,
          game: 'bmine',
          bet: Number(row.bet),
          payout: Number(row.payout),
          net: Number(row.payout) - Number(row.bet),
          status: row.status,
          createdAt: row.created_at,
          updatedAt: row.updated_at
        }));
        res.setHeader('Cache-Control', 'no-store');
        const summary = totals.rows[0] || {};
        const commandTotals = commandGames.rows.reduce((acc,row) => {
          const bet=Number(row.bet||0), payout=Number(row.payout||0), net=Number(row.net||0);
          acc.rounds++; acc.bet+=bet; acc.payout+=payout;
          if(net>0)acc.wins++; else if(net<0)acc.losses++; else acc.draws++;
          acc.biggestWin=Math.max(acc.biggestWin,net);
          return acc;
        },{rounds:0,bet:0,payout:0,wins:0,losses:0,draws:0,biggestWin:0});
        return res.json({ player: { discordId: member.id, username: member.user.username, displayName: member.displayName || member.user.globalName || member.user.username, avatarUrl: member.displayAvatarURL({ extension: "png", size: 256 }) }, cashRecords:combinedCashRecords, mineRounds, robberyRecords, robberyRankings: robberyRankings.rows.map((row,index) => ({ rank:index+1, robberId:row.robber_id, robberName:row.robber_name, successfulRobberies:Number(row.successful_robberies||0), totalStolen:Number(row.total_stolen||0), uniqueVictims:Number(row.unique_victims||0) })), summary: {
          cashRounds:Number(summary.cash_rounds||0)+commandTotals.rounds,
          mineRounds:Number(summary.mine_rounds||0),
          totalRounds:Number(summary.cash_rounds||0)+Number(summary.mine_rounds||0)+commandTotals.rounds,
          totalBet:Number(summary.total_bet||0)+commandTotals.bet,
          totalPayout:Number(summary.total_payout||0)+commandTotals.payout,
          wins:Number(summary.wins||0)+commandTotals.wins,
          losses:Number(summary.losses||0)+commandTotals.losses,
          draws:Number(summary.draws||0)+commandTotals.draws,
          biggestWin:Math.max(Number(summary.biggest_win||0),commandTotals.biggestWin)
        } });
      } catch (error) {
        logger.error('[BGAMES_HISTORY] Could not load player history:', error.message);
        return res.status(500).json({ error: 'Could not load Barracks game history' });
      }
    });

    // Private notification inbox for the signed-in B-Games member.
    app.get('/internal/bgames/notifications/:discordId', async (req, res) => {
      if (!authenticateMarketplace(req)) return res.sendStatus(401);
      if (!await marketplaceTableReady) return res.status(503).json({ error: 'Barracks notification database unavailable' });
      const userId = String(req.params.discordId || '');
      const guildId = resolveMarketplaceGuild();
      if (!guildId) return res.status(503).json({ error: 'Barracks guild is not configured' });
      if (!/^\d{17,20}$/.test(userId)) return res.status(400).json({ error: 'Invalid Discord user ID' });
      try {
        const member = await this.guilds.cache.get(guildId)?.members.fetch(userId).catch(() => null);
        if (!member || member.user.bot) return res.status(403).json({ error: 'Barracks members only' });
        const result = await this.db.db.pool.query(
          'SELECT id,type,title,message,data,read_at,created_at FROM bgames_notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50',
          [userId]
        );
        return res.json({
          notifications: result.rows.map(row => ({ id: row.id, type: row.type, title: row.title, message: row.message, data: row.data || {}, read: Boolean(row.read_at), createdAt: row.created_at })),
          unreadCount: result.rows.filter(row => !row.read_at).length
        });
      } catch (error) {
        logger.error('[BGAMES_NOTIFICATIONS] Could not load inbox:', error.message);
        return res.status(500).json({ error: 'Could not load notifications' });
      }
    });

    app.post('/internal/bgames/notifications/:discordId/read-all', async (req, res) => {
      if (!authenticateMarketplace(req)) return res.sendStatus(401);
      if (!await marketplaceTableReady) return res.status(503).json({ error: 'Barracks notification database unavailable' });
      const userId = String(req.params.discordId || '');
      const guildId = resolveMarketplaceGuild();
      if (!guildId) return res.status(503).json({ error: 'Barracks guild is not configured' });
      if (!/^\d{17,20}$/.test(userId)) return res.status(400).json({ error: 'Invalid Discord user ID' });
      try {
        const member = await this.guilds.cache.get(guildId)?.members.fetch(userId).catch(() => null);
        if (!member || member.user.bot) return res.status(403).json({ error: 'Barracks members only' });
        const result = await this.db.db.pool.query('UPDATE bgames_notifications SET read_at=NOW() WHERE user_id=$1 AND read_at IS NULL', [userId]);
        return res.json({ success: true, markedRead: result.rowCount || 0, unreadCount: 0 });
      } catch (error) {
        logger.error('[BGAMES_NOTIFICATIONS] Could not mark inbox read:', error.message);
        return res.status(500).json({ error: 'Could not update notifications' });
      }
    });
    // Private server-authoritative settlement API for the B-Games Activity.
    app.post('/internal/bgames/wager', async (req, res) => {
      if (!authenticateMarketplace(req)) return res.sendStatus(401);
      if (!await marketplaceTableReady) return res.status(503).json({ error: 'Barracks wager database unavailable' });
      const guildId = resolveMarketplaceGuild();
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
        const guild = this.guilds.cache.get(guildId);
        if (!guild) return res.status(503).json({ error: 'Barracks guild is unavailable' });
        let member = guild.members.cache.get(userId);
        if (!member) {
          try { member = await guild.members.fetch(userId); }
          catch { return res.status(403).json({ error: 'Barracks members only' }); }
        }
        if (!member || member.user.bot) return res.status(403).json({ error: 'Barracks members only' });
        account = await getEconomyData(this, guildId, userId);
        if (!Number.isSafeInteger(Number(account?.wallet)) || Number(account.wallet) < 0) return res.status(503).json({ error: 'Could not load your Barracks wallet.' });
      }

      const pool = this.db.db.pool;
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
            [guildId,userId,Number(account.wallet),Number(account.bank)||0,JSON.stringify(account)]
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
    });


    // Read-only Barracks announcements feed for the B-Games Welcome page.
    // Channel IDs can be pinned with BGAMES_NEWS_CHANNEL_IDS; otherwise public
    // text channels with announcement/news/event/update names are discovered.
    app.get('/internal/bgames/news', async (req, res) => {
      if (!authenticateMarketplace(req)) return res.sendStatus(401);
      const guildId = resolveMarketplaceGuild();
      if (!guildId) return res.status(503).json({ error: 'Barracks guild is not configured' });
      try {
        const guild = this.guilds.cache.get(guildId);
        if (!guild) return res.status(503).json({ error: 'Barracks guild is unavailable' });
        const userId = String(req.query.userId || '');
        let isAdmin = false;
        if (userId) {
          if (!/^\d{17,20}$/.test(userId)) return res.status(400).json({ error: 'Invalid Discord user.' });
          let member = guild.members.cache.get(userId);
          if (!member) { try { member = await guild.members.fetch(userId); } catch {} }
          const allowed = (process.env.BGAMES_NEWS_ADMIN_ROLE_IDS || '1466364437622423694,1557784202844446750')
            .split(',').map(value => value.trim()).filter(Boolean);
          isAdmin = Boolean(member && allowed.some(roleId => member.roles.cache.has(roleId)));
        }
        const pinnedIds = (process.env.BGAMES_NEWS_CHANNEL_IDS || '')
          .split(',').map(value => value.trim()).filter(id => /^\d{17,20}$/.test(id));
        const channels = pinnedIds.length
          ? pinnedIds.map(id => guild.channels.cache.get(id)).filter(Boolean)
          : [...guild.channels.cache.values()].filter(channel =>
              channel.isTextBased?.() && !channel.isDMBased?.() &&
              /(announc|news|event|tournament|update|activity)/i.test(channel.name || '')
            );
        const messages = [];
        for (const channel of channels.slice(0, 12)) {
          if (!channel.isTextBased?.() || !channel.messages?.fetch) continue;
          try {
            const batch = await channel.messages.fetch({ limit: 20 });
            for (const message of batch.values()) {
              if (message.author?.bot && !message.embeds?.length && !message.attachments?.size) continue;
              const embed = message.embeds?.[0];
              const attachment = message.attachments?.first();
              const image = embed?.image?.url || embed?.thumbnail?.url ||
                (attachment?.contentType?.startsWith('image/') ? attachment.url : null);
              messages.push({
                id: message.id, channelId: channel.id, channelName: channel.name,
                content: String(message.content || embed?.description || '').slice(0, 1800),
                title: String(embed?.title || '').slice(0, 180),
                imageUrl: image || null,
                url: message.url, createdAt: message.createdAt?.toISOString?.() || new Date().toISOString(),
                author: message.member?.displayName || message.author?.globalName || message.author?.username || 'Barracks'
              });
            }
          } catch (error) {
            logger.warn('[BGAMES_NEWS] Could not read channel ' + channel.id + ': ' + error.message);
          }
        }
        messages.sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
        res.setHeader('Cache-Control', 'no-store');
        return res.json({ isAdmin, announcements: messages.slice(0, 40), channels: channels.map(channel => ({ id: channel.id, name: channel.name })) });
      } catch (error) {
        logger.error('[BGAMES_NEWS] Feed request failed:', error.message);
        return res.status(500).json({ error: 'Could not load Barracks announcements.' });
      }
    });


    // B-Games live chat bridge for one explicitly configured Barracks text channel.
    app.get('/internal/bgames/chat', async (req, res) => {
      if (!authenticateMarketplace(req)) return res.sendStatus(401);
      const guildId = resolveMarketplaceGuild();
      if (!guildId) return res.status(503).json({ error: 'Barracks guild is not configured' });
      const channelId = '1137695061501558905';
      try {
        const guild = this.guilds.cache.get(guildId);
        if (!guild) return res.status(503).json({ error: 'Barracks guild is unavailable' });
        const userId = String(req.query.userId || '');
        if (!/^\d{17,20}$/.test(userId)) return res.status(400).json({ error: 'Please sign in with your Barracks Discord account.' });
        let member = guild.members.cache.get(userId);
        if (!member) { try { member = await guild.members.fetch(userId); } catch {} }
        if (!member) return res.status(403).json({ error: 'Join the Barracks Discord server to view chat.' });
        const channel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
        if (!channel?.isTextBased?.() || !channel.messages?.fetch) return res.status(503).json({ error: 'The Barracks chat channel is unavailable.' });
        if (!channel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel)) return res.status(403).json({ error: 'You do not have permission to view this Discord channel.' });
        const after = String(req.query.after || '');
        if (after && !/^\d{17,20}$/.test(after)) return res.status(400).json({ error: 'Invalid chat cursor' });
        const batch = await channel.messages.fetch(after ? { after, limit: 50 } : { limit: 60 });
        const messages = [...batch.values()].reverse().filter(message => !message.system).map(message => ({
          id: message.id,
          author: message.embeds?.[0]?.author?.name || message.member?.displayName || message.author?.globalName || message.author?.username || 'Barracks',
          avatarUrl: message.embeds?.[0]?.author?.iconURL || message.embeds?.[0]?.author?.icon_url || message.author?.displayAvatarURL?.({ extension: 'png', size: 64 }) || null,
          content: String(message.content || message.embeds?.[0]?.description || '').slice(0, 1800),
          createdAt: message.createdAt?.toISOString?.() || new Date().toISOString()
        })).filter(message => message.content);
        res.setHeader('Cache-Control', 'no-store');
        return res.json({ messages, channelName: channel.name });
      } catch (error) {
        logger.warn('[BGAMES_CHAT] Could not read chat:', error.message);
        return res.status(503).json({ error: 'Could not load the Barracks chat channel.' });
      }
    });

    app.post('/internal/bgames/chat', async (req, res) => {
      if (!authenticateMarketplace(req)) return res.sendStatus(401);
      const guildId = resolveMarketplaceGuild();
      const userId = String(req.body?.userId || '');
      const content = String(req.body?.message || '').trim();
      if (!guildId) return res.status(503).json({ error: 'Barracks guild is not configured' });
      if (!/^\d{17,20}$/.test(userId)) return res.status(400).json({ error: 'Please sign in with your Barracks Discord account.' });
      if (!content || content.length > 1800) return res.status(400).json({ error: 'Write a message between 1 and 1800 characters.' });
      try {
        const guild = this.guilds.cache.get(guildId);
        if (!guild) return res.status(503).json({ error: 'Barracks guild is unavailable' });
        let member = guild.members.cache.get(userId);
        if (!member) { try { member = await guild.members.fetch(userId); } catch {} }
        if (!member) return res.status(403).json({ error: 'Join the Barracks Discord server to chat.' });
        const channelId = '1137695061501558905';
        const channel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
        if (!channel?.isTextBased?.() || !channel.messages?.fetch) return res.status(503).json({ error: 'The Barracks chat channel is unavailable.' });
        const memberPermissions = channel.permissionsFor(member);
        const botPermissions = channel.permissionsFor(guild.members.me);
        if (!memberPermissions?.has(PermissionFlagsBits.ViewChannel) || !memberPermissions?.has(PermissionFlagsBits.SendMessages)) {
          return res.status(403).json({ error: 'You need permission to view and send messages in this Discord channel.' });
        }
        if (!botPermissions?.has(PermissionFlagsBits.ViewChannel) || !botPermissions?.has(PermissionFlagsBits.SendMessages) || !botPermissions?.has(PermissionFlagsBits.EmbedLinks)) {
          return res.status(503).json({ error: 'Barracks-Bot needs View Channel, Send Messages, and Embed Links permissions in the chat channel.' });
        }
        const avatarUrl = member.displayAvatarURL({ extension: 'png', size: 128 });
        await channel.send({
          embeds: [{
            color: 0x287a4b,
            author: { name: member.displayName || member.user.username, icon_url: avatarUrl },
            description: content,
            footer: { text: 'Sent from Barracks B-Games' },
            timestamp: new Date().toISOString()
          }],
          allowedMentions: { parse: [] }
        });
        return res.status(201).json({ sent: true });
      } catch (error) {
        logger.warn('[BGAMES_CHAT] Could not send chat message:', error.message);
        return res.status(503).json({ error: 'Could not send your message to Discord.' });
      }
    });

    // Escrowed two-player B-Chess friendly-match wagers. Both stakes are debited
    // atomically when the invited opponent accepts; settlement is idempotent.
    app.post('/internal/bgames/chess-bet', async (req, res) => {
      if (!authenticateMarketplace(req)) return res.sendStatus(401);
      if (!await marketplaceTableReady) return res.status(503).json({ error: 'Barracks wager database unavailable' });
      const guildId = resolveMarketplaceGuild();
      const roomCode = String(req.body?.roomCode || '').toUpperCase();
      const action = String(req.body?.action || '');
      const whiteId = String(req.body?.whiteId || '');
      const blackId = String(req.body?.blackId || '');
      const bet = Number(req.body?.bet);
      const result = String(req.body?.result || '');
      if (!guildId) return res.status(503).json({ error: 'Barracks guild is not configured' });
      if (!/^[A-HJ-NP-Z2-9]{6}$/.test(roomCode) || !/^\d{17,20}$/.test(whiteId) || !/^\d{17,20}$/.test(blackId) || whiteId === blackId) return res.status(400).json({ error: 'Invalid chess wager players or room.' });
      if (!['hold','settle','refund'].includes(action)) return res.status(400).json({ error: 'Invalid chess wager action.' });
      if (action === 'hold' && (!Number.isSafeInteger(bet) || bet < 100 || bet > 250000)) return res.status(400).json({ error: 'Each player must wager between 100 and 250,000 bCash.' });
      if (action === 'settle' && !['1-0','0-1','½–½'].includes(result)) return res.status(400).json({ error: 'Invalid chess result.' });

      const guild = this.guilds.cache.get(guildId);
      if (!guild) return res.status(503).json({ error: 'Barracks guild is unavailable' });
      const pool = this.db.db.pool;
      const loadMember = async (id) => {
        let member = guild.members.cache.get(id);
        if (!member) { try { member = await guild.members.fetch(id); } catch { return null; } }
        return member && !member.user.bot ? member : null;
      };
      const updateWallet = async (client, id, delta) => {
        const key = 'global:economy:' + id;
        await client.query('INSERT INTO guilds (id,created_at) VALUES ($1,NOW()) ON CONFLICT (id) DO NOTHING',[guildId]);
        await client.query('INSERT INTO users (id,created_at) VALUES ($1,NOW()) ON CONFLICT (id) DO NOTHING',[id]);
        const economy = await client.query('SELECT data,balance FROM economy WHERE guild_id=$1 AND user_id=$2 FOR UPDATE',[guildId,id]);
        if (!economy.rows.length) throw new Error('Could not load a chess player wallet.');
        await client.query('INSERT INTO temp_data (key,value,expires_at) VALUES ($1,$2::jsonb,NULL) ON CONFLICT (key) DO NOTHING',[key,JSON.stringify(economy.rows[0].data || {})]);
        const temp = await client.query('SELECT value FROM temp_data WHERE key=$1 FOR UPDATE',[key]);
        const stored = temp.rows[0]?.value || economy.rows[0].data || {};
        const wallet = Number(stored.wallet ?? economy.rows[0].balance);
        if (!Number.isSafeInteger(wallet) || wallet < 0 || !Number.isSafeInteger(wallet + delta) || wallet + delta < 0) throw new Error(delta < 0 ? 'One of the players does not have enough bCash.' : 'Invalid chess wager payout.');
        const next = wallet + delta;
        await client.query("UPDATE economy SET balance=$3,data=jsonb_set(COALESCE(data,'{}'::jsonb),'{wallet}',to_jsonb($3::bigint),true),updated_at=NOW() WHERE guild_id=$1 AND user_id=$2",[guildId,id,next]);
        await client.query("UPDATE temp_data SET value=jsonb_set(COALESCE(value,'{}'::jsonb),'{wallet}',to_jsonb($2::bigint),true),expires_at=NULL WHERE key=$1",[key,next]);
        return next;
      };

      try {
        if (action === 'hold') {
          const [whiteMember,blackMember] = await Promise.all([loadMember(whiteId),loadMember(blackId)]);
          if (!whiteMember || !blackMember) return res.status(403).json({ error: 'Both chess players must be members of Barracks to wager bCash.' });
          const [whiteAccount,blackAccount] = await Promise.all([getEconomyData(this,guildId,whiteId),getEconomyData(this,guildId,blackId)]);
          if (!Number.isSafeInteger(Number(whiteAccount?.wallet)) || !Number.isSafeInteger(Number(blackAccount?.wallet))) return res.status(503).json({ error: 'Could not load both Barracks wallets.' });
          const client = await pool.connect();
          try {
            await client.query('BEGIN');
            await client.query("CREATE TABLE IF NOT EXISTS bgames_chess_bets (room_code VARCHAR(6) PRIMARY KEY,white_id TEXT NOT NULL,black_id TEXT NOT NULL,bet BIGINT NOT NULL,status TEXT NOT NULL DEFAULT 'held',settlement JSONB,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
            const prior = await client.query('SELECT white_id,black_id,bet,status,settlement FROM bgames_chess_bets WHERE room_code=$1 FOR UPDATE',[roomCode]);
            if (prior.rows.length) {
              const saved = prior.rows[0];
              if (saved.white_id !== whiteId || saved.black_id !== blackId || Number(saved.bet) !== bet) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This chess room already has a different wager.' }); }
              if (saved.status === 'held') { await client.query('COMMIT'); return res.json({ success:true,held:true,duplicate:true,bet }); }
              await client.query('ROLLBACK'); return res.status(409).json({ error: 'This chess wager has already been settled.' });
            }
            // Lock both economy rows in deterministic order to avoid deadlocks.
            const ids = [whiteId,blackId].sort();
            for (const id of ids) {
              await client.query('INSERT INTO guilds (id,created_at) VALUES ($1,NOW()) ON CONFLICT (id) DO NOTHING',[guildId]);
              await client.query('INSERT INTO users (id,created_at) VALUES ($1,NOW()) ON CONFLICT (id) DO NOTHING',[id]);
              await client.query('INSERT INTO economy (guild_id,user_id,balance,bank,data,updated_at) VALUES ($1,$2,0,0,$3::jsonb,NOW()) ON CONFLICT (guild_id,user_id) DO NOTHING',[guildId,id,JSON.stringify(id===whiteId?whiteAccount:blackAccount)]);
            }
            for (const id of ids) {
              const key='global:economy:'+id;
              const row=await client.query('SELECT data,balance FROM economy WHERE guild_id=$1 AND user_id=$2 FOR UPDATE',[guildId,id]);
              await client.query('INSERT INTO temp_data (key,value,expires_at) VALUES ($1,$2::jsonb,NULL) ON CONFLICT (key) DO NOTHING',[key,JSON.stringify(row.rows[0]?.data || {})]);
              const temp=await client.query('SELECT value FROM temp_data WHERE key=$1 FOR UPDATE',[key]);
              const wallet=Number((temp.rows[0]?.value || row.rows[0]?.data || {}).wallet ?? row.rows[0]?.balance);
              if (!Number.isSafeInteger(wallet) || wallet < bet) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Both players need at least '+bet.toLocaleString('en-US')+' bCash to start this wager.' }); }
            }
            for (const id of ids) await updateWallet(client,id,-bet);
            await client.query("INSERT INTO bgames_chess_bets(room_code,white_id,black_id,bet,status) VALUES($1,$2,$3,$4,'held')",[roomCode,whiteId,blackId,bet]);
            await client.query('COMMIT');
            return res.json({ success:true,held:true,bet,pot:bet*2 });
          } catch (error) { await client.query('ROLLBACK').catch(()=>{}); throw error; }
          finally { client.release(); }
        }

        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query("CREATE TABLE IF NOT EXISTS bgames_chess_bets (room_code VARCHAR(6) PRIMARY KEY,white_id TEXT NOT NULL,black_id TEXT NOT NULL,bet BIGINT NOT NULL,status TEXT NOT NULL DEFAULT 'held',settlement JSONB,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
          const found=await client.query('SELECT white_id,black_id,bet,status,settlement FROM bgames_chess_bets WHERE room_code=$1 FOR UPDATE',[roomCode]);
          if (!found.rows.length) { await client.query('COMMIT'); return res.json({ success:true,settled:false,bet:0 }); }
          const row=found.rows[0];
          if (row.white_id!==whiteId || row.black_id!==blackId) { await client.query('ROLLBACK'); return res.status(409).json({ error:'Chess wager player mismatch.' }); }
          if (row.status==='settled') { await client.query('COMMIT'); return res.json({ success:true,settled:true,duplicate:true,...(row.settlement||{}) }); }
          const amount=Number(row.bet);
          let whiteCredit=0,blackCredit=0,outcome='refunded';
          if (action==='settle' && result==='1-0') { whiteCredit=amount*2; outcome='white-won'; }
          else if (action==='settle' && result==='0-1') { blackCredit=amount*2; outcome='black-won'; }
          else { whiteCredit=amount; blackCredit=amount; }
          const ids=[whiteId,blackId].sort();
          for (const id of ids) {
            const key='global:economy:'+id;
            const rowWallet=await client.query('SELECT data,balance FROM economy WHERE guild_id=$1 AND user_id=$2 FOR UPDATE',[guildId,id]);
            if (!rowWallet.rows.length) throw new Error('Could not load a chess player wallet for payout.');
            await client.query('INSERT INTO temp_data (key,value,expires_at) VALUES ($1,$2::jsonb,NULL) ON CONFLICT (key) DO NOTHING',[key,JSON.stringify(rowWallet.rows[0].data||{})]);
            await client.query('SELECT value FROM temp_data WHERE key=$1 FOR UPDATE',[key]);
          }
          if (whiteCredit) await updateWallet(client,whiteId,whiteCredit);
          if (blackCredit) await updateWallet(client,blackId,blackCredit);
          const settlement={outcome,bet:amount,whitePayout:whiteCredit,blackPayout:blackCredit,pot:amount*2};
          await client.query("UPDATE bgames_chess_bets SET status='settled',settlement=$2::jsonb,updated_at=NOW() WHERE room_code=$1",[roomCode,JSON.stringify(settlement)]);
          await client.query('COMMIT');
          return res.json({ success:true,settled:true,...settlement });
        } catch (error) { await client.query('ROLLBACK').catch(()=>{}); throw error; }
        finally { client.release(); }
      } catch (error) {
        logger.error('[BGAMES_CHESS_BET] Settlement failed:',error.message);
        return res.status(500).json({ error:'Could not settle the B-Chess wager safely.' });
      }
    });

    app.post('/internal/marketplace/announce-purchase', async (req, res) => {
      if (!authenticateMarketplace(req)) return res.sendStatus(401);
      if (!await marketplaceTableReady) return res.status(503).json({ error: 'Marketplace database unavailable' });
      const guildId = resolveMarketplaceGuild();
      if (!guildId) return res.status(503).json({ error: 'Marketplace guild is not configured' });
      const key = String(req.body?.idempotencyKey || '');
      const buyer = String(req.body?.buyerName || '').trim().slice(0, 80);
      const character = String(req.body?.characterName || '').trim().slice(0, 80);
      const buyerId = String(req.body?.buyerId || '');
      const characterId = String(req.body?.characterId || '');
      const price = Number(req.body?.priceBcash);
      const profileSlug = String(req.body?.profileSlug || '').trim();
      if (!/^[\w:-]{8,128}$/.test(key) || !buyer || !character || !/^\d{17,20}$/.test(buyerId) || !/^\d{17,20}$/.test(characterId) || !Number.isSafeInteger(price) || price < 1 || !/^[a-zA-Z0-9_-]{1,80}$/.test(profileSlug)) {
        return res.status(400).json({ error: 'Invalid purchase announcement data' });
      }
      const clean = value => value.replace(/[\r\n\x00-`*_~|<>]/g, '').slice(0, 80);
      const guild = this.guilds.cache.get(guildId);
      if (!guild) return res.status(503).json({ error: 'Barracks guild is unavailable' });
      try {
        let channel = guild.channels.cache.find(item => item.type === ChannelType.GuildText && item.name === '🤝・bfriends');
        if (!channel) {
          channel = await guild.channels.create({
            name: '🤝・bfriends',
            type: ChannelType.GuildText,
            topic: 'Automatic announcements for completed Barracks Friends Market purchases.',
            permissionOverwrites: [
              { id: guild.roles.everyone.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory], deny: [PermissionFlagsBits.SendMessages] },
              { id: this.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.ReadMessageHistory] }
            ]
          });
        }
        const reserved = await this.db.db.pool.query(
          'INSERT INTO marketplace_announcements (idempotency_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING idempotency_key',
          [key]
        );
        if (!reserved.rowCount) return res.json({ success: true, duplicate: true });
        try {
          const [buyerMember, characterMember] = await Promise.all([
            guild.members.fetch(buyerId),
            guild.members.fetch(characterId)
          ]);
          const amount = new Intl.NumberFormat('en-PH').format(price);
          const avatarUrl = characterMember.displayAvatarURL({ extension: 'png', size: 256 });
          const card = new ContainerBuilder()
            .setAccentColor(0x3D7A4A)
            .addSectionComponents(new SectionBuilder()
              .addTextDisplayComponents(new TextDisplayBuilder().setContent(
                '## 🎉 FRIEND PURCHASED!\n' +
                '<@' + buyerId + '> successfully bought <@' + characterId + '>!\n\n' +
                '💰 **Purchase price:** ₱' + amount + '\n' +
                '🏪 **Marketplace:** Barracks Friends Market\n\n' +
                '🔗 [**View member profile**](https://barracks-friends.up.railway.app/' + encodeURIComponent(profileSlug) + ')'
              ))
              .setThumbnailAccessory(new ThumbnailBuilder().setURL(avatarUrl)))
            .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small))
            .addTextDisplayComponents(new TextDisplayBuilder().setContent('*BARRACKS • FRIENDS MARKET*'));
          await channel.send({ components: [card], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } });
          return res.json({ success: true, channelId: channel.id });
        } catch (sendError) {
          await this.db.db.pool.query('DELETE FROM marketplace_announcements WHERE idempotency_key = $1', [key]).catch(() => {});
          throw sendError;
        }
      } catch (error) {
        logger.error('[MARKETPLACE_API] Purchase announcement failed:', error.message);
        return res.status(500).json({ error: 'Could not send purchase announcement' });
      }
    });

    app.post('/internal/marketplace/transfer', async (req, res) => {
      if (!authenticateMarketplace(req)) return res.sendStatus(401);
      if (!await marketplaceTableReady) return res.status(503).json({ error: 'Marketplace database unavailable' });

      const guildId = resolveMarketplaceGuild();
      const buyerId = String(req.body?.buyerId || '');
      const sellerId = String(req.body?.sellerId || '');
      const amount = Number(req.body?.amount);
      const idempotencyKey = String(req.body?.idempotencyKey || '');

      if (!guildId) return res.status(503).json({ error: 'Marketplace guild is not configured' });
      if (!/^\d{17,20}$/.test(buyerId) || !/^\d{17,20}$/.test(sellerId) || buyerId === sellerId) {
        return res.status(400).json({ error: 'Invalid buyer or seller' });
      }
      if (!Number.isSafeInteger(amount) || amount <= 0) {
        return res.status(400).json({ error: 'Invalid purchase amount' });
      }
      if (!/^[A-Za-z0-9:_-]{8,128}$/.test(idempotencyKey)) {
        return res.status(400).json({ error: 'Invalid idempotency key' });
      }

      try {
        const guild = this.guilds.cache.get(guildId);
        const [buyerMember, sellerMember] = await Promise.all([
          guild.members.fetch(buyerId),
          guild.members.fetch(sellerId)
        ]);
        if (!buyerMember || !sellerMember || buyerMember.user.bot || sellerMember.user.bot) {
          return res.status(403).json({ error: 'Barracks members only' });
        }
      } catch {
        return res.status(403).json({ error: 'Both buyer and seller must be members of Barracks' });
      }

      // Read the same global economy records used by b!bcash. These are the authoritative wallets.
      const [buyerEconomy, sellerEconomy] = await Promise.all([
        getEconomyData(this, guildId, buyerId),
        getEconomyData(this, guildId, sellerId)
      ]);
      for (const [userId, account] of [[buyerId, buyerEconomy], [sellerId, sellerEconomy]]) {
        if (!Number.isSafeInteger(Number(account?.wallet)) || Number(account.wallet) < 0) {
          return res.status(500).json({ error: 'Could not read a valid Barracks wallet for ' + userId });
        }
      }
      const pool = this.db.db.pool;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const prior = await client.query(
          `SELECT guild_id, buyer_id, seller_id, amount, buyer_wallet_after, seller_wallet_after, platform_fee_bcash
           FROM marketplace_transfers WHERE idempotency_key = $1`,
          [idempotencyKey]
        );
        if (prior.rows.length) {
          const saved = prior.rows[0];
          if (saved.guild_id !== guildId || saved.buyer_id !== buyerId ||
              saved.seller_id !== sellerId || Number(saved.amount) !== amount) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Idempotency key already used for a different transfer' });
          }
          await client.query('COMMIT');
          return res.status(200).json({
            success: true, duplicate: true,
            buyerWallet: Number(saved.buyer_wallet_after),
            sellerWallet: Number(saved.seller_wallet_after),
            platformFee: Number(saved.platform_fee_bcash || 0)
          });
        }

        await client.query(
          `INSERT INTO guilds (id, created_at) VALUES ($1, CURRENT_TIMESTAMP)
           ON CONFLICT (id) DO NOTHING`,
          [guildId]
        );
        for (const [userId, account] of [[buyerId, buyerEconomy], [sellerId, sellerEconomy]]) {
          await client.query(
            `INSERT INTO users (id, created_at) VALUES ($1, CURRENT_TIMESTAMP)
             ON CONFLICT (id) DO NOTHING`,
            [userId]
          );
          const wallet = Number(account.wallet);
          const accountJson = JSON.stringify(account);
          await client.query(
            `INSERT INTO economy (guild_id, user_id, balance, bank, data, updated_at)
             VALUES ($1, $2, $3, $4, $5::jsonb, CURRENT_TIMESTAMP)
             ON CONFLICT (guild_id, user_id) DO UPDATE
             SET balance = EXCLUDED.balance, bank = EXCLUDED.bank,
                 data = EXCLUDED.data, updated_at = CURRENT_TIMESTAMP`,
            [guildId, userId, wallet, Number(account.bank) || 0, accountJson]
          );
          await client.query(
            `INSERT INTO temp_data (key, value, expires_at)
             VALUES ($1, $2::jsonb, NULL)
             ON CONFLICT (key) DO NOTHING`,
            [`global:economy:${userId}`, accountJson]
          );
        }
        // The wallets as they are now. The ones loaded above may have changed before this transaction began.
        const wallets = await client.query(
          `SELECT key, value->>'wallet' AS wallet FROM temp_data WHERE key = ANY($1::varchar[]) ORDER BY key FOR UPDATE`,
          [[`global:economy:${buyerId}`, `global:economy:${sellerId}`]]
        );
        const walletOf = new Map(wallets.rows.map((row) => [row.key, Number(row.wallet) || 0]));
        const accounts = await client.query(
          `SELECT user_id, data, balance
           FROM economy
           WHERE guild_id = $1 AND user_id = ANY($2::varchar[])
           ORDER BY user_id
           FOR UPDATE`,
          [guildId, [buyerId, sellerId]]
        );
        const byId = new Map(accounts.rows.map((row) => [row.user_id, row]));
        const buyer = byId.get(buyerId);
        const seller = byId.get(sellerId);
        if (!buyer || !seller) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: 'Buyer or seller has no Barracks economy account yet' });
        }

        const buyerWallet = walletOf.get(`global:economy:${buyerId}`);
        const sellerWallet = walletOf.get(`global:economy:${sellerId}`);
        if (buyerWallet < amount) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: 'Insufficient wallet funds', wallet: buyerWallet });
        }
        const buyerAfter = buyerWallet - amount;
        const platformFee = 0;
        const sellerProceeds = amount;
        const sellerAfter = sellerWallet + sellerProceeds;
        if (!Number.isSafeInteger(sellerAfter)) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: 'Seller wallet would exceed the safe balance limit' });
        }

        for (const [userId, nextWallet] of [[buyerId, buyerAfter], [sellerId, sellerAfter]]) {
          await client.query(
            `UPDATE economy
             SET balance = $3,
                 data = jsonb_set(COALESCE(data, '{}'::jsonb), '{wallet}', to_jsonb($3::bigint), true),
                 updated_at = NOW()
             WHERE guild_id = $1 AND user_id = $2`,
            [guildId, userId, nextWallet]
          );
          await client.query(
            `UPDATE temp_data
             SET value = jsonb_set(COALESCE(value, '{}'::jsonb), '{wallet}', to_jsonb($2::bigint), true)
             WHERE key = $1`,
            [`global:economy:${userId}`, nextWallet]
          );
        }
        await client.query(
          `INSERT INTO marketplace_transfers
           (idempotency_key, guild_id, buyer_id, seller_id, amount, buyer_wallet_after, seller_wallet_after, platform_fee_bcash)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [idempotencyKey, guildId, buyerId, sellerId, amount, buyerAfter, sellerAfter, platformFee]
        );
        await client.query('COMMIT');
        logger.info('[MARKETPLACE_API] Purchase transfer completed', {
          guildId, buyerId, sellerId, amount, idempotencyKey
        });
        return res.status(200).json({
          success: true, duplicate: false,
          buyerWallet: buyerAfter, sellerWallet: sellerAfter, platformFee
        });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        logger.error('[MARKETPLACE_API] Purchase transfer failed:', error.message);
        return res.status(500).json({ error: 'Purchase transfer failed safely; no transfer was committed' });
      } finally {
        client.release();
      }
    });

    // Serve the Barracks-Bot website from the same Express service.
    app.use(express.static(new URL('../public/', import.meta.url).pathname));

    // Public, read-only status and slash-command directory for the website.
    app.get('/api/status', (req, res) => {
      const commands = Array.from(this.commands?.values?.() || [])
        .filter(command => !command.prefixOnly)
        .map(command => ({
          name: command.data?.name,
          description: command.data?.description || 'Barracks-Bot command'
        }))
        .filter(command => command.name)
        .sort((a, b) => a.name.localeCompare(b.name));

      const clientId = this.config.bot.clientId;
      const inviteUrl = clientId
        ? `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&scope=bot%20applications.commands`
        : null;

      res.status(200).json({
        online: this.isReady(),
        guildCount: this.guilds?.cache?.size ?? 0,
        commandCount: commands.length,
        commands,
        inviteUrl,
        discordClientId: clientId || null,
        updatedAt: new Date().toISOString()
      });
    });

    app.get('/health', (req, res) => {
      const dbStatus = this.db?.getStatus?.() || { isDegraded: 'unknown' };
      const status = {
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        database: {
          connected: dbStatus.connectionType !== 'none',
          degraded: dbStatus.isDegraded,
          type: dbStatus.connectionType
        }
      };
      res.status(200).json(status);
    });

    app.get('/ready', (req, res) => {
      const dbStatus = this.db?.getStatus?.() || { isDegraded: true, connectionType: 'none' };
      const isReady = this.isReady() && !dbStatus.isDegraded;

      const metrics = {
        guildCount: this.guilds?.cache?.size ?? 0,
        commandCount: this.commands?.size ?? 0,
        database: {
          mode: dbStatus.connectionType,
          degraded: dbStatus.isDegraded,
          degradedReason: dbStatus.degradedReason ?? null,
        },
        schemaVersion: EXPECTED_SCHEMA_VERSION,
        schemaLabel: EXPECTED_SCHEMA_LABEL,
      };

      if (isReady) {
        return res.status(200).json({
          ready: true,
          message: 'Bot is ready',
          metrics,
        });
      }

      res.status(503).json({
        ready: false,
        reason: !this.isReady() ? 'Bot not Ready' : 'Database degraded',
        metrics,
      });
    });

    app.get('/', (req, res) => {
      res.status(200).json({ 
        message: 'TitanBot System Online',
        version: pkg.version,
        timestamp: new Date().toISOString()
      });
    });

    const startServer = (port, attempt = 0) => {
      let hasStartedListening = false;
      const server = app.listen(port, host, () => {
        hasStartedListening = true;
        this.webServer = server;
        startupLog(`✅ Web Server running on ${host}:${port}`);
        startupLog(`Health endpoint: http://${host}:${port}/health`);
        startupLog(`Ready endpoint: http://${host}:${port}/ready`);
      });

      server.on('error', (error) => {
        const errorCode = error?.code || 'UNKNOWN_ERROR';
        const errorMessage = error?.message || 'Unknown server error';

        if (!hasStartedListening && errorCode === 'EADDRINUSE' && attempt < maxPortRetryAttempts) {
          const nextPort = port + 1;
          startupLog(`Port ${port} is already in use. Trying port ${nextPort}...`);
          setTimeout(() => startServer(nextPort, attempt + 1), 250);
          return;
        }

        if (hasStartedListening && errorCode === 'EADDRINUSE') {
          logger.warn(`Web server reported a duplicate bind warning on ${host}:${port}, but the bot remains online.`);
          return;
        }

        logger.error(`❌ Web server error on port ${port} (${errorCode}): ${errorMessage}`);

        if (!hasStartedListening) {
          process.exit(1);
        }
      });
    };

    startServer(configuredPort, 0);
  }

  setupCronJobs() {
    cron.schedule('* * * * *', runSafeTask('giveaway_check', () => checkGiveaways(this)));
    cron.schedule('* * * * *', runSafeTask('barracks_lotto_draws', () => runLottoDraws(this)));
    cron.schedule('*/15 * * * *', runSafeTask('counter_update', () => this.updateAllCounters()));
    cron.schedule('* * * * *', runSafeTask('calendar_reminders', () => processCalendarReminders(this)));
    cron.schedule('0 0 1 * *', runSafeTask('calendar_monthly_publish', () => refreshCalendars(this)), { timezone: 'Asia/Manila' });
    cron.schedule('0 0 * * *', runSafeTask('donation_expiry_check', () => checkDonationExpirations(this)), {
      timezone: 'Asia/Manila',
    });
    cron.schedule('0 0 * * *', runSafeTask('birthday_role_sync', () => checkBirthdays(this)), {
      timezone: 'Asia/Manila',
    });
  }

  async updateAllCounters() {
    if (!this.db) {
      logger.warn('Database not available for counter updates');
      return;
    }
    
    for (const [guildId, guild] of this.guilds.cache) {
      try {
        const counters = await getServerCounters(this, guildId);
        const validCounters = [];
        const orphanedCounters = [];
        
        for (const counter of counters) {
          if (counter && counter.type && counter.channelId && counter.enabled !== false) {
            const channel = guild.channels.cache.get(counter.channelId);
            if (channel) {
              validCounters.push(counter);
              await updateCounter(this, guild, counter);
            } else {
              orphanedCounters.push(counter);
              logger.info(`Removing orphaned counter ${counter.id} (type: ${counter.type}, deleted channel: ${counter.channelId}) from guild ${guildId}`);
            }
          }
        }
        
        // Save cleaned counters if any were orphaned
        // Save cleaned counters if any were orphaned
        if (orphanedCounters.length > 0) {
          await saveServerCounters(this, guildId, validCounters);
          logger.info(`Cleaned up ${orphanedCounters.length} orphaned counter(s) from guild ${guildId} during scheduled update`);
        }
      } catch (error) {
        logger.error(`Error updating counters for guild ${guildId}:`, error);
      }
    }
  }

  async loadHandlers() {
    startupLog('Loading handlers...');
    const handlers = [
      { path: 'events', type: 'default', required: true },
      { path: 'interactions', type: 'default', required: true }
    ];

    for (const handler of handlers) {
      try {
        startupLog(`Loading handler: ${handler.path}`);
        const module = await import(`./handlers/loaders/${handler.path}.js`);
        const loaderFn = handler.type.startsWith('named:')
          ? module[handler.type.split(':')[1]]
          : module.default;

        if (typeof loaderFn === 'function') {
          await loaderFn(this);
          startupLog(`✅ Loaded ${handler.path}`);
        } else {
          throw new Error(`Invalid loader export from ${handler.path}`);
        }
      } catch (error) {
        if (handler.required) {
          logger.error(`❌ Failed to load required handler ${handler.path}:`, error.message);
          throw error;
        } else if (error.code !== 'MODULE_NOT_FOUND') {
          logger.warn(`⚠️  Failed to load optional handler ${handler.path}:`, error.message);
        }
      }
    }
  }

  async registerCommands() {
    try {
      await registerSlashCommands(this, { clientId: this.config.bot.clientId });
    } catch (error) {
      logger.error('Error registering commands:', error);
    }
  }

  async shutdown(reason = 'UNKNOWN') {
    shutdownLog(`Bot is shutting down (${reason})...`);
    logger.info(`\n${'='.repeat(60)}`);
    logger.info(`🛑 Graceful Shutdown Initiated (${reason})`);
    logger.info(`${'='.repeat(60)}`);

    try {
      
      logger.info('Stopping cron jobs...');
      cron.getTasks().forEach(task => task.stop());
      logger.info('✅ Cron jobs stopped');

      logger.info('Stopping music players...');
      await shutdownMusic(this);
      logger.info('✅ Music players stopped');

      if (this.webServer) {
        logger.info('Closing web server...');
        await new Promise((resolve) => this.webServer.close(resolve));
        logger.info('✅ Web server closed');
      }

      // Close database connection
      // Close database connection
      if (this.db && this.db.db) {
        logger.info('Closing database connection...');
        try {
          if (this.db.db.pool) {
            await this.db.db.pool.end();
            logger.info('✅ Database connection closed');
          }
        } catch (error) {
          logger.warn('Error closing database pool:', error.message);
        }
      }

      logger.info('Destroying Discord client...');
      if (this.isReady()) {
        try {
          this.destroy();
          logger.info('✅ Discord client destroyed');
        } catch (error) {

          logger.warn('Discord client destroy warning (non-critical):', error.message);
        }
      }

      logger.info('✅ Graceful shutdown complete');
  shutdownLog('Bot stopped successfully.');
      process.exit(0);
    } catch (error) {
      logger.error('Error during graceful shutdown:', error);
      process.exit(1);
    }
  }
}

try {
  const bot = new TitanBot();
  
  const setupShutdown = () => {
    process.on('SIGTERM', () => bot.shutdown('SIGTERM'));
    process.on('SIGINT', () => bot.shutdown('SIGINT'));
    
    process.on('uncaughtException', (error) => {
      // Process state may be corrupt after an uncaught throw; log and shut down cleanly.
      handleTaskError('uncaught_exception', error, { fatal: true });
      bot.shutdown('UNCAUGHT_EXCEPTION');
    });

    process.on('unhandledRejection', (reason) => {
      const code = reason?.code;
      if (code === 10062 || code === 40060 || code === 50027) {
        logger.warn('Recoverable Discord interaction rejection:', reason?.message || reason);
        return;
      }
      if (reason?.message?.includes('Queue is empty')) {
        return;
      }

      // A stray rejection is a bug to fix, not a reason to take the bot down.
      // Log loudly with full context; the central task handler categorizes it.
      handleTaskError('unhandled_rejection', reason instanceof Error ? reason : new Error(String(reason)), {
        errorCode: ErrorCodes.UNHANDLED_REJECTION,
      });
    });
  };
  
  setupShutdown();
  bot.start().catch((error) => {
    logger.error('Fatal error during bot startup:', error);
    bot.shutdown('STARTUP_ERROR');
  });
} catch (error) {
  logger.error('Fatal error during bot startup:', error);
  process.exit(1);
}

export default TitanBot;