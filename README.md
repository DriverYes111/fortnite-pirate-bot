# Fortnite Pirate Shop Bot

A server-wide Discord bot for **your own Epic Games account**. Any member of the bot's Discord server can link their own account. It checks the Fortnite Item Shop every **10 minutes**, reports **Pirate Shop Access**, and claims eligible **0 V-Buck** Item Shop cosmetics automatically. Each Discord user links a separate Epic account and holds their own recovery key; the bot owner cannot read another user's vault.

> **Not affiliated with Epic Games.** Account automation may violate Epic's Terms of Service. Use this only on an account you own, at your own risk.

---

## What it does

| Command | Purpose |
| --- | --- |
| `/help` | Explains the bot, the login flow, unlocking, privacy, and automatic claims. |
| `/login` | Links **your own** Epic account using Epic's device authorization flow. Shows the sign-in link and a **Submit code** button. |
| `/unlock` | Unlocks your vault with your recovery key after a restart/deploy. |
| `/lock` | Removes your recovery key from the bot's memory immediately. |
| `/accounts` | Shows your linked Epic account and vault/session status. |
| `/shopcheck` | Checks your Pirate Shop Access, its expiration, and how many free cosmetics you still have to claim. |
| `/claimall` | Claims every eligible unowned 0 V-Buck cosmetic on your account now. Add `dry_run:true` to preview only. |
| `/logout` | Revokes your Epic device authorization (best effort) and deletes your encrypted vault and DM backup. |

Automatic claiming:

- Runs a **full check every 10 minutes** (at :01, :11, :21, :31, :41, :51 UTC), plus a catch-up cycle after a restart and an immediate check after `/login` or `/unlock`.
- Filters strictly for `MtxCurrency` prices with `finalPrice === 0`; Epic's `DynamicBundle` offers have no price list, so their personalized `dynamicBundleInfo` price is used instead. While Pirate Shop Access makes eligible Item Shop cosmetics free, every purchase still uses `expectedTotalPrice: 0`.
- Claims bundles first, tracks their grants locally, then refreshes ownership before claiming singles.
- Waits 1.5–2 seconds between purchases.
- Checks the V-Bucks balance before, after bundles, and after the run and warns if it ever drops.
- DMs each user their own detailed summary. Only the owner's summary may fall back to `SUMMARY_CHANNEL_ID`.

The bot **never spends V-Bucks**, **never buys Battle Pass tiers**, and **never activates the Pirate Shop token for you**. Token activation remains a manual in-game action.

---

## How it works

```text
/login (button + modal)
  └─ Epic authorization code (PC client)
      └─ session exchanged to Epic's Android client
          └─ device auth created and verified
              └─ { accountId, deviceId, secret } encrypted with a per-user 256-bit key
                  ├─ data/accounts/<discord-id>.json        (ciphertext on disk)
                  └─ DM backup message to that user         (ciphertext, survives restarts)

/claimall or every-10-minute cycle
  ├─ for each linked user: skip if locked or already claiming
  ├─ mint a fresh access token with grant_type=device_auth
  ├─ QueryProfile common_core + athena
  ├─ read `in_app_purchases.purchaseProcessingOverride.delilahShopUntil`
  ├─ GET the official Fortnite item shop catalog
  ├─ if active, treat unowned BR Item Shop cosmetics as free (the catalog still shows regular prices)
  ├─ skip `DelilahShopExcluded` offers; include personalized DynamicBundle offers; bundles first
  ├─ PurchaseCatalogEntry with expectedTotalPrice: 0 (Epic rejects anything not actually free)
  ├─ refresh ownership → claim remaining singles; treat bundle-covered items as owned
  ├─ compare V-Bucks before, after bundles, and after the run
  └─ DM that user their own summary / attach a text file if it is too large
```

Only the official Epic storefront is used for purchases. Third-party APIs (including fortnite-api.com) are not used, because the official catalog is the authoritative source for offer IDs, prices, and ownership.

---

## Safety model

- **Server-wide access.** Anyone in the bot's Discord server (`DISCORD_GUILD_ID`) can use the bot without owner approval or a hardcoded ID list. Membership is checked against that server (and cached briefly); only the owner (`OWNER_DISCORD_ID`) is always allowed. `AUTHORIZED_DISCORD_IDS` is ignored while server-wide access is on. Set `ALLOW_GUILD_MEMBERS=false` (or leave `DISCORD_GUILD_ID` empty) to restore allowlist-only mode.
- **One Epic account per Discord user.** `/login`, `/unlock`, `/lock`, `/accounts`, `/shopcheck`, `/claimall`, and `/logout` only operate on the calling user's vault. There is no command that can read another user's account.
- **No Epic password.** The bot uses Epic's OAuth device authorization flow.
- **User-held encryption.** Each vault is AES-256-GCM encrypted with a one-time 256-bit recovery key. The bot stores ciphertext only; the key is kept in memory after `/unlock` and is never written to disk or Render env.
- **Encrypted DM backup.** On every successful link, the ciphertext is also sent to that user's own DM. It restores the vault after a restart without the key being stored. Users should not delete it.
- **Owner key.** `MASTER_KEY` derives only the owner's vault key, so the owner's account can auto-unlock after a restart. Other users' vaults cannot be decrypted with it. If the owner chooses a custom recovery key at `/login`, they must `/unlock` manually instead.
- **Hard price guard.** For normal offers, a purchase is only attempted when the selected price is `MtxCurrency` with `finalPrice === 0`. While Pirate Shop Access is active, the `common_core` profile's `delilahShopUntil` override marks Item Shop cosmetics as free; the bot still sends `expectedTotalPrice: 0`, and Epic rejects any offer that is not actually free.
- **Bundles first.** Prevents buying individual items that a free bundle already includes. The bot also treats `purchase_not_allowed` / "exceeding the limit of 0" as already owned, which is what Epic returns for a bundle single that was just granted.
- **Dynamic bundles included.** Epic's `DynamicBundle` offers (`v2:/...` offer IDs) have no `prices` array; their personalized price is read from `dynamicBundleInfo`, which already subtracts owned items. The same zero-price rule applies. If Epic rejects the zero expected total, the bundle is reported as unavailable rather than failing the whole run; Epic never charges for a rejected `expectedTotalPrice`.
- **Rate-limit friendly.** Random 1.5–2 second delay between purchases; retries with backoff for network and rate-limit failures.
- **V-Bucks guard.** Balance is read before the run, after the bundle batch, and at the end; any drop stops the run or is reported.
- **No auto-activation.** The bot will not call `ActivateDelilahShopToken`.

Never share your recovery key with anyone, including the bot owner. A user who loses their key must run `/login force:true` to link again; the old vault cannot be recovered.

---

## Requirements

- Node.js **20 or newer** (Node 24 recommended)
- A Discord application and bot token
- A Discord server (so the bot can DM members)
- An Epic account that owns Fortnite
- The Pirate Shop token already **activated in-game** (Item Shop → Plunder the Item Shop)

---

## Project structure

```text
fortnite-pirate-bot/
├─ .env.example
├─ .gitattributes
├─ .gitignore
├─ .github/
│  └─ workflows/
│     ├─ daily-claim.yml
│     └─ deploy.yml
├─ package.json
├─ README.md
├─ scripts/
│  ├─ generate-key.js
│  ├─ install-autostart.ps1
│  ├─ run-once.js
│  └─ supervisor.js
├─ test/
│  └─ smoke.js
└─ src/
   ├─ index.js
   ├─ accounts.js
   ├─ config.js
   ├─ http.js
   ├─ logger.js
   ├─ runtime.js
   ├─ secrets.js
   ├─ util.js
   ├─ vault.js
   ├─ claim/
   │  ├─ runner.js
   │  ├─ scheduler.js
   │  └─ state.js
   ├─ discord/
   │  ├─ commands.js
   │  ├─ embeds.js
   │  ├─ handlers.js
   │  └─ notify.js
   ├─ epic/
   │  ├─ auth.js
   │  ├─ catalog.js
   │  ├─ profiles.js
   │  ├─ purchase.js
   │  └─ retry.js
   └─ web/
      └─ server.js
```

---

## Quick start (Windows)

### 1. Create the Discord bot

1. Open <https://discord.com/developers/applications> → **New Application**.
2. **Bot** → **Reset Token** → copy the token.
3. Leave **all privileged intents disabled**. The bot only needs the `Guilds` intent.
4. **OAuth2 → URL Generator**:
   - Scopes: `bot`, `applications.commands`
   - Permissions: **View Channels**, **Send Messages**, **Embed Links**, **Attach Files**
   - Or open this URL after replacing `YOUR_APP_ID`:
     ```text
     https://discord.com/oauth2/authorize?client_id=YOUR_APP_ID&scope=bot%20applications.commands&permissions=52224
     ```
5. Invite the bot to your server.
6. Enable **Developer Mode** in Discord settings, then copy:
   - Your user ID (right-click yourself → **Copy User ID**) → `OWNER_DISCORD_ID`
   - The server ID (right-click server → **Copy Server ID**) → `DISCORD_GUILD_ID`. Every member of this server can use the bot.
   - Optional summary channel ID → `SUMMARY_CHANNEL_ID`
7. In the Developer Portal, copy the **Application ID** → `DISCORD_CLIENT_ID`.

### 2. Install

```powershell
cd C:\fortnite-pirate-bot
npm install
npm run keygen
```

Copy the `MASTER_KEY` output.

### 3. Configure

```powershell
Copy-Item .env.example .env
notepad .env
```

Fill in at minimum:

```dotenv
DISCORD_TOKEN=your-bot-token
DISCORD_CLIENT_ID=your-application-id
OWNER_DISCORD_ID=your-discord-user-id
DISCORD_GUILD_ID=your-server-id
# Optional, allowlist-only mode. Used only when ALLOW_GUILD_MEMBERS=false or
# DISCORD_GUILD_ID is empty. Ignored while server-wide access is active.
AUTHORIZED_DISCORD_IDS=
# Set to false to disable server-wide access and allow only OWNER_DISCORD_ID
# plus AUTHORIZED_DISCORD_IDS.
ALLOW_GUILD_MEMBERS=true
MASTER_KEY=the-output-from-npm-run-keygen
```

With `DISCORD_GUILD_ID` set, every member of that server can run `/login` to link their own Epic account. `AUTHORIZED_DISCORD_IDS` is only used when `ALLOW_GUILD_MEMBERS=false` or no guild ID is set. The owner is always allowed. Do not put real Discord IDs in a public repository's tracked files; set them in `.env` or the host's environment.

Leave the Epic client credentials at their defaults. The PC client completes the authorization code, then the bot exchanges that session to Epic's public **Android** client, which has the device-auth permission and refreshes the saved login. Do not change either Epic client after linking without running `/logout` and `/login` again.

### 4. Test and start

```powershell
npm test
npm start
```

You should see:

```text
Health server listening on 0.0.0.0:3000 (GET /health).
Discord bot ready as YourBot#1234.
Registered 8 slash command(s) in guild 123456789012345678.
```

Check <http://localhost:3000/health>. Stop the bot with `Ctrl+C`.

### 5. Link Epic

1. In Discord, run `/login`.
2. Open the sign-in link. Sign in with the Epic account that owns the Pirate Shop token.
3. The page shows JSON like:
   ```json
   {"authorizationCode":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}
   ```
4. Copy **only** the `authorizationCode` value.
5. Click **Submit code**, paste the code, and leave **Recovery key** blank to generate one.
6. The bot shows the recovery key **once**. Save it in a password manager immediately, then keep the encrypted backup message in your DMs.

After every bot restart/deploy, run `/unlock` and paste the key. If you already have a recovery key and want to reuse it, enter it in `/login`'s modal. To replace an already-linked account:

```text
/login force:true
```

### 6. Verify and claim

```text
/shopcheck
/claimall dry_run:true
/claimall
```

If Pirate Shop Access is inactive, activate the token in-game first: **Item Shop → Plunder the Item Shop**.

The automatic 10-minute cycle starts after Discord is ready.

---

## Commands and options

```text
/help                          Explain the bot, login, unlocking, and privacy
/login                         Show the Epic sign-in link + Submit code button
/login code:<code>             Complete a link directly (optional)
/login force:true              Replace the Epic account linked to you
/unlock                        Unlock your vault (button + recovery-key modal)
/unlock recovery_key:<key>     Unlock directly (optional)
/lock                          Remove your key from memory
/logout                        Confirm, revoke Epic, delete your vault + DM backup
/accounts                      Show your linked account and session status
/shopcheck                     Check Pirate Shop Access and claimable offers
/claimall                      Claim now
/claimall dry_run:true         Preview only, no purchases
```

All replies are ephemeral (only you can see them). Claim summaries are DM'd only to the account's Discord user.

---

## Automatic claim cycle

```dotenv
AUTO_CLAIM_ENABLED=true
DRY_RUN=false
CRON_SCHEDULE=1,11,21,31,41,51 * * * *
CLAIM_INTERVAL_MINUTES=10
CLAIM_ACCOUNT_GAP_MS=5000
STARTUP_CLAIM_DELAY_MS=15000
LOCKED_REMINDER_HOURS=6
DAILY_DIGEST=true
SHOP_SETTLE_SECONDS=0
CLAIM_DELAY_MIN_MS=1500
CLAIM_DELAY_MAX_MS=2000
VBUCKS_BALANCE_GUARD=true
```

- The timezone is fixed to **UTC** in code.
- `DRY_RUN=true` makes the cycle and `/claimall` preview eligible offers without purchasing.
- `AUTO_CLAIM_ENABLED=false` disables automatic cycles; `/claimall` still works.
- A cycle takes a per-account lock. A tick that arrives while a cycle is still running is queued and runs as one catch-up as soon as the active cycle finishes, so a slow run cannot swallow the next check.
- Locked vaults are skipped and their users get a reminder (at most once per `LOCKED_REMINDER_HOURS`).
- After a restart, a cycle runs if the last one is more than 5 minutes old. This covers shop updates and missed ticks.
- Each user gets one quiet daily digest per UTC day even when nothing was claimed.
- After the event ends, `/shopcheck` reports **Inactive** and cycles make no purchases. Set `AUTO_CLAIM_ENABLED=false` to stop the DMs.

---

## 24/7 deployment

The bot must stay online to check every 10 minutes. If it runs on a PC that is off, asleep, or logged out, checks stop until it returns. Choose one of these options.

### Option A — Oracle Cloud Always Free (recommended for true 24/7)

Oracle's Always Free VM has a real persistent disk, so `data/accounts/` survives reboots. Even if the disk is lost, each vault can be restored from its owner's Discord DM backup.

1. Create an **Always Free** Ubuntu 24.04 compute instance (Ampere A1 or AMD micro).
2. SSH in and install Node 24:
   ```bash
   sudo apt update
   sudo apt install -y curl
   curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
   sudo apt install -y nodejs
   node -v
   ```
3. Copy the project to `/opt/fortnite-pirate-bot` (via `scp`, `rsync`, or a private git repo).
4. Install and configure:
   ```bash
   cd /opt/fortnite-pirate-bot
   npm ci --omit=dev
   npm run keygen
   cp .env.example .env
   nano .env
   chmod 600 .env
   mkdir -p data
   chmod 700 data
   ```
5. Test once:
   ```bash
   npm start
   ```
   Check `http://<instance-ip>:3000/health`, then `Ctrl+C`.
6. Create `/etc/systemd/system/piratebot.service`:
   ```ini
   [Unit]
   Description=Fortnite Pirate Shop Bot
   After=network-online.target
   Wants=network-online.target

   [Service]
   Type=simple
   User=ubuntu
   WorkingDirectory=/opt/fortnite-pirate-bot
   EnvironmentFile=/opt/fortnite-pirate-bot/.env
   ExecStart=/usr/bin/node src/index.js
   Restart=always
   RestartSec=5
   NoNewPrivileges=true
   PrivateTmp=true

   [Install]
   WantedBy=multi-user.target
   ```
7. Start it:
   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now piratebot
   sudo systemctl status piratebot
   journalctl -u piratebot -f
   ```
8. Allow TCP port `3000` in the Oracle **Security List** and, if `ufw` is active:
   ```bash
   sudo ufw allow 3000/tcp
   ```
9. Use `/login` in Discord, then `/shopcheck`.

For HTTPS, put Caddy or nginx in front of port 3000 and point a domain at the VM.

### Option B — Render (current 24/7 host)

The live bot runs on Render's free tier at **https://fortnite-pirate-bot.onrender.com**, configured by `render.yaml`.

- Build command `npm ci`; start command `node src/index.js`; health check `/health`; plan `free`.
- `BOT_ENV_B64` holds a base64 copy of `.env` (never committed). That is the only required secret.
- The old `EPIC_SECRETS_B64` single-account seed has been removed from Render and GitHub. Older hosts that still have `data/secrets.json` migrate it into the owner vault once; after that, the DM backup is authoritative.
- Each user's encrypted vault is backed up to their own DMs. `src/accounts.js` restores the newest DM backup at startup, so Render's ephemeral disk does not require re-login. The owner auto-unlocks from `MASTER_KEY`; other users run `/unlock`.
- `src/index.js` pings `RENDER_EXTERNAL_URL/health` every 10 minutes. This inbound request prevents the free tier's 15-minute spin-down.
- Pushing to `main` triggers `.github/workflows/deploy.yml`, which calls Render's deploy API. You can also deploy manually from the Render dashboard.

**Render caveats:** the free plan provides 750 instance hours per month, enough for one always-on service. Render may still restart or suspend a free service; the conditional GitHub Actions fallback below covers a claim within six hours if the service is unhealthy. The repository is public because Render fetches public repos without a GitHub App installation; it contains no tokens, `.env`, Discord IDs, or Epic secrets.

**Account and key changes on Render:** a successful link immediately writes the encrypted DM backup. After a deploy, every non-owner user must run `/unlock`; the bot sends a reminder and pauses only that user's claims. The owner's vault auto-unlocks unless the owner chose a custom recovery key. If a user deletes their DM backup and Render has no local vault, that user must run `/login force:true` again.

### Option C — Railway

1. Create a project from the repo.
2. Set the same environment variables.
3. Add a volume mounted at `/data` and set `DATA_DIR=/data`.
4. Start command: `npm start`.
5. Generate a public domain and point UptimeRobot at `/health`.

Railway's free trial credits are limited; a small Oracle VM is usually cheaper for permanent hosting.

### Option D — This Windows PC (auto-start + crash recovery, currently stopped)

This fallback is installed on this machine (**currently disabled**) so that only the Render instance connects to Discord. It keeps the bot running while the PC is **on and awake**, but it is **not** true 24/7 hosting: shutting down, sleeping, or hibernating the PC stops the bot. To use it, stop the Render service first, then enable and start the task.

1. Install once from an elevated PowerShell:
   ```powershell
   powershell -ExecutionPolicy Bypass -File C:\fortnite-pirate-bot\scripts\install-autostart.ps1
   ```
2. The script registers the scheduled task **FortnitePirateBot**:
   - starts at Windows boot and at user logon (no password stored, no console window),
   - restarts the task if it fails,
   - runs `scripts/supervisor.js`, which restarts `src/index.js` after a crash with exponential backoff (5 seconds up to 5 minutes),
   - restarts the bot if `GET /health` stays unhealthy for about 5 minutes,
   - writes logs to `logs\supervisor.log`.
3. On startup the bot sends you a DM (throttled to one per 15 minutes) confirming it is online and whether a catch-up claim is running.

Useful commands:

```powershell
Get-ScheduledTask FortnitePirateBot
Get-ScheduledTaskInfo FortnitePirateBot
Disable-ScheduledTask FortnitePirateBot   # keep installed but do not start at boot/logon
Enable-ScheduledTask FortnitePirateBot    # re-enable the PC fallback
Stop-ScheduledTask FortnitePirateBot
Start-ScheduledTask FortnitePirateBot
Get-Content C:\fortnite-pirate-bot\logs\supervisor.log -Tail 50 -Wait
Unregister-ScheduledTask FortnitePirateBot -Confirm:$false   # remove auto-start
```

To apply code changes, stop and start the task (the supervisor always runs the current files):

```powershell
Stop-ScheduledTask FortnitePirateBot
Start-ScheduledTask FortnitePirateBot
```

Stopping the task also stops the bot process. Starting it brings the bot back in about 10 seconds.

**Windows sleep still pauses the bot.** Set **Settings → System → Power** to never sleep while plugged in if the PC should stay online overnight. If the PC must be off, use Option A (Oracle) instead.

### Option E — GitHub Actions (free scheduled fallback)

The repo includes `.github/workflows/daily-claim.yml`. Every six hours (00:05, 06:05, 12:05, 18:05 UTC) it first checks `https://fortnite-pirate-bot.onrender.com/health`. It skips only when Render reports `"discord":"ready"`, a fresh `"schedulerHealthy":true` heartbeat, and at least one unlocked Epic account. A connected gateway with a stopped 10-minute loop or every vault locked is treated as unhealthy, so the fallback takes over instead of silently missing claims. If Render is unhealthy, GitHub runs one owner claim, restores the owner vault from its DM backup, and DMs the summary. This is a scheduled claimer, not a live Discord gateway: slash commands only respond while the Render/PC bot is running.

- Secrets: `BOT_ENV_B64` only.
- Run manually: **Actions → Fallback Pirate Shop claim → Run workflow**.
- The repository is public so Render can fetch it without a GitHub App; no secrets are committed, and Actions secrets remain encrypted.
- GitHub may delay scheduled runs by a few minutes during busy periods.

### UptimeRobot (keep-alive + monitoring)

1. Create a free account at <https://uptimerobot.com>.
2. **Add New Monitor** → **HTTP(S)**.
3. URL: `https://your-app.example.com/health` (or `http://<oracle-ip>:3000/health`).
4. Interval: **5 minutes**.
5. Add your email as the alert contact.

The bot exposes only `GET /health` and `GET /`. No secrets are returned.

---

## Data, backups, and moving hosts

| File / value | Contains | Backup? |
| --- | --- | --- |
| `data/accounts/<discord-id>.json` | That user's AES-256-GCM vault (ciphertext only) | DM backup is the durable copy |
| DM vault message | The same ciphertext, in that user's DMs | **Do not delete** |
| Recovery key | The 256-bit key shown once by `/login` | **User only** — password manager |
| `MASTER_KEY` | Derives the owner's vault key only | **Yes, securely** |
| `data/secrets.json` | Legacy single-account file from older installs | Migrated once, then unused |
| `.env` | Discord token, Epic client config, settings | **Yes, securely** |

- A non-owner user's vault cannot be decrypted by the owner, `MASTER_KEY`, the repo, or the bot's disk. Only that user's recovery key can decrypt it.
- The owner should keep `MASTER_KEY` safe. The migrated owner vault uses a key derived from it and auto-unlocks, so no separate owner recovery key is shown; if `MASTER_KEY` is lost, the owner must `/login force:true`.
- On a host with an ephemeral disk (Render), the DM backup is what survives a deploy. Users must not delete it. After a restart, a member's vault is restored from their own DM backup the first time they use a command, then unlocked with `/unlock`.
- If you move hosts, set the same `MASTER_KEY`; the owner vault restores on startup, and each member's vault restores from their own DM backup on their first command. Do not copy ciphertext without the matching recovery key.
- `/logout` revokes the device auth at Epic (best effort) and deletes both the local vault and the DM backup.
- `.gitignore` already excludes `.env`, `data/`, and `node_modules/`.

---

## Troubleshooting

| Problem | Fix |
| --- | --- |
| Slash commands do not appear | Set `DISCORD_GUILD_ID` for instant guild registration, re-invite with the `applications.commands` scope, and restart. Global commands can take up to an hour. |
| `invalid_grant` / code expired | Authorization codes are single-use and short-lived. Generate a fresh code and run `/login code:<code>` within ~5 minutes. |
| 401 after it worked before | The session or device auth was revoked. Run `/logout`, then `/login` again. |
| 403 from Epic | Check that `EPIC_CLIENT_ID` / `EPIC_CLIENT_SECRET` were not changed after linking, and that the account owns Fortnite. |
| 429 rate limit | Wait a few minutes. Do not spam `/claimall`. Increase `CLAIM_DELAY_MIN_MS` / `CLAIM_DELAY_MAX_MS`. |
| `Pirate Shop Access Is Not Active` | The token is not activated or has expired. Activate it in-game under **Item Shop → Plunder the Item Shop**. `/shopcheck` now reads the `delilahShopUntil` purchase override from `common_core`. |
| No claimable offers | Every eligible item is already owned, or the event is not active. Check `/shopcheck`; the bot checks again in about 10 minutes. |
| Vault is locked after a restart | Run `/unlock` and paste the recovery key you saved. Claims resume immediately. |
| Wrong or lost recovery key | A wrong key leaves the vault locked. A lost key cannot be recovered; run `/login force:true` and save the new key. |
| `Could not decrypt` / tampered vault | The recovery key does not match this vault, or the ciphertext was edited. The vault stays locked. Do not delete the DM backup unless you are re-linking. |
| DM backup missing | On a persistent-disk host, the local vault may still work. On Render, re-run `/login force:true`; the old Epic device auth can be revoked at <https://www.epicgames.com/account/apps>. |
| DM not received | Allow DMs from server members and share a server with the bot. Only the owner's summary can fall back to `SUMMARY_CHANNEL_ID`; other users' summaries are never posted publicly. |
| `Unknown interaction` / 10062 | The interaction expired (15-minute limit). The run still finishes and the summary is DM'd. |
| `EADDRINUSE` | Another process is using `PORT`. Change `PORT` or stop the other process. |
| Render lost the login after restart | The bot restores the newest encrypted DM backup. The owner auto-unlocks via `MASTER_KEY`; other users run `/unlock`. If both the DM backup and local vault are gone, run `/login force:true`. |
| Legacy account appears after a restore | Only an older host that still has `data/secrets.json` can do this. Delete that file after the owner vault and DM backup exist. Render no longer has an `EPIC_SECRETS_B64` seed. |
| V-Bucks wallet dropped | The bot warns loudly. Check the account immediately and review the logs. Purchases are only sent with `finalPrice: 0` and `expectedTotalPrice: 0`. |

Logs go to stdout/stderr. On systemd:

```bash
journalctl -u piratebot -f
```

---

## FAQ

**Does it spend V-Bucks?**
No. It only purchases offers whose selected `MtxCurrency` price is exactly `0`, and sends `expectedTotalPrice: 0`. The V-Bucks balance guard reports any unexpected drop.

**Does it activate the Pirate Shop token?**
No. Activation is manual: **Item Shop → Plunder the Item Shop**. After activation, the bot can claim the free offers.

**Can friends use it?**
Yes. Anyone who is a member of the bot's Discord server can run `/login` for their own Epic account. Each person gets their own vault, recovery key, and DM summaries. Nobody can see or control anyone else's account, and no owner approval or Discord ID list is needed. Set `ALLOW_GUILD_MEMBERS=false` if you want to return to `AUTHORIZED_DISCORD_IDS` only.

**Can I link multiple Epic accounts?**
Yes: one Epic account per Discord user. The owner can link one Epic account to their own Discord ID, and each other server member links one to theirs. You cannot link two Epic accounts to the same Discord user at once; use `/login force:true` to replace one.

**Can the bot owner read my Epic credentials?**
Not from the vault or DM backup: both are ciphertext encrypted with a key only you hold. The owner does control the source code and hosting, so a malicious owner could deploy code that captures your key when you paste it. Only run this bot on a host you trust, and never share your recovery key. The owner can see aggregate health counts, not your account name or items.

**Why bundles first?**
A free bundle may contain items that are also sold individually. Claiming the bundle first and tracking its grants avoids duplicate purchases. Epic may also return `purchase_not_allowed` / "exceeding the limit of 0" for a bundle single; the bot reports that as already owned, not a failure.

**Is it safe to leave running?**
The code has price guards, a V-Bucks balance check, per-account locking, and purchase delays, but Epic automation carries account risk. Use it only on accounts you own and with people you trust. Each user can revoke their own device auth with `/logout` at any time.

**Does it use fortnite-api.com?**
No. The official Epic storefront is the source of truth for offer IDs, prices, and ownership. A third-party API cannot authorize purchases and is not needed.

---

## Disclaimer

This project is provided for personal, educational use. It is not affiliated with or endorsed by Epic Games or Discord. You are responsible for complying with Epic's Terms of Service and for any consequences of automating your own account.
