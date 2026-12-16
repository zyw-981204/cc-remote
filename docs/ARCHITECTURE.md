# Architecture

This document describes the current runtime architecture of `cc-remote`.

## 1. System Topology (Multi-Daemon Federation)

```text
[Phone / Tablet / Desktop Browsers × N]              your-pages-project.pages.dev
        │ wss:// (one-time WS ticket)
        │ https:// (REST: /devices, /audit, /token/refresh, /daemons, ...)
        ▼
┌──────────────────────────────────────────────────────────────────────┐
│ Cloudflare Worker + Single Durable Object ("main")                   │
│   your-worker.example.workers.dev                                    │
│                                                                      │
│   daemons:              Map<name, DaemonConn>                        │
│   ringBuffer:           Map<"<name>/<sid>", Buffer>                  │
│   sessionListByDaemon:  Map<name, Session[]>                         │
│   daemonOfflineTimers:  5-minute grace cache while daemon reconnects │
│   devicesCache:         in-memory mirror hydrated from DO storage    │
│   auditStore:           SQLite-backed Durable Object storage         │
│                                                                      │
│   Auth: HS256 JWT (7d) + jti/device revocation + rate limit/lockout  │
└──────────────────────────────────────────────────────────────────────┘
        ▲                                      ▲
        │ wss:// (?bt=<BRIDGE_TOKEN>&name=<n>, outbound from daemon)
        │
   ┌────┴──────────┬──────────────┐
   │               │              │
[daemon A       [daemon B      ...]
 --name laptop]  --name desktop]
   │               │
   ├─ Egress secret redaction (5 pattern categories)
   ├─ tmux session prefix ccr-<daemonName>-<sid>
   ├─ ~/.cc-remote/sessions.json persistence (filtered by daemonName)
   ▼ PTY (node-pty)
[claude / codex CLI subprocesses]
```

### Core Invariants

- **Explicit daemon identity**: `CC_REMOTE_DAEMON_NAME` / `--name <n>` must match `^[a-z0-9-]{1,32}$`. Missing or invalid names fail fast at startup (no hostname fallback).
- **Single Durable Object**: All daemons and browser WebSockets connect to the `"main"` `SessionDO` instance.
- **Zero Workers KV**: All persistent state (devices, revocations, pairing codes, WS tickets, PSK usage, audit entries) lives in `SessionDO` SQLite storage (`state.storage`).
- **Duplicate daemon replacement**: A new daemon connecting with an already-active name replaces the older connection (close code `4003` `daemon-replaced`) and writes an audit record.
- **Per-daemon isolation**: Ring buffers are namespaced by `<daemonName>/<sessionId>` and `tmux` sessions by `ccr-<daemonName>-<sessionId>`.

## 2. Workspace Components

### `shared/` (`@cc-remote/shared`)

- `src/types.ts` — Zod schemas for `CliKind`, `SessionStatus` (including `"dead"`), `ExitReason`, `Session`, and `Device`.
- `src/protocol.ts` — Discriminated-union `FrameSchema` for all bidirectional WebSocket frames (`hello`, `daemon-online`, `daemon-offline`, `session-list`, `spawn`, `attach`, `data`, `input`, `resize`, `kill`, `force-kill`, `exit`, `list-dirs`, `list-tmux`, `adopt`, `list-history`, `history-preview`, `resume-history`, `live-chat-tail`, `paste-image`, `resume-dead`, etc.).

### `daemon/` (`@cc-remote/daemon`, Node 22 + `tsx`)

- `src/cli.ts` — Main daemon entrypoint: validates `CC_REMOTE_DAEMON_NAME`, runs port/PID preflight self-checks, reaps orphaned attach helpers, restores surviving `tmux` sessions, starts the local WebSocket/HTTP server (`:7777`), and starts the optional outbound `CloudBridge`.
- `src/cli-tool.ts` — User CLI (`daemon/bin/cc-remote`) covering `start`, `stop`, `status`, `logs`, `info`, `secrets`, `approve`, `launchd`, `tmux-ls`, `adopt`, `tmux-kill`, and `history`.
- `src/session.ts` & `src/tmux.ts` — Manages `node-pty` attached to `tmux` sessions, enforces `tmuxOwnership()` (`self` / `legacy` / `other` / `non-ccr`) during startup restore/cleanup so separate daemons never kill each other's sessions, and classifies exit reasons.
- `src/session-store.ts` — Persists session metadata (including `daemonName`, `cliSessionId`, and dead-session records) in `~/.cc-remote/sessions.json`.
- `src/cloud-ws.ts` — Outbound WSS bridge with heartbeat, reconnect backoff, and egress secret redaction.
- `src/redact.ts` — Redacts 5 secret pattern categories (`sk-*`, `ghp_*`/`github_pat_*`, `AKIA*`, JWT-like, `Bearer ...`) on daemon-to-Worker frames while preserving ANSI escapes and passing non-UTF-8 binary data untouched.
- `src/input-filter.ts` — Strips terminal response sequences (DA1, DA2, CPR) from browser `input` frames before writing to PTY stdin to prevent xterm.js response bleed-through.
- `src/history-store.ts` — Shells out to `bin/ccfind --json` for session discovery, extracts preview/full transcripts from `~/.claude/projects` and `~/.codex/sessions`, and supports `fork` and `in-place` resume.
- `src/dir-scanner.ts` — Scans `CC_REMOTE_ALLOWED_DIRS` (up to depth 2) to populate the web spawn directory picker.
- `src/paste-image.ts` — Writes pasted/uploaded images to temporary files (auto-cleaned after 7 days) for CLI attachment.
- `src/opc/` — Optional read-only HTTP handler for `/api/opc/*` (disabled by default; set `OPC_DIR` to enable).

### `worker/` (`@cc-remote/worker`, Cloudflare Worker + Durable Object)

- `src/index.ts` — HTTP API router, CORS handling, bearer JWT verification, rate-limit/lockout enforcement, and WebSocket upgrade forwarding to `SessionDO`.
- `src/auth.ts` — Minimal WebCrypto HS256 JWT sign/verify and SHA-256 hashing.
- `src/session-do.ts` — Single Durable Object managing online daemons, 5-minute offline grace timers, browser sockets, per-daemon session lists, per-session ring buffers, device registry cache, expiring tokens/codes/revocations, and internal RPC endpoints (`/__internal/*`).
- `src/audit-store.ts` — Stores and paginates audit events in Durable Object storage without logging sensitive inputs, tokens, or PSKs.

### `web/` (`@cc-remote/web`, React 19 + Vite + xterm.js)

- `src/lib/ws.ts` — Singleton WebSocket client with auto-reconnect, `targetDaemon` injection, fatal vs. recoverable auth error handling, and pending frame queueing.
- `src/lib/daemons.ts`, `sessions.ts`, `devices.ts`, `audit.ts`, `token.ts` — Client state and REST helpers.
- `src/pages/` — `List`, `Session` (xterm.js terminal + `LiveChatPanel`), `SpawnForm`, `HistoryList`, `Approve`, `Devices`, `AuditPage`, and optional `opc/*` views.

## 3. HTTP & WebSocket Endpoints

### Public HTTPS Endpoints

| Endpoint | Method | Auth | Description |
| --- | --- | --- | --- |
| `/`, `/health` | `GET` | None | Health check |
| `/devices/approve` | `POST` | Pairing code or `APPROVE_PSK` | Issues 7-day HS256 JWT and registers device |
| `/bridge/issue-code` | `POST` | `X-Bridge-Token` | Issues one-time 8-char pairing code (5 min TTL) |
| `/ws-ticket` | `POST` | Bearer JWT | Issues one-time WebSocket ticket (5 min TTL) |
| `/token/refresh` | `POST` | Bearer JWT | Refreshes JWT without revoking existing `jti` |
| `/devices/me/revoke` | `POST` | Bearer JWT | Revokes current token `jti` |
| `/devices` | `GET` | Bearer JWT | Lists paired devices with online status |
| `/devices/:id/kick` | `POST` | Bearer JWT | Revokes device and closes active WS (`4001`) |
| `/audit` | `GET` | Bearer JWT | Paginated audit event log |
| `/daemons` | `GET` | Bearer JWT | Lists online daemons and grace-period offline daemons |

### WebSocket Endpoints

| Path | Auth | Role |
| --- | --- | --- |
| `/ws/browser?ticket=<one-time>` | Consumed one-time ticket | Browser ↔ `SessionDO` |
| `/ws/bridge?bt=<BRIDGE_TOKEN>&name=<daemonName>` | `BRIDGE_TOKEN` + valid `DaemonName` | Daemon ↔ `SessionDO` |

Custom WebSocket close codes:
- `4001` — Device kicked (client stops auto-reconnecting)
- `4002` — Invalid daemon name
- `4003` — Replaced by a newer daemon connection with the same name

## 4. Local Files (`~/.cc-remote/`)

| File | Description |
| --- | --- |
| `secrets.env` | `JWT_SECRET`, `BRIDGE_TOKEN`, `APPROVE_PSK`, `WORKER_URL`, `PAGES_URL`, `DAEMON_NAME` (`chmod 600`) |
| `sessions.json` | Persisted live and dead session metadata |
| `daemon.log` | Background daemon stdout/stderr |
| `daemon.pid` | PID file for `cc-remote start` / `stop` |
| `launchd.{stdout,stderr}.log` | macOS LaunchAgent logs |
