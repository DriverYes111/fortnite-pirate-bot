# Fortnite Pirate Shop Bot

A personal, single-owner Discord bot for **your own Epic Games account**. It monitors the Fortnite Item Shop, reports your **Pirate Shop Access** status, and claims eligible **0 V-Buck** Item Shop cosmetics automatically at **00:00 UTC** every day.

> **Not affiliated with Epic Games.** Account automation may violate Epic's Terms of Service. Use this only on an account you own, at your own risk.

---

## What it does

| Command | Purpose |
| --- | --- |
| `/login` | Links your Epic account using Epic's device authorization flow. Shows the sign-in link. |
| `/login code:<code>` | Completes the link. Add `force:true` to replace an already-linked account. |
| `/accounts` | Shows the linked Epic account and session status. |
| `/shopcheck` | Checks Pirate Shop Access, its expiration, how many free cosmetics you own, and how many are still claimable. |
| `/claimall` | Claims every eligible unowned 0 V-Buck cosmetic now. Add `dry_run:true` to preview only. |
| `/logout` | Revokes the Epic device authorization (best effort) and deletes the local secrets file. |

Daily automation:

- Runs at **00:00 UTC**, waits 60 seconds for Epic's shop to settle, then claims.
- Filters strictly for `prices[0].currencyType === "MtxCurrency"` and `finalPrice === 0`.
- Purchases with `expectedTotalPrice: 0`.
- Claims bundles first, then refreshes ownership before claiming singles.
- Waits 1.5–2 seconds between purchases.
- Checks the V-Bucks balance before and after and warns you if it ever drops.
- DMs a detailed summary to `OWNER_DISCORD_ID` (falls back to `SUMMARY_CHANNEL_ID` if DMs are closed).

The bot **never spends V-Bucks**, **never buys Battle Pass tiers**, and **never activates the Pirate Shop token for you**. Token activation remains a manual in-game action.

---

## How it works

```text
/login
  └─ Epic authorization code (PC client)
      └─ session exchanged to Epic's Android client
          └─ device auth created and verified
              └─ { accountId, deviceId, secret } encrypted with AES-256-GCM in data/secrets.json

/claimall or 00:00 UTC cron
  ├─ mint a fresh access token with grant_type=device_auth
  ├─ QueryProfile common_core + athena
  ├─ read `in_app_purchases.purchaseProcessingOverride.delilahShopUntil`
  ├─ GET the official Fortnite item shop catalog
  ├─ if active, treat unowned BR Item Shop cosmetics as free (the catalog still shows regular prices)
  ├─ skip `DelilahShopExcluded` offers, bundles first
  ├─ PurchaseCatalogEntry with expectedTotalPrice: 0 (Epic rejects anything not actually free)
  ├─ refresh ownership → claim remaining singles
  ├─ compare V-Bucks before, after bundles, and after the run
  └─ DM the owner a summary / attach a text file if it is too large
```

Only the official Epic storefront is used for purchases. Third-party APIs (including fortnite-api.com) are not used, because the official catalog is the authoritative source for offer IDs, prices, and ownership.

---

## Safety model

- **Single-user only.** Every slash command is locked to `OWNER_DISCORD_ID`. There is no multi-user database.
- **No Epic password.** The bot uses Epic's OAuth device authorization flow.
- **Encrypted at rest.** The device auth secret is stored with AES-256-GCM and your `MASTER_KEY`. The plaintext secret is never logged or shown in Discord.
- **Hard price guard.** For normal offers, a purchase is only attempted when the selected price is `MtxCurrency` with `finalPrice === 0`. While Pirate Shop Access is active, the `common_core` profile's `delilahShopUntil` override marks Item Shop cosmetics as free; the bot still sends `expectedTotalPrice: 0`, and Epic rejects any offer that is not actually free.
- **Bundles first.** Prevents buying individual items that a free bundle already includes.
- **Rate-limit friendly.** Random 1.5–2 second delay between purchases.
- **V-Bucks guard.** Balance is read before the run, after the bundle batch, and at the end; any drop stops the run or is reported.
- **No auto-activation.** The bot will not call `ActivateDelilahShopToken`.

Treat `data/secrets.json` **and** `MASTER_KEY` like a password. Together they can access your Epic account. Never commit, share, or paste them.

---

## Requirements

- Node.js **20 or newer** (Node 24 recommended)
- A Discord application and bot token
- A private Discord server (so the bot can DM you)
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
   ├─ config.js
   ├─ http.js
   ├─ logger.js
   ├─ runtime.js
   ├─ secrets.js
   ├─ util.js
   ├─ claim/
   │  ├─ daily.js
   │  ├─ runner.js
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
5. Invite the bot to your private server.
6. Enable **Developer Mode** in Discord settings, then copy:
   - Your user ID (right-click yourself → **Copy User ID**) → `OWNER_DISCORD_ID`
   - The server ID (right-click server → **Copy Server ID**) → `DISCORD_GUILD_ID`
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
DISCORD_GUILD_ID=your-private-server-id
MASTER_KEY=the-output-from-npm-run-keygen
```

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
Registered 5 slash command(s) in guild 123456789012345678.
```

Check <http://localhost:3000/health>. Stop the bot with `Ctrl+C`.

### 5. Link Epic

1. In Discord, run `/login` (no options).
2. Open the sign-in link. Sign in with the Epic account that owns the Pirate Shop token.
3. The page shows JSON like:
   ```json
   {"authorizationCode":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}
   ```
4. Copy **only** the `authorizationCode` value.
5. Run `/login code:<the-code>` within about 5 minutes.

If an account is already linked and you want to replace it:

```text
/login code:<new-code> force:true
```

### 6. Verify and claim

```text
/shopcheck
/claimall dry_run:true
/claimall
```

If Pirate Shop Access is inactive, activate the token in-game first: **Item Shop → Plunder the Item Shop**.

The daily cron will then run automatically at 00:00 UTC.

---

## Commands and options

```text
/login                         Show the Epic sign-in instructions
/login code:<code>             Complete the link
/login code:<code> force:true  Replace the linked account
/logout                        Revoke and delete local credentials
/accounts                      Show linked account and session status
/shopcheck                     Check Pirate Shop Access and claimable offers
/claimall                      Claim now
/claimall dry_run:true         Preview only, no purchases
```

All replies are ephemeral (only you can see them). Claim summaries are DM'd to you.

---

## Daily automation

The schedule is controlled by:

```dotenv
AUTO_CLAIM_ENABLED=true
DRY_RUN=false
CRON_SCHEDULE=0 0 * * *
SHOP_SETTLE_SECONDS=60
CLAIM_DELAY_MIN_MS=1500
CLAIM_DELAY_MAX_MS=2000
VBUCKS_BALANCE_GUARD=true
```

- The timezone is fixed to **UTC** in code.
- `DRY_RUN=true` makes the cron and `/claimall` preview eligible offers without purchasing.
- `AUTO_CLAIM_ENABLED=false` disables the cron; `/claimall` still works.
- If the process is offline at 00:00 UTC, that day's automatic run is missed; when the bot starts again, it runs a **catch-up claim** if the last claim is more than 6 hours old. Use `/claimall` for an immediate check.
- After the 14-day event ends, `/shopcheck` reports **Inactive** and the cron makes no purchases. Set `AUTO_CLAIM_ENABLED=false` to stop the daily DM.

---

## 24/7 deployment

The bot must be running at **00:00 UTC** to claim automatically. If it runs on a PC that is off, asleep, or logged out, nothing runs during that time. Choose one of these options.

### Option A — Oracle Cloud Always Free (recommended for true 24/7)

Oracle's Always Free VM has a real persistent disk, so `data/secrets.json` survives reboots.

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
- `BOT_ENV_B64` and `EPIC_SECRETS_B64` hold base64 copies of `.env` and `data/secrets.json` (never committed).
- `src/bootstrap-env.js` recreates the environment and `data/secrets.json` at every boot, so Render's ephemeral disk does not require re-login after a restart.
- `src/index.js` pings `RENDER_EXTERNAL_URL/health` every 10 minutes. This inbound request prevents the free tier's 15-minute spin-down.
- Pushing to `main` triggers `.github/workflows/deploy.yml`, which calls Render's deploy API. You can also deploy manually from the Render dashboard.

**Render caveats:** the free plan provides 750 instance hours per month, enough for one always-on service. Render may still restart or suspend a free service; when it does, the GitHub Actions fallback below still claims once a day. The repository is public because Render fetches public repos without a GitHub App installation; it contains no tokens, `.env`, or Epic device secrets.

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

The repo includes `.github/workflows/daily-claim.yml`. It runs the claim in GitHub's cloud at **01:00 UTC** and DMs the summary, so a daily claim still happens if the Render service is suspended or the PC is off. This is a scheduled claimer, not a live Discord gateway: slash commands only respond while the Render/PC bot is running.

- Secrets: `BOT_ENV_B64` and `EPIC_SECRETS_B64` (base64 of `.env` and `data/secrets.json`).
- Run manually: **Actions → Daily Pirate Shop claim → Run workflow**.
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
| `data/secrets.json` | Encrypted Epic device auth + client used for refresh | **Yes** |
| `MASTER_KEY` | AES key that decrypts the file | **Yes** |
| `.env` | Discord token, Epic client config, settings | **Yes, securely** |

- Back up `data/secrets.json` **together with** `MASTER_KEY`. One without the other is useless.
- If you lose `MASTER_KEY`, delete `data/secrets.json` and run `/login` again.
- When moving hosts, copy `data/` and set the same `MASTER_KEY`.
- `/logout` revokes the device auth at Epic (best effort) and deletes the local file.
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
| No claimable offers | Every eligible item is already owned, or the event is not active. Check `/shopcheck`; the bot checks again after the next shop reset. |
| `Could not decrypt data/secrets.json` | `MASTER_KEY` changed. Restore the original key, or delete `data/secrets.json` and run `/login` again. |
| DM not received | Allow DMs from server members, share a server with the bot, or set `SUMMARY_CHANNEL_ID`. |
| `Unknown interaction` / 10062 | The interaction expired (15-minute limit). The run still finishes and the summary is DM'd. |
| `EADDRINUSE` | Another process is using `PORT`. Change `PORT` or stop the other process. |
| Render lost the login after restart | The boot script restores `data/secrets.json` from `EPIC_SECRETS_B64`. If decryption fails, `MASTER_KEY` and the encrypted file are from different setups: update both secrets together, or run `/login` again. |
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
No. Every command is locked to `OWNER_DISCORD_ID`. There is no multi-user storage.

**Can I link multiple Epic accounts?**
No. It stores one encrypted account record by design.

**Why bundles first?**
A free bundle may contain items that are also sold individually. Claiming the bundle first and then refreshing ownership avoids duplicate purchases and unnecessary requests.

**Is it safe to leave running?**
The code is designed for one account with price guards and delays, but Epic automation carries account risk. Use it only on your own account. You can revoke the device auth with `/logout` at any time.

**Does it use fortnite-api.com?**
No. The official Epic storefront is the source of truth for offer IDs, prices, and ownership. A third-party API cannot authorize purchases and is not needed.

---

## Disclaimer

This project is provided for personal, educational use. It is not affiliated with or endorsed by Epic Games or Discord. You are responsible for complying with Epic's Terms of Service and for any consequences of automating your own account.
