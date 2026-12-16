# Deployment Guide

This guide walks through deploying `cc-remote` to Cloudflare Workers + Cloudflare Pages and running the local daemon with optional macOS `launchd` autostart.

## Overview

1. Generate local secrets (`~/.cc-remote/secrets.env`).
2. Deploy the Cloudflare Worker (`worker/`). All persistence uses a SQLite-backed Durable Object (`SessionDO`)—no KV namespace is required.
3. Build and deploy the web frontend (`web/`) to Cloudflare Pages (or serve it locally).
4. Start the local daemon with `--name <daemon-name>` and pair your browser/phone.
5. *(Optional)* Install the macOS `launchd` user agent.

## 1. Prepare Secrets

Generate random secrets and store them outside the repository with `chmod 600`:

```bash
mkdir -p ~/.cc-remote && chmod 700 ~/.cc-remote
cat > ~/.cc-remote/secrets.env <<EOF
JWT_SECRET="$(openssl rand -hex 32)"
BRIDGE_TOKEN="$(openssl rand -base64 48)"
APPROVE_PSK="$(openssl rand -base64 24)"
DAEMON_NAME="my-mac"
WORKER_URL=""
PAGES_URL=""
EOF
chmod 600 ~/.cc-remote/secrets.env
```

Never commit `secrets.env` or `web/.env.production`.

## 2. Deploy the Cloudflare Worker

```bash
cd worker

# Sign in to Cloudflare (first time only)
bunx wrangler login

# Upload the three secrets generated in step 1
bunx wrangler secret put JWT_SECRET
bunx wrangler secret put BRIDGE_TOKEN
bunx wrangler secret put APPROVE_PSK

# Deploy Worker + Durable Object
bunx wrangler deploy
```

Wrangler outputs your Worker URL:

```text
https://cc-remote.<your-subdomain>.workers.dev
```

Save this URL as `WORKER_URL` in `~/.cc-remote/secrets.env`.

## 3. Build and Deploy the Web Frontend

### Option A: Cloudflare Pages (Recommended)

The web build reads `VITE_WORKER_URL` from `web/.env.production` (which is gitignored):

```bash
cd web
cp .env.production.example .env.production
# Replace placeholder with your Worker URL from step 2:
# VITE_WORKER_URL=https://cc-remote.<your-subdomain>.workers.dev

bun run build
bunx wrangler pages deploy dist --project-name=<your-pages-project>
```

Save the resulting Pages URL (for example `https://<your-pages-project>.pages.dev`) as `PAGES_URL` in `~/.cc-remote/secrets.env`.

Update CORS and optional CSP settings to match your deployment:
1. Replace the placeholder `ALLOWED_ORIGINS` (`https://<your-pages-project>.pages.dev`) in `worker/wrangler.toml` with your actual Pages origin (or custom domain) and re-run `bunx wrangler deploy` in `worker/`.
2. *(Optional hardening)* Narrow `connect-src` in `web/public/_headers` from `https://*.workers.dev wss://*.workers.dev` to your exact Worker origin (`https://cc-remote.<your-subdomain>.workers.dev wss://cc-remote.<your-subdomain>.workers.dev`) before building.

### Option B: Local Preview

```bash
cd web
bun run build
bun run preview
# Open http://localhost:4173/
```

## 4. Start the Daemon

Ensure `cc-remote` is linked in `~/.local/bin` (see [README.md](../README.md)) and start the daemon:

```bash
cc-remote start --name my-mac
cc-remote logs -f
```

Verify both lines appear in the log:

```json
{"level":"info","msg":"cc-remote daemon started","daemonName":"my-mac","port":7777,"cloudEnabled":true,...}
{"level":"info","msg":"cloud control connected",...}
```

> **Note**: `cc-remote start` reads `WORKER_URL`, `BRIDGE_TOKEN`, and `DAEMON_NAME` from `~/.cc-remote/secrets.env` and injects `CC_REMOTE_BRIDGE_URL`, `CC_REMOTE_BRIDGE_TOKEN`, and `CC_REMOTE_DAEMON_NAME`. Running `tsx daemon/src/cli.ts` directly will not load `secrets.env` unless you export those variables yourself.

## 5. Pair a Browser or Mobile Device

On your host machine:

```bash
cc-remote approve --qr      # renders a terminal QR code (requires qrencode)
# or:
cc-remote approve --copy    # copies the 5-minute pairing code to clipboard
```

On your phone/browser:
1. Scan the QR code or open `https://<your-pages-project>.pages.dev/approve`.
2. Enter the one-time pairing code and optional device label, then submit.
3. On iOS Safari, you can use **Share -> Add to Home Screen** to launch it as a standalone PWA.

Each device receives its own JWT and `deviceId`. Pairing codes are single-use and expire after 5 minutes. For emergency bootstrap when the daemon is offline, run `cc-remote approve --psk` to print the single-use `APPROVE_PSK` (reset it afterwards with `bunx wrangler secret put APPROVE_PSK`).

## 6. Optional: macOS `launchd` Autostart

Install a user-level LaunchAgent (no `sudo` required):

```bash
./scripts/install-launchd.sh --name my-mac
# or: cc-remote launchd install --name my-mac
```

To avoid macOS TCC permission errors when the repository lives inside `~/Desktop`, `~/Documents`, or `~/Downloads`, `install-launchd.sh` mirrors the minimal daemon runtime (dereferencing workspace symlinks) to `~/Library/Application Support/cc-remote/runtime/`.

Management commands:

```bash
cc-remote launchd status
cc-remote launchd logs -f
cc-remote launchd refresh     # rsync updated source to runtime mirror and kickstart
cc-remote launchd uninstall   # pass --purge to also remove the runtime mirror
```

## Troubleshooting

- **Browser shows empty session list / stuck scanning**: Confirm the daemon was started via `cc-remote start` and logs show `"cloudEnabled":true` and `"cloud control connected"`.
- **405 Method Not Allowed on `/approve`**: `web/.env.production` did not define `VITE_WORKER_URL` during `bun run build`. Set it, rebuild, and redeploy Pages.
- **401 `invalid code`**: `APPROVE_PSK` mismatch between Worker secrets and `~/.cc-remote/secrets.env`, or the PSK was already consumed. Use `cc-remote approve` for short-lived pairing codes or rotate `APPROVE_PSK`.
- **Repeated `cloud control connected` -> `disconnect` loop**: `BRIDGE_TOKEN` mismatch between Worker and `~/.cc-remote/secrets.env`.
