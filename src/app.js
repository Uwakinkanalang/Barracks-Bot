import 'dotenv/config';
import { Client, Collection, GatewayIntentBits, Partials, ChannelType, PermissionFlagsBits, ContainerBuilder, TextDisplayBuilder, SectionBuilder, ThumbnailBuilder, SeparatorBuilder, SeparatorSpacingSize, MessageFlags } from 'discord.js';
import { REST } from '@discordjs/rest';
import express from 'express';
import cron from 'node-cron';
import { timingSafeEqual } from 'node:crypto';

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
import pkg from '../package.json' with { type: 'json' };
import { EXPECTED_SCHEMA_VERSION, EXPECTED_SCHEMA_LABEL } from './config/database/schemaVersion.js';
import { registerDashboardRoutes } from './web/dashboard.js';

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
                '**' + clean(buyer) + '** successfully bought **' + clean(character) + '**!\n\n' +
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
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = NULL`,
            [`global:economy:${userId}`, accountJson]
          );
        }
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

        const buyerWallet = Number(buyer.data?.wallet ?? buyer.balance);
        const sellerWallet = Number(seller.data?.wallet ?? seller.balance);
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