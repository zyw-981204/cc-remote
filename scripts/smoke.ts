#!/usr/bin/env bun
/**
 * P0 端到端冒烟：
 *   1. spawn daemon 子进程（用 bash 模拟 claude binary）
 *   2. 等 WS 监听就绪
 *   3. WS connect
 *   4. session-list 应为空
 *   5. spawn bash session
 *   6. attach
 *   7. 输入 `echo hello-cc-remote\n`，验证 stdout 含回响
 *   8. kill session
 *   9. 等待 exit 帧
 *  10. 清理
 *
 * 任何一步失败 process.exit(1)。
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";
import { decodeFrame, encodeFrame, type Frame } from "../shared/src/index.ts";

const ROOT = join(import.meta.dir ?? __dirname, "..");
const DAEMON_ENTRY = join(ROOT, "daemon/src/cli.ts");

const TMP = mkdtempSync(join(tmpdir(), "cc-remote-smoke-"));
// 隔离 HOME，让 ~/.cc-remote 落在临时目录里（不污染用户真正的 sessions.json）
const FAKE_HOME = mkdtempSync(join(tmpdir(), "cc-remote-smoke-home-"));
const PORT = 17777 + Math.floor(Math.random() * 1000);

function log(...args: unknown[]) {
  // eslint-disable-next-line no-console
  console.log("[smoke]", ...args);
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
      // ignore
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("daemon WS did not come up in time");
}

async function runSmoke() {
  log("starting daemon on port", PORT, "cwd allow", TMP);
  const tsxBin = join(ROOT, "daemon/node_modules/.bin/tsx");
  const child = spawn(
    tsxBin,
    [DAEMON_ENTRY],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        HOME: FAKE_HOME, // 让 configDir = $FAKE_HOME/.cc-remote，隔离真实 sessions.json
        CC_REMOTE_PORT: String(PORT),
        CC_REMOTE_ALLOWED_DIRS: TMP,
        CC_REMOTE_CLAUDE_BIN: "/bin/bash",
        CC_REMOTE_CODEX_BIN: "/bin/bash",
        // Phase 3: daemon 必须有合法 name 才能启动
        CC_REMOTE_DAEMON_NAME: "smoke-daemon",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.on("data", (b) => process.stdout.write(`[daemon] ${b}`));
  child.stderr.on("data", (b) => process.stderr.write(`[daemon-err] ${b}`));

  let exitErr: Error | null = null;
  const cleanup = async () => {
    if (!child.killed) child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    if (!child.killed) child.kill("SIGKILL");
  };

  try {
    await waitForPort(PORT, 5000);
    log("daemon up");

    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    log("ws connected");

    const incoming: Frame[] = [];
    const waiters: Array<{
      pred: (f: Frame) => boolean;
      resolve: (f: Frame) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }> = [];

    ws.on("message", (buf) => {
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
    });

    function send(f: Frame) {
      ws.send(encodeFrame(f));
    }
    function awaitFrame(pred: (f: Frame) => boolean, timeoutMs = 5000, label = "frame"): Promise<Frame> {
      return new Promise<Frame>((resolve, reject) => {
        const existing = incoming.find(pred);
        if (existing) return resolve(existing);
        const timer = setTimeout(() => {
          reject(new Error(`timeout waiting for ${label}`));
        }, timeoutMs);
        waiters.push({ pred, resolve, reject, timer });
      });
    }

    send({ t: "hello", role: "browser", token: "" });
    await awaitFrame((f) => f.t === "hello-ok", 3000, "hello-ok");

    send({ t: "session-list" });
    const list1 = (await awaitFrame((f) => f.t === "session-list-result", 3000, "list1")) as
      Extract<Frame, { t: "session-list-result" }>;
    if (list1.sessions.length !== 0) {
      throw new Error(`expected empty session list, got ${list1.sessions.length}`);
    }
    log("session list empty ✓");

    send({ t: "spawn", cli: "claude", cwd: TMP, alias: "smoke" });
    const spawned = (await awaitFrame(
      (f) => f.t === "spawn-ok" || f.t === "spawn-fail",
      5000,
      "spawn result",
    )) as Frame;
    if (spawned.t !== "spawn-ok") {
      throw new Error(`spawn failed: ${(spawned as any).reason}`);
    }
    const sessionId = spawned.session.id;
    log("spawned session", sessionId);

    send({ t: "attach", sessionId });
    await awaitFrame((f) => f.t === "attach-ok" && (f as any).sessionId === sessionId, 3000, "attach-ok");

    // send echo command
    const cmd = "echo hello-cc-remote\n";
    send({
      t: "input",
      sessionId,
      b64: Buffer.from(cmd, "utf-8").toString("base64"),
    });

    // wait for response containing "hello-cc-remote"
    await awaitFrame(
      (f) => {
        if (f.t !== "data" || (f as any).sessionId !== sessionId) return false;
        const decoded = Buffer.from((f as any).b64, "base64").toString("utf-8");
        return decoded.includes("hello-cc-remote");
      },
      5000,
      "echo output",
    );
    log("echo round-trip ✓");

    send({ t: "kill", sessionId });
    await awaitFrame(
      (f) => f.t === "exit" && (f as any).sessionId === sessionId,
      6000,
      "exit",
    );
    log("kill + exit ✓");

    ws.close();
    log("ALL SMOKE CHECKS PASSED ✅");
  } catch (e) {
    exitErr = e as Error;
    log("FAIL:", (e as Error).message);
  } finally {
    await cleanup();
    if (exitErr) process.exit(1);
    process.exit(0);
  }
}

void runSmoke();
