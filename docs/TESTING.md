# Testing Guide

## Prerequisites

- **Node.js ≥ 22.6**
- **Bun ≥ 1.1**
- **tmux**
- **fzf**, **jq**, **ripgrep** (required for `scripts/smoke-history.ts` and `bin/ccfind`)

Install workspace dependencies first:

```bash
bun install
```

`postinstall` ensures `node-pty`'s `spawn-helper` binary has execute permissions.

## Automated Checks

### Unit Tests & Static Checks

```bash
# Unit tests (egress secret redaction)
bun test

# TypeScript checks across shared, daemon, web, and worker
bun run typecheck

# Full workspace build
bun run build
```

### End-to-End Smoke Tests

All smoke scripts isolate state inside temporary directories (`HOME` and `CC_REMOTE_ALLOWED_DIRS` overrides) and substitute `/bin/bash` for `claude`/`codex`, so they do not require real CLI credentials or touch `~/.cc-remote`:

```bash
# Local WebSocket round-trip: spawn -> attach -> input -> output -> kill
bun run scripts/smoke.ts

# Egress secret redaction through a fake bridge WebSocket server
bun run scripts/smoke-redact.ts

# Session survival across daemon SIGTERM restart (tmux persistence)
bun run scripts/smoke-restart.ts

# Multi-daemon name & tmux prefix isolation
bun run scripts/smoke-multi-daemon.ts

# History discovery, preview, and fork resume (requires fzf, jq, ripgrep)
bun run scripts/smoke-history.ts
```

## Manual Local Browser Verification

Start the daemon and frontend in separate terminals:

```bash
# Terminal 1
CC_REMOTE_DAEMON_NAME=local-dev CC_REMOTE_ALLOWED_DIRS=/tmp,~/Desktop bun run --cwd daemon dev

# Terminal 2
bun run --cwd web dev
```

Open `http://localhost:5173/` and verify:

1. Header connection indicator is online.
2. Spawning a session inside an allowed directory succeeds (use `CC_REMOTE_CLAUDE_BIN=/bin/bash` if `claude` is not installed).
3. Spawning outside `CC_REMOTE_ALLOWED_DIRS` is rejected with `cwd not in allowed_dirs`.
4. Typing in the xterm.js terminal echoes back and syncs across multiple browser tabs.
5. Refreshing the page replays recent output from the ring buffer.
6. Killing the session removes it cleanly.

## Common Issues

- **`posix_spawnp failed`**: Run `bun run scripts/postinstall.mjs` to restore execute bits on `node-pty`'s `spawn-helper`.
- **Daemon refuses to start (`CC_REMOTE_DAEMON_NAME missing or invalid`)**: Provide a daemon name matching `^[a-z0-9-]{1,32}$` via `CC_REMOTE_DAEMON_NAME` or `cc-remote start --name <name>`.
- **Port `7777` already in use**: Check `lsof -iTCP:7777 -sTCP:LISTEN -P` or override `CC_REMOTE_PORT`.
