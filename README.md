# HeMo

A health monitor and remote control for a Windows laptop, used from your phone.

## What it does

- CPU, RAM, GPU, temperature, storage and battery at a glance, with a plain verdict on whether anything needs you
- Apps, processes, startup items and services; end an app from your phone
- What's taking up disk space, and quick cleanup
- Shut down, restart, sleep or lock: now, on a timer, or when downloads finish
- History charts, battery wear over time, Windows Update status
- Push notifications, a daily summary, and "Got it" to silence issues you know about
- Media and volume control, gaming card, PIN or fingerprint for risky actions
- Installable on the phone, with a separate desktop layout

## Screenshots

Phone layout and desktop layout, from the same app (a person's name, Wi-Fi name and the song title were hidden).

<p>
  <img src="docs/screenshots/phone-home.png" width="260" alt="Home on a phone">
  <img src="docs/screenshots/phone-power.png" width="260" alt="Power controls on a phone">
</p>

![Home on desktop](docs/screenshots/desktop-home.png)
![Power on desktop](docs/screenshots/desktop-power.png)
![Insights on desktop](docs/screenshots/desktop-insights.png)

## How it works

```
phone / browser ── Tailscale (HTTPS) ──► Python agent on the laptop
        │                                        │
        └──────────── Supabase ◄─────────────────┘
          history, alerts, push, commands when Tailscale is off
```

| Folder | What it is |
|---|---|
| `agent/` | Python agent (FastAPI, psutil): stats, power actions, sync |
| `web/` | Dashboard: plain HTML, CSS and JavaScript, no build step |
| `supabase/` | Database schema and the push notification function |
| `tools/` | Icon generator |

## Set up your own

You need Windows 10/11, Python 3, [Tailscale](https://tailscale.com), a free [Supabase](https://supabase.com) project and, optionally, a free [Vercel](https://vercel.com) account. These steps come from the author's setup and have not been replayed on a fresh machine.

### 1. Supabase

1. Create a project. In `supabase/schema.sql`, replace `YOUR_PROJECT_REF`, then run it in the SQL editor.
2. Generate push keys: `npx web-push generate-vapid-keys`
3. Store them, plus a long random string, in Vault:
   ```sql
   select vault.create_secret('<public key>', 'hemo_vapid_public');
   select vault.create_secret('<private key>', 'hemo_vapid_private');
   select vault.create_secret('<random string>', 'hemo_push_secret');
   ```
4. Set your dashboard address in `supabase/functions/send-push/index.ts`, then
   `supabase functions deploy send-push --no-verify-jwt`
5. After creating your own account (step 3 below), **turn off new sign-ups** in Authentication settings.

### 2. Settings

Copy `web/config.example.js` to `web/config.js` and `web/vercel.example.json` to `web/vercel.json`, and fill them in.

Create `data/config.json`:

```json
{
  "supabase_url": "https://YOUR_PROJECT_REF.supabase.co",
  "supabase_key": "sb_publishable_YOUR_KEY",
  "allowed_origins": ["https://YOUR-DASHBOARD.vercel.app"]
}
```

### 3. Install

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

Then open http://127.0.0.1:8765, create an account, pick a PIN and tap **Link laptop**.

### 4. Phone

With Tailscale on, open `https://YOUR-LAPTOP.YOUR-TAILNET.ts.net` (or your Vercel address after `vercel deploy --prod` from `web/`), sign in and add it to the home screen. On Brave for Android, turn on **Use Google services for push messaging** to get notifications.

For CPU temperature, run [LibreHardwareMonitor](https://github.com/LibreHardwareMonitor/LibreHardwareMonitor) with its remote web server on.

## Limits

- The laptop can't be turned on remotely, and is unreachable while asleep or hibernating.
- The daily summary uses India time; change `Asia/Kolkata` in `schema.sql`.

## Security

The agent only listens on the laptop itself and is exposed through your private Tailscale network. It never holds a Supabase master key, database tables use Row Level Security, and power actions need a PIN or fingerprint. `data/` holds secrets: never commit or share it.

Built with [Claude Code](https://claude.com/claude-code). MIT licence.
