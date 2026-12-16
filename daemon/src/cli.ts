/**
 * cc-remote daemon 主入口。
 *
 * P0：本地 WS server 提供给浏览器直连。
 * P1：加 outbound WSS 连 Cloudflare Worker。
 */
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { loadConfig } from "./config";
import { SessionManager } from "./session";
import { SessionStore } from "./session-store";
import { startLocalWsServer } from "./ws-server";
import { CloudBridge } from "./cloud-ws";
import { resolveOpcDir, validateOpcDir } from "./opc/data";
import { cleanOldPastes } from "./paste-image";
import { reapOrphanProcesses } from "./reaper";

const CONFIG_DIR = join(homedir(), ".cc-remote");

function log(msg: string) {
  // eslint-disable-next-line no-console
  console.log(JSON.stringify({ level: "info", msg, ts: new Date().toISOString() }));
}

function logError(msg: string) {
  // eslint-disable-next-line no-console
  console.error(JSON.stringify({ level: "error", msg, ts: new Date().toISOString() }));
}

async function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(true));
    server.once("listening", () => { server.close(() => resolve(false)); });
    server.listen(port, "127.0.0.1");
  });
}

function findPidOnPort(port: number): number | null {
  try {
    const out = execFileSync(
      "lsof",
      ["-iTCP:" + port, "-sTCP:LISTEN", "-P", "-n", "-F", "p"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    for (const line of out.split("\n")) {
      if (line.startsWith("p")) {
        const pid = Number(line.slice(1).trim());
        if (Number.isFinite(pid) && pid > 0) return pid;
      }
    }
  } catch {
    // lsof not found or no process
  }
  return null;
}

function isCcRemoteProcess(pid: number): boolean {
  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    // Must match cc-remote's own paths — "daemon" alone is too broad (dockerd, postgres, etc.)
    return (
      out.includes("/cc-remote/daemon/src/cli.ts") ||
      out.includes("/cc-remote/daemon/bin/cc-remote") ||
      out.includes("Application Support/cc-remote/runtime/daemon/")
    );
  } catch {
    return false;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(
  check: () => Promise<boolean>,
  opts: { timeoutMs: number; intervalMs?: number },
): Promise<boolean> {
  const interval = opts.intervalMs ?? 200;
  const deadline = Date.now() + opts.timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, interval));
  }
  return false;
}

async function preflightSelfCheck(port: number): Promise<void> {
  // 1. EADDRINUSE（主路径）
  if (await portInUse(port)) {
    const occupant = findPidOnPort(port);
    if (occupant && isCcRemoteProcess(occupant)) {
      log(`preflight: port ${port} occupied by cc-remote pid=${occupant}, sending SIGTERM`);
      try { process.kill(occupant, "SIGTERM"); } catch { /* already gone */ }
      const cleared = await waitFor(async () => !(await portInUse(port)), { timeoutMs: 3000 });
      if (!cleared) {
        try { process.kill(occupant, "SIGKILL"); } catch { /* already gone */ }
        await waitFor(async () => !(await portInUse(port)), { timeoutMs: 1500 });
      }
      if (await portInUse(port)) {
        logError(`preflight: :${port} still occupied after SIGKILL, refusing to start`);
        process.exit(2);
      }
      log(`preflight: cleared stale cc-remote daemon pid=${occupant}`);
    } else {
      logError(`preflight: :${port} occupied by foreign pid=${occupant ?? "unknown"}, refusing to start`);
      process.exit(2);
    }
  }

  // 2. stale pid file（辅助清理，launchd 路径不写 pid file）
  const pidFile = join(CONFIG_DIR, "daemon.pid");
  if (existsSync(pidFile)) {
    try {
      const oldPid = Number(readFileSync(pidFile, "utf8").trim());
      if (oldPid && !isProcessAlive(oldPid)) {
        unlinkSync(pidFile);
        log("preflight: removed stale daemon.pid");
      }
    } catch {
      // ignore read/unlink errors
    }
  }
}

async function main() {
  // Phase 3: 多 daemon 联邦 — 必须携带合法的 daemon name 才允许启动
  const daemonName = process.env.CC_REMOTE_DAEMON_NAME;
  if (!daemonName || !/^[a-z0-9-]{1,32}$/.test(daemonName)) {
    // eslint-disable-next-line no-console
    console.error(
      "CC_REMOTE_DAEMON_NAME missing or invalid. " +
      "Use 'cc-remote start --name <n>' (n must match ^[a-z0-9-]{1,32}$).",
    );
    process.exit(1);
  }

  const cfg = loadConfig();

  // C.1: preflight self-check（EADDRINUSE + stale pid file）
  await preflightSelfCheck(cfg.localWsPort);

  // C.2: reap orphan tmux attach helpers before restoring sessions
  // Construct store early so reaper can check which session IDs are known
  const store = new SessionStore(cfg.configDir, daemonName);
  reapOrphanProcesses(daemonName, store);

  const manager = new SessionManager(cfg, daemonName);
  // 启动时尝试恢复 tmux 里幸存的 session（daemon 上次重启 / 崩溃留下的）
  manager.restoreFromTmux();
  // 清理超过 7 天的粘贴图片缓存
  cleanOldPastes();
  const wsServer = startLocalWsServer({ port: cfg.localWsPort, manager, cfg });

  // P1: 如果配置了 bridge_url + bridge_token，启动 outbound WSS
  let cloud: CloudBridge | null = null;
  if (cfg.bridgeUrl && cfg.bridgeToken) {
    cloud = new CloudBridge({
      bridgeUrl: cfg.bridgeUrl,
      bridgeToken: cfg.bridgeToken,
      manager,
      allowedDirs: cfg.allowedDirs,
      daemonName,
    });
    cloud.start();
  }

  const opcDir = resolveOpcDir();
  const opcCheck = opcDir ? validateOpcDir(opcDir) : null;

  // eslint-disable-next-line no-console
  console.log(
    JSON.stringify({
      level: "info",
      msg: "cc-remote daemon started",
      daemonName,
      port: cfg.localWsPort,
      cloudEnabled: cloud !== null,
      allowedDirs: cfg.allowedDirs,
      opcEnabled: opcDir !== null,
      ...(opcDir
        ? {
            opcDir,
            opcOk: opcCheck?.ok ?? false,
            opcReason: opcCheck?.reason,
          }
        : {}),
      ts: new Date().toISOString(),
    }),
  );

  const shutdown = async (signal: string) => {
    // eslint-disable-next-line no-console
    console.log(
      JSON.stringify({ level: "info", msg: "shutdown begin", signal, ts: new Date().toISOString() }),
    );
    if (cloud) await cloud.stop();
    await wsServer.close();
    await manager.shutdown();
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGHUP", () => void shutdown("SIGHUP"));

  // keep alive
  setInterval(() => {}, 1 << 30);
}

void main();
