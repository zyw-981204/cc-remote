#!/usr/bin/env bun
/**
 * Phase 5：多 daemon smoke。
 *
 * 验证 daemon 端的 name 隔离 + tmux 前缀隔离：
 *   1. 起 daemon-A (name=smoke-a, port X, FAKE_HOME_A)
 *   2. 起 daemon-B (name=smoke-b, port Y, FAKE_HOME_B)
 *   3. spawn session on A → tmux session name 含 'ccr-smoke-a-'
 *   4. spawn session on B → tmux session name 含 'ccr-smoke-b-'
 *   5. 两 session 各自 attach + echo + kill
 *   6. 清理 daemon
 *
 * 不验证 worker DO 路由（需要 stub DO 或上云）—— 留给浏览器手动 E2E。
 */
import { spawn, execSync, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";
import { decodeFrame, encodeFrame, type Frame } from "../shared/src/index.ts";

const ROOT = join(import.meta.dir ?? __dirname, "..");
const DAEMON_ENTRY = join(ROOT, "daemon/src/cli.ts");
const TSX_BIN = join(ROOT, "daemon/node_modules/.bin/tsx");

interface DaemonInst {
  name: string;
  port: number;
  fakeHome: string;
  cwd: string;
  child: ChildProcess;
  ws?: WebSocket;
  /** 全局收件 buffer（必须，因为 daemon 连接时主动发 hello-ok，早于任何 waitForFrame 监听）。 */
  incoming?: Frame[];
  /** Pending waiters；新帧到达时按 pred 匹配并 resolve。 */
  waiters?: {
    pred: (f: Frame) => boolean;
    resolve: (f: Frame) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    label: string;
  }[];
}

function log(...args: unknown[]) {
  // eslint-disable-next-line no-console
  console.log("[smoke-multi]", ...args);
}

async function waitForPort(port: number, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      const ok = await new Promise<boolean>((resolve) => {
        ws.once("open", () => {
          ws.close();
          resolve(true);
        });
        ws.once("error", () => resolve(false));
      });
      if (ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`daemon WS on :${port} did not come up in time`);
}

function startDaemon(name: string, port: number): DaemonInst {
  const fakeHome = mkdtempSync(join(tmpdir(), `cc-remote-multi-${name}-home-`));
  const cwd = mkdtempSync(join(tmpdir(), `cc-remote-multi-${name}-cwd-`));
  log(`spawning daemon ${name} on port ${port}`);
  const child = spawn(TSX_BIN, [DAEMON_ENTRY], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: fakeHome,
      CC_REMOTE_DAEMON_NAME: name,
      CC_REMOTE_PORT: String(port),
      CC_REMOTE_ALLOWED_DIRS: cwd,
      CC_REMOTE_CLAUDE_BIN: "/bin/bash",
      CC_REMOTE_CODEX_BIN: "/bin/bash",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (b) => process.stdout.write(`[${name}] ${b}`));
  child.stderr?.on("data", (b) => process.stderr.write(`[${name}-err] ${b}`));
  return { name, port, fakeHome, cwd, child };
}

async function openWs(d: DaemonInst): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${d.port}`);
  d.incoming = [];
  d.waiters = [];
  // 永久 message handler：所有帧入 incoming，匹配 pending waiter 立刻 resolve
  ws.on("message", (raw: Buffer) => {
    let f: Frame;
    try {
      f = decodeFrame(raw.toString());
    } catch {
      return;
    }
    d.incoming!.push(f);
    for (let i = d.waiters!.length - 1; i >= 0; i--) {
      const w = d.waiters![i]!;
      if (w.pred(f)) {
        clearTimeout(w.timer);
        d.waiters!.splice(i, 1);
        w.resolve(f);
      }
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  d.ws = ws;
  return ws;
}

function waitForFrame(
  d: DaemonInst,
  pred: (f: Frame) => boolean,
  timeoutMs = 5000,
  label = "frame",
): Promise<Frame> {
  // 先扫现有 buffer
  for (let i = 0; i < (d.incoming?.length ?? 0); i++) {
    const f = d.incoming![i]!;
    if (pred(f)) {
      d.incoming!.splice(i, 1);
      return Promise.resolve(f);
    }
  }
  // 否则等下一帧
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const idx = d.waiters!.findIndex((w) => w.timer === timer);
      if (idx >= 0) d.waiters!.splice(idx, 1);
      reject(new Error(`timeout waiting for ${label}`));
    }, timeoutMs);
    d.waiters!.push({ pred, resolve, reject, timer, label });
  });
}

function send(ws: WebSocket, frame: Frame) {
  ws.send(encodeFrame(frame));
}

function killDaemon(d: DaemonInst) {
  try {
    d.ws?.close();
  } catch {
    /* ignore */
  }
  try {
    if (!d.child.killed) d.child.kill("SIGTERM");
  } catch {
    /* ignore */
  }
}

async function killTmuxByName(prefix: string) {
  // 兜底清理：杀掉所有 ccr-<prefix>- 开头的 tmux session
  try {
    const out = execSync(`tmux ls 2>/dev/null | awk -F: '{print $1}' | grep '^ccr-${prefix}-' || true`, {
      encoding: "utf-8",
    }).trim();
    if (!out) return;
    for (const name of out.split("\n")) {
      if (!name) continue;
      try {
        execSync(`tmux kill-session -t ${name} 2>/dev/null || true`);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

async function runMultiSmoke() {
  const PORT_A = 19100 + Math.floor(Math.random() * 200);
  const PORT_B = PORT_A + 1;
  const daemonA = startDaemon("smoke-a", PORT_A);
  const daemonB = startDaemon("smoke-b", PORT_B);

  let exitErr: Error | null = null;

  try {
    await waitForPort(PORT_A, 5000);
    await waitForPort(PORT_B, 5000);
    log("both daemons up");

    const wsA = await openWs(daemonA);
    const wsB = await openWs(daemonB);
    log("both ws connected");

    // hello（daemon 不验，但发了避免协议奇怪）
    send(wsA, { t: "hello", role: "browser", token: "smoke" });
    send(wsB, { t: "hello", role: "browser", token: "smoke" });
    await waitForFrame(daemonA, (f) => f.t === "hello-ok", 3000, "A hello-ok");
    await waitForFrame(daemonB, (f) => f.t === "hello-ok", 3000, "B hello-ok");

    // spawn session on A
    send(wsA, { t: "spawn", cli: "claude", cwd: daemonA.cwd, alias: "multi-a" });
    const spawnA = await waitForFrame(
      daemonA,
      (f) => f.t === "spawn-ok" || f.t === "spawn-fail",
      8000,
      "A spawn",
    );
    if (spawnA.t !== "spawn-ok") {
      throw new Error(`A spawn failed: ${JSON.stringify(spawnA)}`);
    }
    const sessionA = spawnA.session.id;
    log(`A spawned session ${sessionA}`);

    // spawn session on B
    send(wsB, { t: "spawn", cli: "claude", cwd: daemonB.cwd, alias: "multi-b" });
    const spawnB = await waitForFrame(
      daemonB,
      (f) => f.t === "spawn-ok" || f.t === "spawn-fail",
      8000,
      "B spawn",
    );
    if (spawnB.t !== "spawn-ok") {
      throw new Error(`B spawn failed: ${JSON.stringify(spawnB)}`);
    }
    const sessionB = spawnB.session.id;
    log(`B spawned session ${sessionB}`);

    // 验证 tmux 前缀隔离：ls 看 ccr-smoke-a-* 和 ccr-smoke-b-*
    const tmuxLs = execSync("tmux ls 2>/dev/null | awk -F: '{print $1}'", {
      encoding: "utf-8",
    }).trim();
    log(`tmux sessions: ${tmuxLs.split("\n").join(", ")}`);

    const expectedA = `ccr-smoke-a-${sessionA}`;
    const expectedB = `ccr-smoke-b-${sessionB}`;
    if (!tmuxLs.includes(expectedA)) {
      throw new Error(`expected tmux session ${expectedA} not found, got: ${tmuxLs}`);
    }
    if (!tmuxLs.includes(expectedB)) {
      throw new Error(`expected tmux session ${expectedB} not found, got: ${tmuxLs}`);
    }
    log("tmux 前缀隔离 ✓ (A: ccr-smoke-a-, B: ccr-smoke-b-)");

    // ---- 跨 daemon 不互杀验证（防回归：Phase 3 cleanup 误杀其他 daemon 的 tmux session）----
    // 起第三个 daemon (smoke-c)，restoreFromTmux 时它会看到 ccr-smoke-a-* 和 ccr-smoke-b-*，
    // 都不是自己 prefix 也不在自己 sessions.json 里 → 必须**完全跳过**（ownership=other），
    // 而不是 "unknown ccr, killing" 把 A/B 的 session 杀掉。
    log("起第三个 daemon (smoke-c) 验证 cross-daemon 不互杀");
    const PORT_C = PORT_B + 1;
    const daemonC = startDaemon("smoke-c", PORT_C);
    let crossKillOk = false;
    try {
      await waitForPort(PORT_C, 5000);
      // 等 restoreFromTmux 跑完（daemon 启动后立刻调）
      await new Promise((r) => setTimeout(r, 500));
      // 验证 A 和 B 的 tmux session 仍在
      const tmuxLsAfter = execSync("tmux ls 2>/dev/null | awk -F: '{print $1}'", {
        encoding: "utf-8",
      }).trim();
      if (!tmuxLsAfter.includes(expectedA)) {
        throw new Error(
          `cross-daemon kill bug: ccr-smoke-a-* killed by smoke-c startup! after: ${tmuxLsAfter}`,
        );
      }
      if (!tmuxLsAfter.includes(expectedB)) {
        throw new Error(
          `cross-daemon kill bug: ccr-smoke-b-* killed by smoke-c startup! after: ${tmuxLsAfter}`,
        );
      }
      crossKillOk = true;
      log("cross-daemon 不互杀 ✓ (smoke-c 启动后 A/B session 仍在)");
    } finally {
      killDaemon(daemonC);
      // smoke-c 没 spawn 任何 session，不需要额外 cleanup
    }
    if (!crossKillOk) {
      throw new Error("cross-daemon kill check did not complete");
    }

    // attach + echo round-trip on A
    send(wsA, { t: "attach", sessionId: sessionA });
    await waitForFrame(daemonA, (f) => f.t === "attach-ok", 3000, "A attach-ok");
    send(wsA, {
      t: "input",
      sessionId: sessionA,
      b64: Buffer.from("echo multi-a-marker\n").toString("base64"),
    });
    const dataA = await waitForFrame(
      daemonA,
      (f) => {
        if (f.t !== "data") return false;
        const text = Buffer.from(f.b64, "base64").toString("utf-8");
        return text.includes("multi-a-marker");
      },
      5000,
      "A data echo",
    );
    log(`A echo ✓ (seq=${dataA.t === "data" ? dataA.seq : "?"})`);

    // attach + echo round-trip on B (隔离验证)
    send(wsB, { t: "attach", sessionId: sessionB });
    await waitForFrame(daemonB, (f) => f.t === "attach-ok", 3000, "B attach-ok");
    send(wsB, {
      t: "input",
      sessionId: sessionB,
      b64: Buffer.from("echo multi-b-marker\n").toString("base64"),
    });
    await waitForFrame(
      daemonB,
      (f) => {
        if (f.t !== "data") return false;
        const text = Buffer.from(f.b64, "base64").toString("utf-8");
        return text.includes("multi-b-marker");
      },
      5000,
      "B data echo",
    );
    log("B echo ✓");

    // kill 两边各 session
    send(wsA, { t: "kill", sessionId: sessionA });
    await waitForFrame(
      daemonA,
      (f) => f.t === "exit" && f.sessionId === sessionA,
      5000,
      "A exit",
    );
    send(wsB, { t: "kill", sessionId: sessionB });
    await waitForFrame(
      daemonB,
      (f) => f.t === "exit" && f.sessionId === sessionB,
      5000,
      "B exit",
    );
    log("两 session 各自 kill + exit ✓");

    log("ALL MULTI-DAEMON SMOKE CHECKS PASSED ✅");
  } catch (e) {
    exitErr = e as Error;
  } finally {
    killDaemon(daemonA);
    killDaemon(daemonB);
    // 兜底清 tmux（防止 daemon 异常退出残留）
    await new Promise((r) => setTimeout(r, 300));
    await killTmuxByName("smoke-a");
    await killTmuxByName("smoke-b");
    await killTmuxByName("smoke-c");
  }

  if (exitErr) {
    console.error("[smoke-multi] FAIL:", exitErr.message);
    process.exit(1);
  }
}

void runMultiSmoke();
