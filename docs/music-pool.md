# Barracks Music Pool (feature branch)

The pool lets Barracks Music and Barracks-Bot share the same `b!play <query>` entry point while a durable PostgreSQL lease elects one bot per guild voice session.

## Required setup

1. Use the **same PostgreSQL database connection URL** for both bots in Railway as `MUSIC_POOL_DATABASE_URL`.
2. Set `MUSIC_POOL_DATABASE_URL` on Barracks Music and Barracks-Bot to the same Neon/PostgreSQL database.
3. Deploy both pool-enabled feature builds only after both clients are configured.
4. Keep the URL secret. Do not commit it to GitHub.

The coordinator creates `barracks_music_pool_sessions` automatically. Per-guild advisory locks serialize claims; a 30-second lease is refreshed every 8 seconds while the owning bot has a live Riffy player. A stale bot's lease expires so the other bot can take over.

## Preferred / fallback behavior

Barracks Music handles `b!play` immediately. Barracks-Bot uses a short fallback delay. Barracks-Bot waits 1.6 seconds before claiming, then retries for up to 40 seconds so it can take over after Barracks Music's lease expires. If a session is already owned by one bot, the other bot consumes the duplicate command without joining or adding a second queue.

The pool is intentionally disabled when `MUSIC_POOL_DATABASE_URL` is absent. Do not enable both bots' pool command handlers until they point at the same database.
