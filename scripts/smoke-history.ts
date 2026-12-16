#!/usr/bin/env bun
/**
 * history-store + resume 路径冒烟（方案 D 后端 slice）。
 *
 *   1. 起 daemon（用 /bin/bash 充当 claude/codex binary）
 *   2. 在 FAKE_HOME 下种一个伪造的 ~/.claude/projects/<encoded-cwd>/<uuid>.jsonl
 *      （正确编码：tmp 目录路径 → '/' 全压 '-' + 前置 '-'）
 *   3. WS list-history → 应当能看到这条
 *   4. history-preview → 应当能看到 user message text
 *   5. resume-history --mode fork → 期待 resume-history-ok
 *      （bash 不真的认 --resume <id> --fork-session，但只要 spawn 拼对了参数 + tmux 起来
 *       就算成功；fork 模式下 alias 应该是 resume-claude-<8 位 id>）
 *   6. session-list 应能看到刚 resume 出的 session（status=running）
 *   7. kill + cleanup
 *
 * 失败任一步 process.exit(1)。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
  utimesSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { decodeFrame, encodeFrame, type Frame } from "../shared/src/index.ts";

const ROOT = join(import.meta.dir ?? __dirname, "..");
const DAEMON_ENTRY = join(ROOT, "daemon/src/cli.ts");

const FAKE_HOME = mkdtempSync(join(tmpdir(), "cc-remote-history-home-"));
const TMP_CWD = mkdtempSync(join(tmpdir(), "cc-remote-history-cwd-"));
const PORT = 19500 + Math.floor(Math.random() * 500);

function log(...args: unknown[]) {
  // eslint-disable-next-line no-console
  console.log("[smoke-history]", ...args);
}

function tmuxInstalled(): boolean {
  try {
    execFileSync("tmux", ["-V"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function waitForPort(port: number, timeoutMs = 6000): Promise<void> {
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
      HOME: FAKE_HOME,
      CC_REMOTE_DAEMON_NAME: "smoke-history",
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

async function killStrayTmuxSessions(): Promise<void> {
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
    // no server
  }
}

/** 在 FAKE_HOME 下种一条假的 Claude jsonl，返回 sessionId。 */
function seedClaudeHistory(cwd: string): string {
  const sessionId = randomUUID();
  // Claude 编码：'/' → '-'，前置 '-'
  const encoded = "-" + cwd.replace(/^\//, "").replace(/\//g, "-");
  const dirPath = join(FAKE_HOME, ".claude", "projects", encoded);
  mkdirSync(dirPath, { recursive: true });
  const filePath = join(dirPath, sessionId + ".jsonl");
  // 写若干行：第一条 user message 带 cwd 字段
  const lines = [
    JSON.stringify({
      type: "permission-mode",
      permissionMode: "bypassPermissions",
      sessionId,
    }),
    JSON.stringify({
      parentUuid: null,
      isSidechain: false,
      promptId: randomUUID(),
      type: "user",
      message: {
        role: "user",
        content: "smoke-test prompt: list files in cwd",
      },
      uuid: randomUUID(),
      timestamp: new Date().toISOString(),
      cwd,
      sessionId,
      version: "2.1.150",
    }),
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "smoke-test response: ack" }],
      },
      sessionId,
      timestamp: new Date().toISOString(),
    }),
  ];
  writeFileSync(filePath, lines.join("\n") + "\n");
  // 让 mtime 很新但不是"未来"
  const now = Date.now() / 1000;
  utimesSync(filePath, now, now);
  return sessionId;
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
  awaitFrame: (
    pred: (f: Frame) => boolean,
    timeoutMs?: number,
    label?: string,
  ) => Promise<Frame>;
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
      // ignore invalid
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

async function run() {
  if (!tmuxInstalled()) {
    log("tmux not installed → skipping");
    process.exit(0);
  }

  let daemon: ChildProcess | null = null;
  let sink: FrameSink | null = null;
  let exitErr: Error | null = null;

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
    // 1. seed 一条假 jsonl 在 TMP_CWD 下
    const seededId = seedClaudeHistory(TMP_CWD);
    log("seeded claude history", seededId, "under", TMP_CWD);

    // 2. start daemon
    daemon = startDaemon();
    await waitForPort(PORT, 7000);
    log("daemon up");

    const ws = await openWs();
    sink = makeFrameSink(ws);
    sink.send({ t: "hello", role: "browser", token: "" });
    await sink.awaitFrame((f) => f.t === "hello-ok", 3000, "hello-ok");

    // 3. list-history
    sink.send({ t: "list-history", cli: "claude", limit: 50 });
    const listed = (await sink.awaitFrame(
      (f) => f.t === "list-history-result",
      6000,
      "list-history-result",
    )) as Extract<Frame, { t: "list-history-result" }>;
    const found = listed.entries.find((e) => e.id === seededId);
    if (!found) {
      throw new Error(
        `seeded session ${seededId} not in history list; got ${listed.entries.length} entries`,
      );
    }
    if (found.resumable !== "ok") {
      throw new Error(
        `seeded session resumable=${found.resumable}, expected ok (cwd=${found.cwd})`,
      );
    }
    if (found.cwd !== TMP_CWD && found.cwd !== execFileSync("realpath", [TMP_CWD]).toString().trim()) {
      // realpath 可能因 macOS /tmp → /private/tmp 不同；只要 resumable=ok 就 OK
      log("cwd resolved to", found.cwd, "(expected", TMP_CWD, ")");
    }
    log("history list ✓ (found seed, resumable=ok)");

    // 4. history-preview
    sink.send({ t: "history-preview", cli: "claude", id: seededId });
    const preview = (await sink.awaitFrame(
      (f) => f.t === "history-preview-result" && (f as { id: string }).id === seededId,
      5000,
      "history-preview-result",
    )) as Extract<Frame, { t: "history-preview-result" }>;
    if (preview.messages.length === 0) {
      throw new Error("preview empty (expected at least user + assistant)");
    }
    const hasUser = preview.messages.some((m) => m.role === "user");
    if (!hasUser) {
      throw new Error("preview missing user message");
    }
    log("history preview ✓ (", preview.messages.length, "messages)");

    // 5. resume
    sink.send({ t: "resume-history", cli: "claude", id: seededId, mode: "fork" });
    const resumed = await sink.awaitFrame(
      (f) => f.t === "resume-history-ok" || f.t === "resume-history-fail",
      8000,
      "resume-history result",
    );
    if (resumed.t !== "resume-history-ok") {
      throw new Error(
        `resume failed: ${(resumed as { reason: string }).reason}`,
      );
    }
    const newSessionId = resumed.session.id;
    // alias 应该是 resume-claude-<8 位 seededId>
    const expectedAlias = `resume-claude-${seededId.slice(0, 8)}`;
    if (resumed.session.alias !== expectedAlias) {
      throw new Error(
        `expected alias '${expectedAlias}', got '${resumed.session.alias}'`,
      );
    }
    log("resume ✓ (new session:", newSessionId, ")");

    // 6. session-list 应包含它
    sink.send({ t: "session-list" });
    const list2 = (await sink.awaitFrame(
      (f) => f.t === "session-list-result",
      3000,
      "session-list-result",
    )) as Extract<Frame, { t: "session-list-result" }>;
    const sess = list2.sessions.find((s) => s.id === newSessionId);
    if (!sess || sess.status !== "running") {
      throw new Error(
        `new session not running in session-list (status=${sess?.status})`,
      );
    }
    log("new session visible in session-list ✓");

    // attach 一下，让 ws-server 注册 exit 监听（不然 kill 后 exit 帧无人发送）
    sink.send({ t: "attach", sessionId: newSessionId });
    await sink.awaitFrame(
      (f) =>
        f.t === "attach-ok" &&
        (f as { sessionId: string }).sessionId === newSessionId,
      3000,
      "attach-ok (new session)",
    );

    // 7. cleanup: kill it
    sink.send({ t: "kill", sessionId: newSessionId });
    await sink.awaitFrame(
      (f) => f.t === "exit" && (f as { sessionId: string }).sessionId === newSessionId,
      8000,
      "exit",
    );
    log("kill + exit ✓");

    log("ALL HISTORY SMOKE CHECKS PASSED ✅");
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
