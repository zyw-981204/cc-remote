#!/usr/bin/env bun
/**
 * tmux 持久化端到端冒烟（任务里的"验收 gate 3"）：
 *
 *   1. 启动 daemon（用 /bin/bash 模拟 claude binary）
 *   2. WS 连接，spawn 一个 session
 *   3. attach → 输入 `echo MARK_BEFORE_RESTART\n` → 看到回显
 *   4. ws.close()
 *   5. daemon SIGTERM（优雅退出）
 *   6. **同一个端口、同一个 ~/.cc-remote configDir** 重新启动 daemon
 *   7. WS 再次连接 → session-list 应该还能看到刚才的 sessionId（status=running）
 *   8. attach → ring buffer 中应能看到 `MARK_BEFORE_RESTART`（输出连续性）
 *   9. 输入 `echo MARK_AFTER_RESTART\n` → 应能收到回显（输入通路还活着）
 *  10. kill session（真杀 tmux session） → 等 exit 帧
 *  11. 清理（防御性 kill 残留的 tmux session）
 *
 * 任何一步失败 process.exit(1)。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { WebSocket } from "ws";
import { decodeFrame, encodeFrame, type Frame } from "../shared/src/index.ts";

const ROOT = join(import.meta.dir ?? __dirname, "..");
const DAEMON_ENTRY = join(ROOT, "daemon/src/cli.ts");

// 隔离 configDir：用一个临时目录覆盖 HOME，让 ~/.cc-remote 落在 tmp 里
// 这样 sessions.json 不会污染用户真正的 ~/.cc-remote
const FAKE_HOME = mkdtempSync(join(tmpdir(), "cc-remote-restart-home-"));
const TMP_CWD = mkdtempSync(join(tmpdir(), "cc-remote-restart-cwd-"));
const PORT = 18500 + Math.floor(Math.random() * 500);

function log(...args: unknown[]) {
  // eslint-disable-next-line no-console
  console.log("[smoke-restart]", ...args);
}

function tmuxInstalled(): boolean {
  try {
    execFileSync("tmux", ["-V"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function waitForPort(port: number, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const ok = await new Promise<boolean>((resolve) => {
      ws.once("open", () => {
        ws.close();
        resolve(true);
      });
      ws.once("error", () => resolve(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("daemon WS did not come up in time");
}

function startDaemon(): ChildProcess {
  const tsxBin = join(ROOT, "daemon/node_modules/.bin/tsx");
  const child = spawn(tsxBin, [DAEMON_ENTRY], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: FAKE_HOME, // 让 configDir = $FAKE_HOME/.cc-remote
      CC_REMOTE_DAEMON_NAME: "smoke-restart",
      CC_REMOTE_PORT: String(PORT),
      CC_REMOTE_ALLOWED_DIRS: TMP_CWD,
      CC_REMOTE_CLAUDE_BIN: "/bin/bash",
      CC_REMOTE_CODEX_BIN: "/bin/bash",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (b) => process.stdout.write(`[daemon] ${b}`));
  child.stderr?.on("data", (b) => process.stderr.write(`[daemon-err] ${b}`));
  return child;
}

async function stopDaemon(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    const done = () => resolve();
    child.once("exit", done);
    setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
      resolve();
    }, 4000);
  });
}

function openWs(): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

interface FrameSink {
  incoming: Frame[];
  send: (f: Frame) => void;
  awaitFrame: (pred: (f: Frame) => boolean, timeoutMs?: number, label?: string) => Promise<Frame>;
  close: () => void;
}

function makeFrameSink(ws: WebSocket): FrameSink {
  const incoming: Frame[] = [];
  const waiters: Array<{
    pred: (f: Frame) => boolean;
    resolve: (f: Frame) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  ws.on("message", (buf) => {
    try {
      const frame = decodeFrame(buf.toString());
      incoming.push(frame);
      log("recv", frame.t);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i]!;
        if (w.pred(frame)) {
          clearTimeout(w.timer);
          waiters.splice(i, 1);
          w.resolve(frame);
        }
      }
    } catch {
      // ignore invalid frame
    }
  });
  return {
    incoming,
    send(f) {
      ws.send(encodeFrame(f));
    },
    awaitFrame(pred, timeoutMs = 5000, label = "frame") {
      return new Promise<Frame>((resolve, reject) => {
        const existing = incoming.find(pred);
        if (existing) return resolve(existing);
        const timer = setTimeout(() => {
          reject(new Error(`timeout waiting for ${label}`));
        }, timeoutMs);
        waiters.push({ pred, resolve, reject, timer });
      });
    },
    close() {
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
  };
}

async function killStrayTmuxSessions(): Promise<void> {
  // 防御性：测试结束清理所有 ccr-* tmux session（避免污染用户 tmux 环境）
  try {
    const out = execFileSync(
      "tmux",
      ["list-sessions", "-F", "#{session_name}"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    for (const name of out.split("\n")) {
      if (name.startsWith("ccr-")) {
        try {
          execFileSync("tmux", ["kill-session", "-t", name], { stdio: "ignore" });
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // no server / no sessions
  }
}

async function run() {
  if (!tmuxInstalled()) {
    log("tmux not installed → skipping (this test only validates the tmux path)");
    process.exit(0);
  }

  let daemon: ChildProcess | null = null;
  let sink: FrameSink | null = null;
  let exitErr: Error | null = null;
  let sessionId: string | null = null;

  const cleanup = async () => {
    if (sink) sink.close();
    if (daemon) await stopDaemon(daemon);
    await killStrayTmuxSessions();
    try {
      if (existsSync(FAKE_HOME)) rmSync(FAKE_HOME, { recursive: true, force: true });
      if (existsSync(TMP_CWD)) rmSync(TMP_CWD, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  try {
    log(
      "starting daemon #1 on port",
      PORT,
      "HOME=",
      FAKE_HOME,
      "cwd=",
      TMP_CWD,
    );
    daemon = startDaemon();
    await waitForPort(PORT, 6000);
    log("daemon #1 up");

    let ws = await openWs();
    sink = makeFrameSink(ws);

    sink.send({ t: "hello", role: "browser", token: "" });
    await sink.awaitFrame((f) => f.t === "hello-ok", 3000, "hello-ok #1");

    sink.send({ t: "session-list" });
    const list1 = (await sink.awaitFrame(
      (f) => f.t === "session-list-result",
      3000,
      "list #1",
    )) as Extract<Frame, { t: "session-list-result" }>;
    if (list1.sessions.length !== 0) {
      throw new Error(`expected empty list before spawn, got ${list1.sessions.length}`);
    }

    sink.send({ t: "spawn", cli: "claude", cwd: TMP_CWD, alias: "restart-smoke" });
    const spawned = await sink.awaitFrame(
      (f) => f.t === "spawn-ok" || f.t === "spawn-fail",
      6000,
      "spawn",
    );
    if (spawned.t !== "spawn-ok") {
      throw new Error(`spawn failed: ${(spawned as { reason: string }).reason}`);
    }
    sessionId = spawned.session.id;
    log("spawned session", sessionId);

    sink.send({ t: "attach", sessionId });
    await sink.awaitFrame(
      (f) => f.t === "attach-ok" && (f as { sessionId: string }).sessionId === sessionId!,
      3000,
      "attach-ok #1",
    );

    // 等 tmux 把 bash prompt 渲染出来，再发输入
    await new Promise((r) => setTimeout(r, 700));

    const beforeCmd = "echo MARK_BEFORE_RESTART\n";
    sink.send({
      t: "input",
      sessionId,
      b64: Buffer.from(beforeCmd, "utf-8").toString("base64"),
    });
    await sink.awaitFrame(
      (f) => {
        if (f.t !== "data") return false;
        const fd = f as { sessionId: string; b64: string };
        if (fd.sessionId !== sessionId) return false;
        const decoded = Buffer.from(fd.b64, "base64").toString("utf-8");
        return decoded.includes("MARK_BEFORE_RESTART");
      },
      6000,
      "MARK_BEFORE_RESTART echo",
    );
    log("pre-restart echo ✓");

    // 等一下让 ring buffer 写稳
    await new Promise((r) => setTimeout(r, 300));

    // 优雅停 daemon
    sink.close();
    sink = null;
    log("stopping daemon #1 (SIGTERM)");
    await stopDaemon(daemon);
    daemon = null;
    log("daemon #1 stopped");

    // 等一下确保端口释放
    await new Promise((r) => setTimeout(r, 500));

    // 启动 daemon #2（同 HOME / 同端口）
    log("starting daemon #2 (same HOME)");
    daemon = startDaemon();
    await waitForPort(PORT, 6000);
    log("daemon #2 up");

    ws = await openWs();
    sink = makeFrameSink(ws);
    sink.send({ t: "hello", role: "browser", token: "" });
    await sink.awaitFrame((f) => f.t === "hello-ok", 3000, "hello-ok #2");

    // 列表应该还能看到刚才的 session（status running）
    sink.send({ t: "session-list" });
    const list2 = (await sink.awaitFrame(
      (f) => f.t === "session-list-result",
      3000,
      "list #2",
    )) as Extract<Frame, { t: "session-list-result" }>;
    const restored = list2.sessions.find((s) => s.id === sessionId);
    if (!restored) {
      throw new Error(
        `restored session ${sessionId} not in list after restart; got ${JSON.stringify(list2.sessions.map((s) => s.id))}`,
      );
    }
    if (restored.status !== "running") {
      throw new Error(`restored session status=${restored.status}, expected running`);
    }
    if (restored.alias !== "restart-smoke") {
      throw new Error(`restored alias=${restored.alias}, expected restart-smoke`);
    }
    log("session persisted across restart ✓");

    // attach 并检查 ring buffer 是否仍含 BEFORE 标记
    sink.send({ t: "attach", sessionId });
    await sink.awaitFrame(
      (f) => f.t === "attach-ok" && (f as { sessionId: string }).sessionId === sessionId!,
      3000,
      "attach-ok #2",
    );
    // attach 后，tmux 会重绘 pane 内容（alt screen），含历史 MARK_BEFORE_RESTART
    await sink.awaitFrame(
      (f) => {
        if (f.t !== "data") return false;
        const fd = f as { sessionId: string; b64: string };
        if (fd.sessionId !== sessionId) return false;
        const decoded = Buffer.from(fd.b64, "base64").toString("utf-8");
        return decoded.includes("MARK_BEFORE_RESTART");
      },
      6000,
      "MARK_BEFORE_RESTART (post-restart replay)",
    );
    log("output continuity (BEFORE mark replayed) ✓");

    // 发新输入，证明输入通路也活着
    const afterCmd = "echo MARK_AFTER_RESTART\n";
    sink.send({
      t: "input",
      sessionId,
      b64: Buffer.from(afterCmd, "utf-8").toString("base64"),
    });
    await sink.awaitFrame(
      (f) => {
        if (f.t !== "data") return false;
        const fd = f as { sessionId: string; b64: string };
        if (fd.sessionId !== sessionId) return false;
        const decoded = Buffer.from(fd.b64, "base64").toString("utf-8");
        return decoded.includes("MARK_AFTER_RESTART");
      },
      6000,
      "MARK_AFTER_RESTART echo",
    );
    log("post-restart input ✓");

    // 真 kill
    sink.send({ t: "kill", sessionId });
    await sink.awaitFrame(
      (f) => f.t === "exit" && (f as { sessionId: string }).sessionId === sessionId!,
      8000,
      "exit",
    );
    log("kill + exit ✓");

    sink.close();
    sink = null;

    log("ALL RESTART SMOKE CHECKS PASSED ✅");
  } catch (e) {
    exitErr = e as Error;
    log("FAIL:", (e as Error).message);
  } finally {
    await cleanup();
    if (exitErr) process.exit(1);
    process.exit(0);
  }
}

void run();
