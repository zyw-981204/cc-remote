# cc-remote

Remote-control local **Claude Code** (`claude`) and **Codex** (`codex`) CLI sessions from any browser via a Cloudflare Worker + Durable Object bridge.

> Note: The web UI is currently in Simplified Chinese.

```text
[Phone / Tablet / Desktop Browser]
        │ wss:// (one-time WS ticket) + https:// (HS256 JWT)
        ▼
[Cloudflare Pages + Worker + Single Durable Object]
        ▲ wss:// (outbound only, authenticated via BRIDGE_TOKEN)
        │
[Local cc-remote daemon (Node 22 + node-pty)]
        │ tmux (persistent sessions across daemon restarts)
        ▼
[claude / codex CLI processes]
```

## Highlights

- **Outbound-only daemon**: No inbound ports or public tunnels on your host machine; the local daemon initiates an outbound WSS connection to your Cloudflare Worker.
- **Multi-daemon federation**: Connect multiple machines to one Worker using explicit `--name <daemon-name>` identifiers, with a daemon switcher in the web UI, per-daemon ring buffers, and isolated `tmux` prefixes (`ccr-<daemonName>-<sid>`).
- **Persistent `tmux` sessions**: Sessions survive daemon restarts and crashes. Exited/missing sessions stay visible as dead placeholders with classified exit reasons (`cli-exit`, `tmux-killed`, `tmux-server-dead`, `unknown`) and one-click resume when a CLI session ID was captured. You can also adopt existing `tmux` sessions via CLI (`cc-remote adopt`).
- **History browser & `ccfind`**: Browse and resume past Claude Code and Codex JSONL sessions (`fork` or `in-place`) from the web UI or terminal using the bundled `bin/ccfind` tool.
- **Browser & mobile terminal UI**: React 19 + xterm.js terminal with ring-buffer replay on attach, a structured live-chat view reading session JSONL transcripts, and image paste/upload.
- **Egress secret redaction**: `daemon/src/redact.ts` masks common token patterns (`sk-*`, `ghp_*`, `github_pat_*`, `AKIA*`, JWT-like strings, `Bearer` tokens) in daemon-to-Worker traffic before bytes leave your machine.
- **Zero-KV Cloudflare backend**: All Worker state (devices, revocations, pairing codes, one-time WS tickets, audit logs, and ring buffers) lives in a single Durable Object with SQLite-backed storage—no Workers KV namespace needed.
- **macOS `launchd` integration**: User-level LaunchAgent (`com.cc-remote.daemon`) synced to a TCC-safe runtime mirror under `~/Library/Application Support/cc-remote/runtime/`.

## Repository Layout

| Directory | Purpose |
| --- | --- |
| `daemon/` | Local Node 22 service: `node-pty` + `tmux` management, local WS (`:7777`), outbound cloud bridge, secret redaction, history & directory scanning, CLI (`daemon/bin/cc-remote`) |
| `worker/` | Cloudflare Worker + Durable Object (`SessionDO`): device pairing, HS256 JWT auth, revocation, rate limiting, audit log, multi-daemon routing, per-session ring buffers |
| `web/` | React 19 + Vite + Tailwind CSS + xterm.js frontend deployed to Cloudflare Pages |
| `shared/` | Shared Zod schemas and WebSocket frame protocol (`@cc-remote/shared`) |
| `bin/` | Standalone `ccfind` CLI (`fzf` TUI + `--json` backend for daemon history) |
| `scripts/` | Smoke tests, `launchd` install/uninstall/sync helpers, and `postinstall` hook |
| `docs/` | Architecture, deployment, and testing guides |

## Prerequisites

Tested primarily on **macOS (Apple Silicon)**.

- **Node.js ≥ 22.6** (used to run the daemon via `tsx`; Bun is not used for the daemon runtime because `node-pty` PTY polling requires Node)
- **Bun ≥ 1.1** (workspace package installs, typechecks, web/worker builds, tests)
- **tmux** (required for persistent sessions across daemon restarts)
- **fzf**, **jq**, **ripgrep** (required for `bin/ccfind` and history listing)
- **qrencode** (optional, for terminal QR codes in `cc-remote approve --qr`)
- **Cloudflare account** + `wrangler` (for remote access via Workers & Pages)

```bash
brew install bun node tmux fzf jq ripgrep qrencode
```

## Quick Start

### 1. Install Dependencies & CLI Symlinks

```bash
git clone https://github.com/zyw-981204/cc-remote.git
cd cc-remote
bun install
```

`postinstall` automatically restores the executable bit on `node-pty`'s `spawn-helper` when installed with Bun.

Link the CLIs onto your `PATH`:

```bash
mkdir -p ~/.local/bin
ln -sf "$PWD/daemon/bin/cc-remote" ~/.local/bin/cc-remote
ln -sf "$PWD/bin/ccfind" ~/.local/bin/ccfind
```

### 2. Local Development (No Cloudflare Needed)

Start the daemon and web dev server in two terminals:

```bash
# Terminal 1 — local daemon on ws://127.0.0.1:7777
CC_REMOTE_DAEMON_NAME=local-dev bun run --cwd daemon dev

# Terminal 2 — web UI on http://localhost:5173
bun run --cwd web dev
```

By default, sessions can only be spawned inside `CC_REMOTE_ALLOWED_DIRS` (`~/Desktop,~/work`). Override it with a comma-separated list of directories.

### 3. Deploy to Cloudflare (Remote Access)

1. **Create `~/.cc-remote/secrets.env` (`chmod 600`)**:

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

2. **Deploy the Worker** (`worker/`):

   ```bash
   cd worker
   bunx wrangler login
   bunx wrangler secret put JWT_SECRET
   bunx wrangler secret put BRIDGE_TOKEN
   bunx wrangler secret put APPROVE_PSK
   bunx wrangler deploy
   ```

   Record the deployed `https://cc-remote.<your-subdomain>.workers.dev` URL in `~/.cc-remote/secrets.env` (`WORKER_URL`).

3. **Build and deploy the Web UI** (`web/`):

   Copy `web/.env.production.example` to `web/.env.production` (gitignored) and set `VITE_WORKER_URL` to your Worker URL:

   ```bash
   cd ../web
   cp .env.production.example .env.production
   # Edit .env.production to set VITE_WORKER_URL=https://cc-remote.<your-subdomain>.workers.dev
   bun run build
   bunx wrangler pages deploy dist --project-name=<your-pages-project>
   ```

   Record the resulting Pages URL (for example `https://<your-pages-project>.pages.dev`) in `~/.cc-remote/secrets.env` (`PAGES_URL`), update `ALLOWED_ORIGINS` in `worker/wrangler.toml` to match your Pages origin, and re-run `bunx wrangler deploy` in `worker/`. For stricter CSP, you can also narrow `connect-src` in `web/public/_headers` from `*.workers.dev` to your exact Worker origin.

4. **Start the daemon and pair a browser**:

   ```bash
   cc-remote start --name my-mac
   cc-remote logs -f                 # confirm "cloudEnabled":true and "cloud control connected"
   cc-remote approve --qr            # scan on phone, or omit --qr to print a 5-minute pairing code
   ```

   For first-time emergency bootstrap (when the daemon bridge is offline), run `cc-remote approve --psk` to print the one-time `APPROVE_PSK`.

See [docs/DEPLOY.md](docs/DEPLOY.md) for the complete deployment and `launchd` setup walkthrough.

## CLI Reference

```bash
cc-remote start --name <n> [--foreground]  # Start daemon (name matches ^[a-z0-9-]{1,32}$)
cc-remote stop                             # Stop daemon (SIGTERM -> SIGKILL fallback)
cc-remote status                           # Check PID and :7777 listener
cc-remote logs [-f]                        # View ~/.cc-remote/daemon.log
cc-remote info                             # Print config paths, daemon state, Worker/Pages URLs
cc-remote approve [--qr|--copy|--psk] [--pages-url <url>]  # Issue one-time 5-min pairing code (or fallback PSK)
cc-remote launchd <install|uninstall|status|logs|refresh>
cc-remote tmux-ls                          # List local tmux sessions and adopt candidates
cc-remote adopt <tmux-name> [--cli claude|codex] [--alias X]
cc-remote tmux-kill <session-id>           # Force-kill underlying tmux session
cc-remote history list [--cli claude|codex|all] [--limit N]
cc-remote history resume <id-prefix> --cli claude|codex [--mode fork|in-place]
```

## Optional OPC Viewer

The daemon includes an optional read-only `/api/opc/*` JSON interface (rendered at `/opc` in the web UI) for viewing structured product charters, journals, decisions, lessons, and proposals from a local multi-agent workspace directory. It is **disabled by default**—set `OPC_DIR=/path/to/workspace` before starting the daemon to enable it.

## Tests & Verification

```bash
bun test                               # Unit tests (secret redaction)
bun run typecheck                      # Typecheck all 4 workspaces
bun run build                          # Build shared, daemon, web, worker
bun run scripts/smoke.ts               # End-to-end local daemon smoke test
bun run scripts/smoke-redact.ts        # Egress secret redaction smoke test
bun run scripts/smoke-restart.ts       # tmux session persistence across SIGTERM restart
bun run scripts/smoke-multi-daemon.ts  # Multi-daemon isolation smoke test
bun run scripts/smoke-history.ts       # History list/preview/resume smoke test (requires fzf/jq/rg)
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/TESTING.md](docs/TESTING.md) for details.

## License

[MIT](LICENSE)
